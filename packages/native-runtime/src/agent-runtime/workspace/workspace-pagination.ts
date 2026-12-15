import { resolve, win32 } from "node:path";
import { RuntimeSessionError, type WorkspacePage } from "../types.js";

const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
export function workspacePageSize(limit?: number): number {
  if (limit === undefined) return DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new RuntimeSessionError(
      `Workspace page limit must be between 1 and ${MAX_PAGE_SIZE}`,
      "INVALID_SESSION_ID",
    );
  }
  return limit;
}

export function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

export function decodeOffsetCursor(cursor?: string | null): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { offset?: unknown };
    if (!Number.isInteger(parsed.offset) || (parsed.offset as number) < 0) throw new Error("invalid offset");
    return parsed.offset as number;
  } catch {
    throw new RuntimeSessionError("Invalid workspace cursor", "INVALID_SESSION_ID");
  }
}

export function paginateByOffset<T>(
  data: readonly T[],
  query: { cursor?: string | null; limit?: number } = {},
  watermark: string | null = null,
): WorkspacePage<T> {
  const offset = decodeOffsetCursor(query.cursor);
  const limit = workspacePageSize(query.limit);
  const page = data.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    data: page,
    nextCursor: nextOffset < data.length ? encodeOffsetCursor(nextOffset) : null,
    watermark,
  };
}

export function normalizeAgentWorkspacePath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new RuntimeSessionError("A workspace directory is required", "INVALID_SESSION_ID");
  }
  if (platform !== "win32") return resolve(trimmed);
  const normalized = win32.resolve(trimmed);
  const root = win32.parse(normalized).root;
  return (normalized.length > root.length ? normalized.replace(/[\\/]+$/, "") : normalized).toLowerCase();
}
