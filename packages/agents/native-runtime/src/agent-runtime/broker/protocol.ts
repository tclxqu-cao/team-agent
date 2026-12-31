import { createConnection, type Socket } from "node:net";
import type { Readable } from "node:stream";
import {
  isNativeAgentType,
  normalizeSessionMessageRunOptions,
  StaleSessionAnchorError,
  type SessionMessagePayload,
  type SessionHistoryQuery,
  type SessionToolResultRef,
} from "@agent/core";
import {
  type NativeRunOverrides,
  type WorkspaceQuery,
  type WorkspaceSessionQuery,
  RuntimeSessionError,
} from "../types.js";
import type { NativeAgentType, NativeRuntimeController } from "./contracts.js";

export interface BrokerResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { message: string; code?: string };
}

export interface BrokerRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export function serializeBrokerError(error: unknown): { message: string; code?: string } {
  return {
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof RuntimeSessionError || error instanceof StaleSessionAnchorError
      ? { code: error.code }
      : {}),
  };
}

export function toBrokerError(error?: { message: string; code?: string }): RuntimeSessionError {
  const code = error?.code;
  if (code && isRuntimeErrorCode(code)) return new RuntimeSessionError(error?.message || "Native runtime broker failed", code);
  return new RuntimeSessionError(error?.message || "Native runtime broker failed", "NATIVE_PROTOCOL_ERROR");
}

function isRuntimeErrorCode(value: string): value is ConstructorParameters<typeof RuntimeSessionError>[1] {
  return [
    "INVALID_SESSION_ID",
    "SESSION_NOT_FOUND",
    "BACKGROUND_JOB_NOT_FOUND",
    "SESSION_OCCUPIED",
    "SESSION_ALREADY_RUNNING",
    "RUNTIME_UNAVAILABLE",
    "OPERATION_NOT_SUPPORTED",
    "APPROVAL_EXPIRED",
    "QUESTION_ANSWER_FAILED",
    "CODEX_SESSION_VERSION_INCOMPATIBLE",
    "STALE_SESSION_ANCHOR",
    "STALE_THREAD",
    "NATIVE_GOAL_CONFLICT",
    "NATIVE_PROTOCOL_ERROR",
  ].includes(value);
}

export function requireSessionId(value: string | null): string {
  if (!value) throw new RuntimeSessionError("sessionId is required", "INVALID_SESSION_ID");
  return value;
}

export function stringParam(params: Record<string, unknown>, key: string): string | null {
  return typeof params[key] === "string" ? params[key] : null;
}

export function requiredStringParam(params: Record<string, unknown>, key: string): string {
  const value = stringParam(params, key);
  if (!value) throw new RuntimeSessionError(`${key} is required`, "INVALID_SESSION_ID");
  return value;
}

export function numberParam(params: Record<string, unknown>, key: string): number | null {
  return typeof params[key] === "number" && Number.isSafeInteger(params[key]) ? params[key] : null;
}

export function arrayOfStrings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
}

export function arrayOfNumbers(value: unknown): number[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "number") ? value : undefined;
}

export function messagePayloadParam(value: unknown): SessionMessagePayload | undefined {
  if (!value || typeof value !== "object") return undefined;
  const payload = value as Record<string, unknown>;
  const images = arrayOfStrings(payload.images);
  const agentIds = arrayOfStrings(payload.agentIds);
  const agentName = typeof payload.agentName === "string" ? payload.agentName : undefined;
  const runOptions = normalizeSessionMessageRunOptions(payload.runOptions);
  return {
    ...(images?.length ? { images } : {}),
    ...(agentIds?.length ? { agentIds } : {}),
    ...(agentName ? { agentName } : {}),
    ...(runOptions ? { runOptions } : {}),
  };
}

export function nativeAgentTypeParam(params: Record<string, unknown>, key: string): NativeAgentType {
  const value = stringParam(params, key);
  if (isNativeAgentType(value)) return value;
  throw new RuntimeSessionError("A native agent type is required", "INVALID_SESSION_ID");
}

export function controllerParam(value: unknown): NativeRuntimeController {
  if (value === "desktop" || value === "web") return value;
  return "web";
}

