import { type MutableEnv } from "./common.ts";

export type CacheRetentionEnvSnapshot = {
  wasSet: boolean;
  value?: string;
};

export const PI_CACHE_RETENTION_ENV = "PI_CACHE_RETENTION";

export const LONG_CACHE_RETENTION_VALUE = "long";

/**
 * Marker written next to PI_CACHE_RETENTION=long whenever this extension forced
 * it (issue #34). Child processes inherit both variables; the marker tells their
 * baseline capture that the inherited `long` was the parent optimizer's side
 * effect, not the user's own setting.
 */
export const PI_CACHE_OPTIMIZER_FORCED_RETENTION_ENV = "PI_CACHE_OPTIMIZER_FORCED_RETENTION";

export const PI_CACHE_OPTIMIZER_FORCED_RETENTION_VALUE = "1";

/**
 * Pi's built-in transports (`KnownApi` in @earendil-works/pi-ai). Only these
 * resolve PI_CACHE_RETENTION the way this extension expects; an extension
 * provider (any other api, e.g. pi-devin's "devin-connect") may read the
 * variable with its own rules and reject `long` (issue #34). A contract test
 * checks that every KnownApi of the installed pi-ai is listed; entries newer
 * than an older host's pi-ai (`google-interactions`, pi-ai 1.9.0) are allowed
 * to be missing there.
 */
export const PI_BUILT_IN_TRANSPORT_APIS = [
  "openai-completions",
  "mistral-conversations",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
  "pi-messages",
  // pi-ai 1.9.0+ (Google AI Ultra). Sends no long-retention signal.
  "google-interactions",
] as const;

const PI_BUILT_IN_TRANSPORT_API_SET: ReadonlySet<string> = new Set(PI_BUILT_IN_TRANSPORT_APIS);

export function isPiBuiltInTransportApi(api: unknown): boolean {
  return typeof api === "string" && PI_BUILT_IN_TRANSPORT_API_SET.has(api);
}

export const PI_CACHE_RETENTION_BASELINE_SYMBOL = Symbol.for("pi.cache.optimizer.retention-baseline.v1");

export type CacheRetentionBaselineV1 = {
  version: 1;
  snapshot: CacheRetentionEnvSnapshot;
};

/** True when the env's `long` was forced by this extension (here or in a parent process). */
export function isOptimizerForcedCacheRetention(env: MutableEnv = process.env): boolean {
  return env[PI_CACHE_OPTIMIZER_FORCED_RETENTION_ENV] === PI_CACHE_OPTIMIZER_FORCED_RETENTION_VALUE &&
    env[PI_CACHE_RETENTION_ENV] === LONG_CACHE_RETENTION_VALUE;
}

/**
 * The user's own PI_CACHE_RETENTION. A `long` carrying the forced-retention
 * marker was inherited from a parent Pi whose optimizer forced it, so it counts
 * as unset (issue #34).
 */
export function captureCacheRetentionEnv(env: MutableEnv = process.env): CacheRetentionEnvSnapshot {
  if (isOptimizerForcedCacheRetention(env)) return { wasSet: false, value: undefined };
  return {
    wasSet: Object.prototype.hasOwnProperty.call(env, PI_CACHE_RETENTION_ENV),
    value: env[PI_CACHE_RETENTION_ENV],
  };
}

/**
 * Force PI_CACHE_RETENTION=long. The marker is written only when the long value
 * is the optimizer's own doing; a user who started Pi with `long` keeps an
 * unmarked value.
 */
export function requestLongCacheRetention(
  env: MutableEnv = process.env,
  baseline: CacheRetentionEnvSnapshot = STARTUP_CACHE_RETENTION_ENV,
): void {
  if (env[PI_CACHE_RETENTION_ENV] !== LONG_CACHE_RETENTION_VALUE) {
    env[PI_CACHE_RETENTION_ENV] = LONG_CACHE_RETENTION_VALUE;
  }
  if (userRequestedLongCacheRetention(baseline)) {
    delete env[PI_CACHE_OPTIMIZER_FORCED_RETENTION_ENV];
  } else {
    env[PI_CACHE_OPTIMIZER_FORCED_RETENTION_ENV] = PI_CACHE_OPTIMIZER_FORCED_RETENTION_VALUE;
  }
}

/** Put the user's startup value back and drop the forced-retention marker. */
export function restoreCacheRetentionEnv(snapshot: CacheRetentionEnvSnapshot, env: MutableEnv = process.env): void {
  if (snapshot.wasSet) {
    env[PI_CACHE_RETENTION_ENV] = snapshot.value;
  } else {
    delete env[PI_CACHE_RETENTION_ENV];
  }
  delete env[PI_CACHE_OPTIMIZER_FORCED_RETENTION_ENV];
}

/**
 * Why `prompt_cache_retention` was kept on, or removed from, a provider payload.
 *
 * - `provider-rejected`: this model already answered with an explicit
 *   unsupported-parameter error in this process; never resend it.
 * - `official-openai`: api.openai.com documents the parameter.
 * - `explicit-opt-in`: models.json or the runtime model compat explicitly sets
 *   `supportsLongCacheRetention: true` (Pi's built-in catalog only ever sets
 *   `false`, so `true` is always a deliberate choice).
 * - `user-requested-long`: the user started Pi with `PI_CACHE_RETENTION=long`
 *   themselves, so the field is vanilla Pi behaviour, not an optimizer side effect.
 * - `unverified-endpoint`: the field exists only because this extension forced
 *   `PI_CACHE_RETENTION=long`; third-party endpoints (including Azure, whose
 *   support is per deployed model) are not known to accept it.
 */
