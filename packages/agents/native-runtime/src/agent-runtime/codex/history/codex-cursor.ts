

// Native history cursors share the `history.v1.` format with the core
// paginator so the renderer treats them identically; the ordinal space is the
// adapter's skeleton (see getSessionPaged).
const NATIVE_HISTORY_CURSOR_PREFIX = "history.v1.";
const NATIVE_HISTORY_MAX_PAGE_SIZE = 100;

export function normalizeNativePageSize(limit?: number): number {
  if (!Number.isFinite(limit)) return 50;
  return Math.max(1, Math.min(NATIVE_HISTORY_MAX_PAGE_SIZE, Math.floor(limit!)));
}

export function nativeHistoryCursor(ordinal: number): string {
  return `${NATIVE_HISTORY_CURSOR_PREFIX}${ordinal}`;
}

export function decodeNativeHistoryCursor(cursor: string | undefined, fallback: number): number {
  if (!cursor?.startsWith(NATIVE_HISTORY_CURSOR_PREFIX)) return fallback;
  const value = Number(cursor.slice(NATIVE_HISTORY_CURSOR_PREFIX.length));
  if (!Number.isSafeInteger(value) || value < 0) return fallback;
  return Math.min(value, fallback);
}
