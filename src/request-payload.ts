import { createHash } from "node:crypto";
import { type PiModel, type UnknownRecord, asRecord, isNonEmptyString, lower } from "./common.ts";
import { type CacheCompat, getEffectiveCompatSources, resolveEffectiveCompatFromConfig } from "./compat-config.ts";
import { type PersistedCacheOptimizerConfig, type PersistedCacheOptimizerConfigV3, persistedCacheOptimizerConfig, runtimeOptimizerEnabled } from "./config.ts";
import { getAssistantRecord, isOfficialOpenAIBaseUrl, isOpenAICompatibleProxyApi, modelKey, readEffectiveCompatConfig } from "./model-identity.ts";

export const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;

export function clampPromptCacheKey(key: string | undefined): string | undefined {
  const normalized = key?.trim();
  if (!normalized) return undefined;

  const chars = Array.from(normalized);
  if (chars.length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH) return normalized;
  // Preserve distinctions between long caller-supplied keys. A plain prefix
  // truncation would make unrelated keys share one provider cache partition.
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
  const prefixLength = OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH - digest.length - 1;
  return `${chars.slice(0, prefixLength).join("")}-${digest}`;
}

/**
 * Opaque, stable per-session identifier sent to providers and proxies for
 * cache routing (`prompt_cache_key` and the session-affinity header bridge).
 * The raw Pi session id never leaves the process: a one-way hash is just as
 * stable for sticky routing and does not expose the local session identity to
 * third-party endpoints.
 */
export function derivePromptCacheKey(sessionId: string | undefined): string | undefined {
  const normalized = sessionId?.trim();
  if (!normalized) return undefined;
  return `pi-${createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 32)}`;
}

export function getEffectiveCompatValueSource(
  model: PiModel,
  config: unknown,
  key: keyof CacheCompat,
): "provider" | "model" | "runtime" | "modelOverride" | undefined {
  let source: "provider" | "model" | "runtime" | "modelOverride" | undefined;
  for (const candidate of getEffectiveCompatSources(model, config)) {
    if (Object.prototype.hasOwnProperty.call(candidate.compat, key)) source = candidate.source;
  }
  return source;
}

export function hasProviderHeader(headers: Record<string, unknown>, name: string): boolean {
  const normalized = name.toLowerCase();
  return Object.keys(headers).some((headerName) => headerName.toLowerCase() === normalized);
}

export function setProviderHeaderIfMissing(
  headers: Record<string, string | null | undefined>,
  name: string,
  value: string,
): boolean {
  if (hasProviderHeader(headers, name)) return false;
  headers[name] = value;
  return true;
}

export function addEffectiveSessionAffinityHeaders(
  headers: Record<string, string | null | undefined>,
  model: PiModel | undefined,
  sessionId: string | undefined,
  effectiveCompat?: CacheCompat,
  optimizerEnabled: boolean = runtimeOptimizerEnabled,
  effectiveSource?: "provider" | "model" | "runtime" | "modelOverride",
): boolean {
  if (!optimizerEnabled || !model || !isNonEmptyString(sessionId)) return false;
  if (!isOpenAICompatibleProxyApi(model.api) || !isNonEmptyString(model.baseUrl) || isOfficialOpenAIBaseUrl(model)) return false;
  const config = effectiveCompat === undefined || effectiveSource === undefined
    ? readEffectiveCompatConfig()
    : undefined;
  const compat = effectiveCompat ?? resolveEffectiveCompatFromConfig(model, config);
  const source = effectiveSource
    ?? getEffectiveCompatValueSource(model, config, "sendSessionAffinityHeaders")
    ?? (Object.prototype.hasOwnProperty.call(asRecord(model.compat) ?? {}, "sendSessionAffinityHeaders") ? "runtime" : undefined);
  if (compat.sendSessionAffinityHeaders !== true) return false;

  // Pi already handles an effective runtime-model true. The bridge is only for
  // effective values that live in models.json layers and were lost when an
  // extension provider rebuilt/replaced the runtime model object.
  if (source === "runtime") return false;

  const format = compat.sessionAffinityFormat ?? (
    lower(model.provider).includes("openrouter") || lower(model.baseUrl).includes("openrouter.ai")
      ? "openrouter"
      : "openai"
  );
  const value = derivePromptCacheKey(sessionId);
  if (!value) return false;
  let changed = false;
  if (format === "openrouter") {
    return setProviderHeaderIfMissing(headers, "x-session-id", value);
  }
  if (format === "openai") {
    changed = setProviderHeaderIfMissing(headers, "session_id", value) || changed;
  }
  changed = setProviderHeaderIfMissing(headers, "x-client-request-id", value) || changed;
  changed = setProviderHeaderIfMissing(headers, "x-session-affinity", value) || changed;
  return changed;
}

