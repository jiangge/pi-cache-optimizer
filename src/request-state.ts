import { type PiModel, isNonEmptyString } from "./common.ts";
import { type CacheCompat } from "./compat-config.ts";
import { getCompat } from "./model-identity.ts";

export const REQUEST_SNAPSHOT_COMPAT_KEYS: Array<keyof CacheCompat> = [
  "supportsStore",
  "supportsDeveloperRole",
  "supportsReasoningEffort",
  "supportsUsageInStreaming",
  "supportsStrictMode",
  "maxTokensField",
  "sendSessionAffinityHeaders",
  "sessionAffinityFormat",
  "supportsLongCacheRetention",
  "thinkingFormat",
  "requiresReasoningContentOnAssistantMessages",
  "cacheControlFormat",
  "forceAdaptiveThinking",
  "allowEmptySignature",
];

export function snapshotCompatForDiagnostics(model: PiModel): CacheCompat {
  const source = getCompat(model);
  const snapshot: CacheCompat = {};
  const mutableSnapshot = snapshot as Record<string, unknown>;
  for (const key of REQUEST_SNAPSHOT_COMPAT_KEYS) {
    const value = source[key];
    if (value !== undefined) mutableSnapshot[key] = value;
  }
  return snapshot;
}

export function snapshotBaseUrlForDiagnostics(value: unknown): string {
  if (!isNonEmptyString(value)) return "";
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return "";
    // Request correlation and doctor only need endpoint identity. Strip userinfo and
    // query/fragment material so a provider URL cannot carry credentials into
    // the process-local snapshot.
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // Never echo malformed/opaque input: a best-effort string fallback can
    // retain credentials when the URL could not be parsed.
    return "";
  }
}

export function snapshotProviderRequestModel(model: PiModel | undefined): PiModel | undefined {
  if (!model) return undefined;

  // The provider response hooks do not receive the model that initiated the
  // request (Pi's runner only forwards status/headers). Keep a process-local,
  // credential-blind metadata snapshot so a model switch or route change
  // between request and response cannot retarget a protocol observation. Do
  // not retain the caller's complete model object or any request data.
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: snapshotBaseUrlForDiagnostics(model.baseUrl),
    compat: snapshotCompatForDiagnostics(model),
    reasoning: model.reasoning ?? false,
    input: model.input ?? ["text"],
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow ?? 0,
    maxTokens: model.maxTokens ?? 0,
  } as PiModel;
}

// Some provider requests never produce a finalized assistant message: Pi's
// prompt-cache warming (0.86+) replays a request with maxTokens: 1 outside the
// agent loop, so message_end never consumes its lifecycle record. Cap the
// process-local list and drop the oldest completed record first.
export const MAX_PROVIDER_REQUEST_STATES = 32;

export function pruneProviderRequestStates<T extends { responseReceived: boolean }>(
  states: T[],
  max = MAX_PROVIDER_REQUEST_STATES,
): void {
  while (states.length > max) {
    const completed = states.findIndex((state) => state.responseReceived);
    states.splice(completed >= 0 ? completed : 0, 1);
  }
}

export type ProviderRequestState = {
  model: PiModel;
  /** Model selection visible to Pi when this request was dispatched. */
  selectionModelKey: string;
  /** Whether that selection routed to a physical model for this request. */
  virtualSelection: boolean;
  responseReceived: boolean;
  /** Date.now() of the latest retryable error response, while the record waits for a retry. */
  retryableErrorAt?: number;
  correlationAmbiguous: boolean;
  // A native virtual request whose dispatched id matched several providers.
  identityAmbiguous?: boolean;
};

/**
 * Whether Pi may retry a provider response with this status: mirrors pi-ai's
 * retryProviderRequest policy (x-should-retry wins, else 408, 409, 429, 5xx).
 * Pi 1.6.1+ reports each such attempt through after_provider_response. Pi
 * retries only when `retry.provider.maxRetries` is above zero (unset by
 * default), so such a response is often final: see RETRY_PENDING_WINDOW_MS.
 */
export function isRetryableProviderStatus(status: unknown, headers: unknown): boolean {
  if (typeof status !== "number") return false;
  const record = headers && typeof headers === "object" ? headers as Record<string, unknown> : undefined;
  let shouldRetry: unknown;
  if (record) {
    for (const [name, value] of Object.entries(record)) {
      if (name.toLowerCase() === "x-should-retry") shouldRetry = value;
    }
  }
  if (shouldRetry === "true") return true;
  if (shouldRetry === "false") return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/**
 * How long a request record that got a retryable error keeps waiting for the
 * retry's response: pi-ai caps a server-requested delay at 60s by default and
 * its backoff at 8s. After that the error was final (Pi did not retry, as by
 * default, or a cache-warming request that has no message_end), and the
 * record no longer takes part in response correlation.
 */
export const RETRY_PENDING_WINDOW_MS = 75_000;

export function isAwaitingProviderResponse(
  state: { responseReceived: boolean; retryableErrorAt?: number },
  now: number,
): boolean {
  if (state.responseReceived) return false;
  return state.retryableErrorAt === undefined || now - state.retryableErrorAt <= RETRY_PENDING_WINDOW_MS;
}

/** Whether a response's Content-Type names a JSON body (an API error rather than an HTML block page). */
export function isJsonContentType(headers: unknown): boolean {
  if (!headers || typeof headers !== "object") return false;
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (name.toLowerCase() === "content-type" && typeof value === "string" && /\bjson\b/i.test(value)) return true;
  }
  return false;
}
