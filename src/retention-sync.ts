import { type PiModel, type MutableEnv, isNonEmptyString } from "./common.ts";
import { isRuntimeOptimizerEnabled } from "./config.ts";
import { readPromptCacheTier } from "./cache-warming.ts";
import { isNativeVirtualModel } from "./model-identity.ts";
import {
  LONG_CACHE_RETENTION_VALUE,
  PI_CACHE_RETENTION_ENV,
  STARTUP_CACHE_RETENTION_ENV,
  type CacheRetentionEnvSnapshot,
  isPiBuiltInTransportApi,
  requestLongCacheRetention,
  restoreCacheRetentionEnv,
  userRequestedLongCacheRetention,
} from "./retention.ts";
import { resolveRouteModel } from "./routing.ts";

/**
 * Why PI_CACHE_RETENTION is forced to `long`, or left at the user's startup
 * value, for the model about to be used (issue #34).
 *
 * - `disabled`: the runtime optimizer is off; the startup value is restored.
 * - `no-model`: nothing is selected yet; keep forcing long (no request can be
 *   sent until a model is selected, which syncs again).
 * - `native-virtual`: Pi picks the physical model per request after every hook
 *   that could see it, so the decision fails open and keeps forcing long.
 * - `short-only`: forcing long would hide the only declared prompt-cache lifetime.
 * - `built-in-api`: a Pi built-in transport (KnownApi) serves the request.
 * - `extension-api`: an extension provider's own api serves the request; it may
 *   read PI_CACHE_RETENTION with its own rules (pi-devin rejects `long` for
 *   models without a 24h lifetime), so the startup value is restored.
 */
export type CacheRetentionSyncReason = "disabled" | "no-model" | "native-virtual" | "built-in-api" | "short-only" | "extension-api";

export type CacheRetentionSyncDecision = {
  forceLong: boolean;
  reason: CacheRetentionSyncReason;
  /** The api the decision was made for (the routed physical model's when resolvable). */
  api?: string;
};

type RouteContext = Parameters<typeof resolveRouteModel>[1];

/**
 * The model whose api decides the request's transport: a legacy router / route
 * snapshot is judged by its physical model when that model's api is known.
 */
function transportModel(model: PiModel, ctx: RouteContext): PiModel {
  let routed: PiModel | undefined;
  try {
    routed = resolveRouteModel(model, ctx);
  } catch {
    routed = undefined;
  }
  return routed && isNonEmptyString(routed.api) ? routed : model;
}

export function decideCacheRetentionForModel(
  model: PiModel | undefined,
  ctx?: RouteContext,
  optimizerEnabled: boolean = isRuntimeOptimizerEnabled(),
): CacheRetentionSyncDecision {
  if (!optimizerEnabled) return { forceLong: false, reason: "disabled" };
  if (!model) return { forceLong: true, reason: "no-model" };
  if (isNativeVirtualModel(model)) return { forceLong: true, reason: "native-virtual", api: model.api };
  const physical = transportModel(model, ctx);
  const api = typeof physical.api === "string" ? physical.api : undefined;
  if (!isPiBuiltInTransportApi(api)) return { forceLong: false, reason: "extension-api", api };
  if (readPromptCacheTier(physical, "short") !== undefined && readPromptCacheTier(physical, "long") === undefined)
    return { forceLong: false, reason: "short-only", api };
  return { forceLong: true, reason: "built-in-api", api };
}

/**
 * Align PI_CACHE_RETENTION with the model about to be used. Forcing writes the
 * forced-retention marker; restoring puts the user's startup value back (so a
 * user's own `long` is never removed) and drops the marker.
 */
export function syncCacheRetentionEnvForModel(
  model: PiModel | undefined,
  ctx?: RouteContext,
  env: MutableEnv = process.env,
  baseline: CacheRetentionEnvSnapshot = STARTUP_CACHE_RETENTION_ENV,
  optimizerEnabled: boolean = isRuntimeOptimizerEnabled(),
): CacheRetentionSyncDecision {
  const decision = decideCacheRetentionForModel(model, ctx, optimizerEnabled);
  if (decision.forceLong) requestLongCacheRetention(env, baseline);
  else restoreCacheRetentionEnv(baseline, env);
  return decision;
}

/** Doctor lines explaining the retention decision for the current model, if any is worth saying. */
export function describeCacheRetentionSyncForDoctor(
  model: PiModel | undefined,
  ctx?: RouteContext,
  env: MutableEnv = process.env,
  baseline: CacheRetentionEnvSnapshot = STARTUP_CACHE_RETENTION_ENV,
): string[] {
  const decision = decideCacheRetentionForModel(model, ctx);
  if (decision.reason === "native-virtual") {
    return [
      "long retention: forced (native virtual model; physical model is chosen after the hooks — " +
        "select an extension-provider model directly if it rejects long)",
    ];
  }
  if (decision.reason === "short-only") return ["long retention: not forced; model declares only a short cache lifetime (startup setting preserved)."];
  if (decision.reason !== "extension-api") return [];
  const api = decision.api || "(unknown)";
  if (userRequestedLongCacheRetention(baseline) && env[PI_CACHE_RETENTION_ENV] === LONG_CACHE_RETENTION_VALUE) {
    return [
      `long retention: PI_CACHE_RETENTION=long was set before Pi started; extension provider api ${api} may reject long retention ` +
        `(e.g. pi-devin refuses models without a 24h cache lifetime). Unset PI_CACHE_RETENTION if requests fail.`,
    ];
  }
  return [`long retention: not forced for extension provider api ${api}`];
}