function normalizePromptCacheKeyMode(mode: unknown): "auto" | "enabled" | "disabled" | undefined {
  // Pi's transport reads `compat.promptCacheKeyMode ?? "auto"` and sends no key
  // for any value other than "auto" or "enabled"; models.json is
  // schema-validated, so only an extension provider can supply another value.
  if (mode === undefined || mode === null) return undefined;
  return mode === "auto" || mode === "enabled" ? mode : "disabled";
}

/**
 * Pi 1.5.1+ `compat.promptCacheKeyMode` as Pi's transport sees it: the runtime
 * model's compat, into which Pi already merged models.json (provider compat and
 * models[] for models.json models, modelOverrides for every model).
 */
export function getPromptCacheKeyMode(model: PiModel | undefined): "auto" | "enabled" | "disabled" | undefined {
  return normalizePromptCacheKeyMode(asRecord(asRecord(model as unknown)?.compat)?.promptCacheKeyMode);
}

/**
 * "disabled" set in models.json (modelOverrides > models[] > provider compat)
 * for this provider/model. Pi drops provider and models[] compat for models an
 * extension provider defines, so this can hold while getPromptCacheKeyMode does not.
 */
export function isPromptCacheKeyDisabledInModelsJson(model: PiModel | undefined): boolean {
  if (!model) return false;
  const layers = getEffectiveCompatSources(model, readEffectiveCompatConfig())
    .filter(({ source }) => source !== "runtime")
    .reverse();
  const configured = layers.find(({ compat }) => Object.prototype.hasOwnProperty.call(compat, "promptCacheKeyMode"));
  return configured !== undefined && normalizePromptCacheKeyMode(configured.compat.promptCacheKeyMode) === "disabled";
}

export function shouldInjectOpenAIPromptCacheKeyForModel(model: PiModel | undefined): boolean {
  // Pi 1.0+ owns prompt_cache_key for Responses/Codex transports. Keep this
  // extension's fallback limited to openai-completions proxies, where Pi's
  // provider extensions may not supply the session key.
  if (!isOpenAICompatibleProxyApi(model?.api)) return false;
  // Pi 1.5.1+: "disabled" is the user's explicit choice for an endpoint that
  // rejects the key; never put it back. models.json may only add that
  // restriction, never lift a runtime "disabled".
  return getPromptCacheKeyMode(model) !== "disabled" && !isPromptCacheKeyDisabledInModelsJson(model);
}

export function isPromptCacheKeyOmittedForModel(model: PiModel | undefined, config: PersistedCacheOptimizerConfig | PersistedCacheOptimizerConfigV3 = persistedCacheOptimizerConfig): boolean {
  if (!model || !isOpenAICompatibleProxyApi(model.api)) return false;
  return "promptCacheKey" in config && config.promptCacheKey?.omit?.includes(modelKey(model)) === true;
}

export function omitOpenAIPromptCacheKeys(payload: unknown): unknown | undefined {
  const record = asRecord(payload);
  if (!record || (!Object.prototype.hasOwnProperty.call(record, "prompt_cache_key") && !Object.prototype.hasOwnProperty.call(record, "promptCacheKey"))) return undefined;
  const copy = { ...record };
  delete copy.prompt_cache_key;
  delete copy.promptCacheKey;
  return copy;
}

export function collectAnthropicCacheControlsInWireOrder(payload: unknown): UnknownRecord[] {
  const record = asRecord(payload);
  if (!record) return [];

  const controls: UnknownRecord[] = [];
  const collectFromValue = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) collectFromValue(item);
      return;
    }
    const block = asRecord(value);
    if (!block) return;
    const cacheControl = asRecord(block.cache_control);
    if (cacheControl?.type === "ephemeral") controls.push(cacheControl);
    // Pi transports may represent content as a single block or nest block
    // groups under content. Walk object values so both forms keep wire order.
    for (const [key, child] of Object.entries(block)) {
      if (key !== "cache_control") collectFromValue(child);
    }
  };

  // Anthropic processes cache breakpoints in tools → system → messages order.
  collectFromValue(record.tools);
  collectFromValue(record.system);
  collectFromValue(record.messages);

  return controls;
}

