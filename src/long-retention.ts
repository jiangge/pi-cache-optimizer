import { type PiModel, asRecord } from "./common.ts";
import { isOfficialOpenAIBaseUrl, readEffectiveCompatConfig } from "./model-identity.ts";
import { resolveExplicitCompatValue } from "./models-json-fix.ts";
import { type PromptCacheRetentionGateInput, decidePromptCacheRetention } from "./retention.ts";

/**
 * Whether long prompt-cache retention actually reaches the provider for a model, and the one place that builds the
 * `prompt_cache_retention` gate input. The gate in `before_provider_request` and the short-only retention decision
 * (src/retention-sync.ts) both use `promptCacheRetentionGateInputFor`, so they cannot drift apart.
 */

/** Explicit compat value: models.json (modelOverrides > models[] > provider) first, then the runtime model. */
export function readExplicitCompatValue(model: PiModel, key: string): unknown {
  const configured = resolveExplicitCompatValue(readEffectiveCompatConfig(), model.provider, model.id, key);
  if (configured !== undefined) return configured.value;
  return asRecord(model.compat)?.[key];
}

/**
 * Check whether a model has an EXPLICIT supportsLongCacheRetention: true
 * opt-in. Precedence mirrors Pi's effective model config:
 * modelOverrides[model.id].compat, then models[].compat, then provider.compat,
 * then the runtime model's compat.
 *
 * Returns true ONLY when the user explicitly opted in. Returns false for:
 *   - Explicit false (opt-out)
 *   - In models.json but field absent (Pi defaults to true — unsafe)
 *   - Not in models.json at all (API-logged-in providers)
 *   - File missing/unreadable
 *
 * The gate strips prompt_cache_retention when this returns false.
 */
export function hasExplicitLongRetentionOptIn(model: PiModel): boolean {
  // Pi's built-in catalog only ever sets supportsLongCacheRetention: false, so
  // an explicit true on the runtime model (provider extension or merged
  // models.json) is as deliberate as one read from models.json directly.
  // A value resolved from models.json (modelOverrides > model > provider)
  // still wins, so an explicit false there is never overridden.
  return readExplicitCompatValue(model, "supportsLongCacheRetention") === true;
}

/** The one place that builds the prompt_cache_retention gate input from a model. */
export function promptCacheRetentionGateInputFor(
  model: PiModel | undefined,
  state: { providerRejected: boolean; userRequestedLong: boolean },
): PromptCacheRetentionGateInput {
  return {
    providerRejected: !!model && state.providerRejected,
    officialOpenAI: !!model && isOfficialOpenAIBaseUrl(model),
    explicitOptIn: !!model && hasExplicitLongRetentionOptIn(model),
    userRequestedLong: state.userRequestedLong,
  };
}

/** How the optimizer's forced long retention reaches the provider. */
export type LongRetentionVia =
  | "anthropic-ttl-1h"
  | "bedrock-ttl-1h"
  | "radius-long"
  | "openai-24h-official"
  | "openai-24h-opt-in"
  | "openai-24h-user"
  | "anthropic-format-ttl-1h"
  | "explicit-cache-mode-ttl-30m";

export type LongRetentionEffect =
  | { effective: true; via: LongRetentionVia }
  | { effective: false; why: "no-long-retention-on-api" | "compat-disabled" | "stripped-by-gate" };

/**
 * Pi reads these flags from the runtime `model.compat` only (anthropic-messages.js, openai-completions.js,
 * openai-responses.js), so they are read the same way here. For built-in and custom models the runtime compat
 * already has models.json merged in. Extension-provider models on a KnownApi with models.json `models[]`/provider
 * compat are the one edge where Pi does not apply that compat; reading the runtime value mirrors Pi there too.
 */
function piReadCompat(model: PiModel, key: string): unknown {
  return asRecord(model.compat)?.[key];
}

/** Pi's own cacheControlFormat detection for OpenAI Completions (openai-completions.js, `detectCompat`). */
function detectedCacheControlFormat(model: PiModel): "anthropic" | undefined {
  return model.provider === "openrouter" && typeof model.id === "string" && model.id.startsWith("anthropic/") ? "anthropic" : undefined;
}

function gatedOpenAI24h(model: PiModel, userRequestedLong: boolean): LongRetentionEffect {
  const gate = decidePromptCacheRetention(promptCacheRetentionGateInputFor(model, { providerRejected: false, userRequestedLong }));
  if (!gate.keep) return { effective: false, why: "stripped-by-gate" };
  if (gate.reason === "official-openai") return { effective: true, via: "openai-24h-official" };
  if (gate.reason === "explicit-opt-in") return { effective: true, via: "openai-24h-opt-in" };
  return { effective: true, via: "openai-24h-user" };
}

