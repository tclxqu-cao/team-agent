import { randomUUID } from "node:crypto";
import { nativeRecord, type NativeRpcConnection } from "../transport/native-rpc-client.js";

async function idleRevision(rpc: NativeRpcConnection, sessionId: string, messageId: string): Promise<number | null> {
  const snapshot = await rpc.request("session/read", { sessionId, messageLimit: 1 }, 3_000);
  const runtime = nativeRecord(snapshot.runtime);
  const last = Array.isArray(snapshot.messages) ? snapshot.messages.at(-1) : undefined;
  const info = nativeRecord(nativeRecord(last).info);
  if (nativeRecord(snapshot.session).sessionId !== sessionId || runtime.activeTurnId
    || !Array.isArray(runtime.pendingRequestIds) || runtime.pendingRequestIds.length
    || info.role !== "assistant" || (info.messageId ?? info.id) !== messageId) return null;
  const revision = runtime.stateRevision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
}

function confident(value: unknown): boolean {
  return typeof value === "number" && value >= 0.8 && value <= 1;
}

/** Only predict a complete next input on the resident session. Never forward a draft. */
export async function predictZCodeInput(
  rpc: NativeRpcConnection, sessionId: string, messageId: string, signal: AbortSignal,
): Promise<string | null> {
  const enabled = process.env.ZCODE_REMOTE_INPUT_PREDICTION?.trim();
  if ((enabled && enabled !== "1") || signal.aborted) return null;
  const revision = await idleRevision(rpc, sessionId, messageId);
  if (revision === null || signal.aborted) return null;
  const requestId = randomUUID();
  const result = await rpc.request("v4/conversation/inputPrediction", { sessionId, revision, requestId }, 22_000);
  if (signal.aborted || result.requestId !== requestId || result.decision !== "show"
    || !confident(result.topConfidence) || !Array.isArray(result.candidates) || result.candidates.length > 3) return null;
  const { text, confidence } = nativeRecord(result.candidates[0]);
  if (!confident(confidence) || typeof text !== "string" || !text.trim() || text.length > 40 || /[\r\n]/.test(text)) return null;
  // ZCode uses revision as a cache key, and can return a sample after the session has changed.
  return await idleRevision(rpc, sessionId, messageId) === revision && !signal.aborted ? text : null;
}