export function runOverridesParam(params: Record<string, unknown>): NativeRunOverrides | undefined {
  const options = normalizeSessionMessageRunOptions(params.runOverrides);
  const raw = params.runOverrides as Record<string, unknown> | undefined;
  const hostedCaRunToken = raw && stringParam(raw, "hostedCaRunToken");
  const roleIds = arrayOfStrings(raw?.roleIds);
  const botMemoryId = raw && stringParam(raw, "botMemoryId");
  const allowBotTools = raw?.allowBotTools === false || raw?.allowBotTools === "delegate" || raw?.allowBotTools === "self" ? raw.allowBotTools : undefined;
  if (!options && !hostedCaRunToken && !roleIds?.length && allowBotTools === undefined) return undefined;
  const { model, reasoningEffort, attachments, codexMode, profileId } = options ?? {};
  return {
    ...(allowBotTools === undefined ? {} : { allowBotTools, ...(botMemoryId ? { botMemoryId } : {}) }),
    ...(roleIds?.length ? { roleIds } : {}),
    ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(attachments?.length ? { attachments } : {}), ...(codexMode ? { codexMode } : {}),
    ...(profileId ? { profileId } : {}), ...(hostedCaRunToken ? { hostedCaRunToken } : {}),
  };
}

export function queryParam(params: Record<string, unknown>): SessionHistoryQuery | undefined {
  const before = stringParam(params, "before") || undefined;
  const after = stringParam(params, "after") || undefined;
  const anchor = stringParam(params, "anchor") || undefined;
  const limit = numberParam(params, "limit") ?? undefined;
  const view = params.view === "core" || params.view === "trace" ? params.view : undefined;
  const imageView = view === "core" && params.imageView === "source" ? params.imageView : undefined;
  const revision = stringParam(params, "revision") || undefined;
  const turnId = stringParam(params, "turnId") || undefined;
  return before || after || anchor || limit !== undefined || view || revision || turnId
    ? { before, after, anchor, limit, view, revision, turnId, ...(imageView ? { imageView } : {}) }
    : undefined;
}

export function toolResultRefParam(
  params: Record<string, unknown>,
): Pick<SessionToolResultRef, "turnId" | "itemId" | "revision"> {
  const turnId = stringParam(params, "turnId");
  const itemId = stringParam(params, "itemId");
  const revision = stringParam(params, "revision");
  if (!turnId || !itemId || !revision) {
    throw new RuntimeSessionError("A complete tool result reference is required", "INVALID_SESSION_ID");
  }
  return { turnId, itemId, revision };
}

export function workspaceQueryParam(params: Record<string, unknown>): WorkspaceQuery {
  return {
    cursor: stringParam(params, "cursor"),
    limit: numberParam(params, "limit") ?? undefined,
    refresh: params.refresh === true,
    since: stringParam(params, "since"),
  };
}

export function workspaceSessionQueryParam(params: Record<string, unknown>): WorkspaceSessionQuery {
  return {
    cursor: stringParam(params, "cursor"),
    limit: numberParam(params, "limit") ?? undefined,
    refresh: params.refresh === true,
  };
}

export function isAddressInUse(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "EADDRINUSE");
}

/** Scan each UTF-8 chunk once. Searching the accumulated string after every
 * read forces V8 to copy progressively larger prefixes of large JSON lines. */
export function onBrokerLine(socket: Readable, receive: (line: string) => void): void {
  const parts: string[] = [];
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    let start = 0;
    while (start < chunk.length && !socket.destroyed) {
      const end = chunk.indexOf("\n", start);
      if (end < 0) {
        parts.push(chunk.slice(start));
        return;
      }
      let line = chunk.slice(start, end);
      if (parts.length) {
        parts.push(line);
        line = parts.join("");
        parts.length = 0;
      }
      start = end + 1;
      const trimmed = line.trim();
      if (trimmed) receive(trimmed);
    }
  });
}

export function openBrokerSocket(path: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new RuntimeSessionError("Timed out connecting to native runtime broker", "RUNTIME_UNAVAILABLE"));
    }, 2_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeListener("error", onError);
      resolve(socket);
    });
    const onError = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once("error", onError);
  });
}