/**
 * Anthropic requires every 1h cache breakpoint to precede every 5m breakpoint.
 * An ephemeral cache_control without ttl uses Anthropic's default 5m retention.
 * If the final serialized payload contains a short → long transition, downgrade
 * all 1h breakpoints to the default 5m so the request remains valid.
 */
export function downgradeAnthropicLongCacheControls(payload: unknown): boolean {
  let changed = false;
  for (const control of collectAnthropicCacheControlsInWireOrder(payload)) {
    if (control.ttl === "1h") {
      delete control.ttl;
      changed = true;
    }
  }
  return changed;
}

export function hasAnthropicCacheTtlOrderError(message: unknown): boolean {
  const record = getAssistantRecord(message);
  if (record?.stopReason !== "error" || typeof record.errorMessage !== "string") return false;

  const error = lower(record.errorMessage);
  return error.includes("cache_control") &&
    error.includes("ttl='1h'") &&
    error.includes("ttl='5m'") &&
    error.includes("must not come after");
}

/** Pure check: does the payload put a 1h breakpoint after a 5m/default one? */
export function hasAnthropicCacheTtlOrderConflict(payload: unknown): boolean {
  let seenShort = false;
  for (const control of collectAnthropicCacheControlsInWireOrder(payload)) {
    const ttl = control.ttl;
    if (ttl === undefined || ttl === "5m") {
      seenShort = true;
    } else if (ttl === "1h" && seenShort) {
      return true;
    }
  }
  return false;
}

/** Pure check: does the payload carry any 1h breakpoint? */
export function hasAnthropicLongCacheControl(payload: unknown): boolean {
  return collectAnthropicCacheControlsInWireOrder(payload).some((control) => control.ttl === "1h");
}

/**
 * In-place repair, kept for callers that own the object. The request hook uses
 * {@link withAnthropicCacheTtlRepair}, which never mutates Pi's payload.
 */
export function normalizeAnthropicCacheControlTtlOrder(payload: unknown): boolean {
  if (!hasAnthropicCacheTtlOrderConflict(payload)) return false;
  return downgradeAnthropicLongCacheControls(payload);
}

function clonePayload(payload: unknown): unknown {
  try {
    return structuredClone(payload);
  } catch {
    // Non-cloneable payloads are not produced by Pi's built-in transports; keep
    // the request valid by falling back to a JSON round-trip.
    return JSON.parse(JSON.stringify(payload));
  }
}

/**
 * Returns a repaired copy when the Anthropic payload needs its 1h breakpoints
 * downgraded, or undefined when it is already valid. `forceDowngrade` applies
 * the process-local fallback for models that already returned the TTL-order
 * error (proxies may inject hidden short breakpoints after this hook).
 */
export function withAnthropicCacheTtlRepair(payload: unknown, forceDowngrade: boolean): unknown | undefined {
  const needsRepair = hasAnthropicCacheTtlOrderConflict(payload) ||
    (forceDowngrade && hasAnthropicLongCacheControl(payload));
  if (!needsRepair) return undefined;
  const copy = clonePayload(payload);
  downgradeAnthropicLongCacheControls(copy);
  return copy;
}

/** Returns a copy without `prompt_cache_retention`, or undefined when absent. */
export function withoutPromptCacheRetention(payload: unknown): unknown | undefined {
  const record = asRecord(payload);
  if (!record || !Object.prototype.hasOwnProperty.call(record, "prompt_cache_retention")) return undefined;
  const copy = { ...record };
  delete copy.prompt_cache_retention;
  return copy;
}

export function addOpenAIPromptCacheKey(payload: unknown, cacheKey: string | undefined): unknown | undefined {
  const record = asRecord(payload);
  const normalizedCacheKey = clampPromptCacheKey(cacheKey);
  if (!record || !normalizedCacheKey) return undefined;

  if (hasEffectivePromptCacheKey(record)) {
    return undefined;
  }

  return { ...record, prompt_cache_key: normalizedCacheKey };
}

export function hasEffectivePromptCacheKey(record: UnknownRecord): boolean {
  return isNonEmptyString(record.prompt_cache_key) || isNonEmptyString(record.promptCacheKey);
}
