import { type ExtensionContext } from "@earendil-works/pi-coding-agent";

export type PiModel = NonNullable<ExtensionContext["model"]>;

export type ModelIdentity = Pick<PiModel, "provider" | "id">;

export type UnknownRecord = Record<string, unknown>;

export const LOG_PREFIX = "pi-cache-optimizer";

export function asRecord(value: unknown): UnknownRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as UnknownRecord;
}

export function lower(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Render untrusted model/provider metadata safely in terminal/UI messages. */
export function safeDisplayText(value: unknown, maxLength = 160): string {
  if (typeof value !== "string") return "(unknown)";
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "(empty)";
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1)}…`;
}

export function safeModelDisplayKey(model: Pick<PiModel, "provider" | "id">): string {
  return `${safeDisplayText(model.provider)}/${safeDisplayText(model.id)}`;
}

export function getErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/** Return a user-facing error summary without exposing filesystem paths. */
export function formatErrorForUser(error: unknown): string {
  const code = getErrorCode(error);
  return code ? `operation failed (${code})` : "operation failed";
}

/** Return a bounded log summary for cleanup failures. */
export function formatErrorForLog(error: unknown): string {
  const code = getErrorCode(error);
  return code ? `error code ${code}` : "unknown error";
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrorCode(error) === "EPERM";
  }
}

export function getNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function getNonNegativeNumber(record: UnknownRecord, key: string): number | undefined {
  const value = getNumber(record[key]);
  return value !== undefined && value >= 0 ? value : undefined;
}

export type MutableEnv = Record<string, string | undefined>;
