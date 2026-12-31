import { RuntimeSessionError } from "../../types.js";

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { value };
}

export function readCodexErrorMessage(value: unknown): string | undefined {
  const direct = typeof value === "string"
    ? value.trim()
    : typeof asRecord(value).message === "string"
      ? String(asRecord(value).message).trim()
      : "";
  if (!direct) return undefined;
  try {
    const envelope = asRecord(JSON.parse(direct));
    const nested = asRecord(envelope.error).message;
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  } catch {
    // Provider errors are sometimes JSON envelopes and sometimes plain text.
  }
  return direct;
}

export function normalizeCodexError(error: unknown): RuntimeSessionError {
  if (error instanceof RuntimeSessionError) return error;
  return new RuntimeSessionError(
    error instanceof Error ? error.message : String(error),
    "NATIVE_PROTOCOL_ERROR",
  );
}