export type PromptCacheRetentionGateReason =
  | "provider-rejected"
  | "official-openai"
  | "explicit-opt-in"
  | "user-requested-long"
  | "unverified-endpoint";

export type PromptCacheRetentionGateInput = {
  providerRejected: boolean;
  officialOpenAI: boolean;
  explicitOptIn: boolean;
  userRequestedLong: boolean;
};

export type PromptCacheRetentionGateDecision = {
  keep: boolean;
  reason: PromptCacheRetentionGateReason;
};

/**
 * Pure decision for the `prompt_cache_retention` gate. The optimizer only undoes
 * its own side effect: it never strips a field the user or the provider config
 * asked for, except after the provider has explicitly rejected it.
 */
export function decidePromptCacheRetention(input: PromptCacheRetentionGateInput): PromptCacheRetentionGateDecision {
  if (input.providerRejected) return { keep: false, reason: "provider-rejected" };
  if (input.officialOpenAI) return { keep: true, reason: "official-openai" };
  if (input.explicitOptIn) return { keep: true, reason: "explicit-opt-in" };
  if (input.userRequestedLong) return { keep: true, reason: "user-requested-long" };
  return { keep: false, reason: "unverified-endpoint" };
}

/**
 * True when PI_CACHE_RETENTION=long was already set before this extension
 * loaded, and not merely inherited from a parent optimizer (see
 * captureCacheRetentionEnv).
 */
export function userRequestedLongCacheRetention(snapshot: CacheRetentionEnvSnapshot = STARTUP_CACHE_RETENTION_ENV): boolean {
  return snapshot.wasSet && snapshot.value === LONG_CACHE_RETENTION_VALUE;
}

export type PromptCacheRetentionDecisionRecord = PromptCacheRetentionGateDecision & {
  modelKey?: string;
  at: number;
};

let lastPromptCacheRetentionDecision: PromptCacheRetentionDecisionRecord | undefined;

/** Remember the latest gate decision so `/cache-optimizer doctor` can explain it. */
export function recordPromptCacheRetentionDecision(modelKey: string | undefined, decision: PromptCacheRetentionGateDecision): void {
  lastPromptCacheRetentionDecision = { ...decision, modelKey, at: Date.now() };
}

export function getLastPromptCacheRetentionDecision(): PromptCacheRetentionDecisionRecord | undefined {
  return lastPromptCacheRetentionDecision ? { ...lastPromptCacheRetentionDecision } : undefined;
}

const PROMPT_CACHE_RETENTION_REASON_TEXT: Record<PromptCacheRetentionGateReason, string> = {
  "provider-rejected": "removed: this model rejected the parameter earlier in this process",
  "official-openai": "kept: official OpenAI endpoint",
  "explicit-opt-in": "kept: supportsLongCacheRetention: true is set explicitly",
  "user-requested-long": "kept: PI_CACHE_RETENTION=long was set before Pi started",
  "unverified-endpoint": "removed: added only by the optimizer and the endpoint is not known to accept it (set supportsLongCacheRetention: true to opt in)",
};

export function describePromptCacheRetentionDecision(record: PromptCacheRetentionDecisionRecord | undefined): string | undefined {
  if (!record) return undefined;
  return `prompt_cache_retention ${PROMPT_CACHE_RETENTION_REASON_TEXT[record.reason]}${record.modelKey ? ` (${record.modelKey})` : ""}`;
}

export function isCacheRetentionBaselineV1(value: unknown): value is CacheRetentionBaselineV1 {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { version?: unknown; snapshot?: unknown };
  if (record.version !== 1 || typeof record.snapshot !== "object" || record.snapshot === null) return false;
  const snapshot = record.snapshot as { wasSet?: unknown; value?: unknown };
  return typeof snapshot.wasSet === "boolean" &&
    (snapshot.value === undefined || typeof snapshot.value === "string");
}

export function getOrCaptureCacheRetentionBaseline(
  env: MutableEnv = process.env,
  globals: Record<symbol, unknown> = globalThis as Record<symbol, unknown>,
): CacheRetentionEnvSnapshot {
  const existing = globals[PI_CACHE_RETENTION_BASELINE_SYMBOL];
  if (isCacheRetentionBaselineV1(existing)) return { ...existing.snapshot };

  const snapshot = captureCacheRetentionEnv(env);
  globals[PI_CACHE_RETENTION_BASELINE_SYMBOL] = { version: 1, snapshot: { ...snapshot } };
  return snapshot;
}

export const STARTUP_CACHE_RETENTION_ENV = getOrCaptureCacheRetentionBaseline();

/**
 * Pi Cache Optimizer (formerly pi-deepseek-cache-optimizer)
 *
 * What it does:
 * 1. Reorders Pi's system prompt so stable content is sent before dynamic context.
 * 2. Sets PI_CACHE_RETENTION=long at extension load time; session and request
 *    hooks then keep it only for Pi built-in transports (issue #34).
 * 3. Warns once for provider/model cache compat gaps where the signal is conservative.
 * 4. Shows lightweight persisted provider-specific cache stats in Pi's footer.
 * 5. Offers disabled-by-default deterministic built-in tool ordering when
 *    explicitly opted in.
 *
 * Provider prompt/KV caches are provider-side and best-effort. This extension improves
 * the odds of cache hits; it cannot guarantee hits, especially through proxies.
 */

// ============================================================
// Automatically request long prompt-cache retention when Pi supports it.
// syncCacheRetentionEnvForModel (src/retention-sync.ts) restores the startup
// value for extension-provider apis and when /cache-optimizer disable runs.
// ============================================================
requestLongCacheRetention();