/**
 * Whether a long-retention signal still reaches the provider when the OPTIMIZER forces PI_CACHE_RETENTION=long
 * (pi-ai 1.9.x; pinned by the pi-ai source contract test in tests/issue-34-retention-env.test.ts).
 *
 * - `userRequestedLong` defaults to false: the retention decision asks whether the optimizer's own forcing does
 *   anything (a user-set `long` stays in the env either way). `/cache-optimizer fix prompt-cache` and doctor pass
 *   true for a user-set `long`, which the gate keeps on any endpoint (`openai-24h-user`).
 * - `providerRejected` is false on purpose: a model that later answers the 400 stays forced (no warming), which is
 *   the pre-PR #35 behaviour and harmless. The same holds for the Anthropic TTL-order fallback.
 *
 * Known benign mismatches, all failing toward "forced long without warming" (the v2.10.12 behaviour); none is
 * mirrored in code:
 * - An explicit `cacheControlFormat: "anthropic"` on a host where Pi detects `supportsLongCacheRetention: false`
 *   (Together, Cloudflare, NVIDIA, Ant Ling, ...) with no explicit flag: Pi sends no 1h TTL, classified effective.
 * - Bedrock models without prompt caching (non-Claude, unless AWS_BEDROCK_FORCE_CACHE=1) get no cache point at
 *   all, classified effective.
 * - Official OpenAI Responses with ChatGPT sign-in (a non-`sk-` key) omits prompt_cache_retention; the key is not
 *   visible to the extension, classified effective.
 */
export function longRetentionEffect(model: PiModel, opts: { userRequestedLong?: boolean } = {}): LongRetentionEffect {
  const userRequestedLong = opts.userRequestedLong === true;
  switch (model.api) {
    case "anthropic-messages":
      return piReadCompat(model, "supportsLongCacheRetention") === false
        ? { effective: false, why: "compat-disabled" }
        : { effective: true, via: "anthropic-ttl-1h" };
    // pi-ai reads no compat flag on these two transports.
    case "bedrock-converse-stream":
      return { effective: true, via: "bedrock-ttl-1h" };
    case "pi-messages":
      return { effective: true, via: "radius-long" };
    case "openai-completions": {
      // Pi drops both the 24h field and the Anthropic-format 1h TTL when the flag is false.
      if (piReadCompat(model, "supportsLongCacheRetention") === false) return { effective: false, why: "compat-disabled" };
      const format = piReadCompat(model, "cacheControlFormat") ?? detectedCacheControlFormat(model);
      // The 1h cache_control TTL is not gated by this extension; only prompt_cache_retention is.
      if (format === "anthropic") return { effective: true, via: "anthropic-format-ttl-1h" };
      return gatedOpenAI24h(model, userRequestedLong);
    }
    case "openai-responses": {
      if (piReadCompat(model, "supportsLongCacheRetention") === false) return { effective: false, why: "compat-disabled" };
      // Explicit cache mode sends prompt_cache_options.ttl "30m" and no prompt_cache_retention, so the gate never sees it.
      if (piReadCompat(model, "supportsExplicitPromptCacheMode") === true) return { effective: true, via: "explicit-cache-mode-ttl-30m" };
      return gatedOpenAI24h(model, userRequestedLong);
    }
    default:
      return { effective: false, why: "no-long-retention-on-api" };
  }
}

const VIA_TEXT: Record<LongRetentionVia, string> = {
  "anthropic-ttl-1h": "Anthropic cache_control ttl 1h",
  "bedrock-ttl-1h": "Bedrock cachePoint ttl 1h",
  "radius-long": "Radius long retention",
  "openai-24h-official": "official OpenAI prompt_cache_retention 24h",
  "openai-24h-opt-in": "supportsLongCacheRetention: true keeps prompt_cache_retention 24h",
  "openai-24h-user": "prompt_cache_retention 24h, kept because PI_CACHE_RETENTION=long was set before Pi started",
  "anthropic-format-ttl-1h": "Anthropic-format cache_control ttl 1h",
  "explicit-cache-mode-ttl-30m": "explicit prompt-cache mode ttl 30m",
};

const WHY_TEXT: Record<Extract<LongRetentionEffect, { effective: false }>["why"], string> = {
  "no-long-retention-on-api": "Pi sends no long-retention signal on this api",
  "compat-disabled": "supportsLongCacheRetention: false",
  "stripped-by-gate": "the optimizer removes prompt_cache_retention for this endpoint",
};

/** Short human text for doctor and the fix preview. */
export function describeLongRetentionEffect(effect: LongRetentionEffect): string {
  return effect.effective ? VIA_TEXT[effect.via] : WHY_TEXT[effect.why];
}

/** Mechanisms Pi turns off with `supportsLongCacheRetention: false` (pi-ai reads no flag on Bedrock or Radius). */
export function isLongRetentionCompatSwitchable(effect: LongRetentionEffect): boolean {
  return effect.effective && (effect.via === "anthropic-ttl-1h" || effect.via === "openai-24h-opt-in" || effect.via === "anthropic-format-ttl-1h");
}
