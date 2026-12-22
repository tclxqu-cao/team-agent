import { randomUUID } from "node:crypto";
import type { AgentType } from "@agent/core";
import { RuntimeSessionError } from "@agent/native-runtime";
import { isMissingZCodeSwitchSession } from "./native-runtime-gateway";
import { engineSessionSummary } from "./session-access";
import { getEngineSwitchRepository } from "./state";

let restoration: Promise<void> | undefined;

/** Recover deletions recorded by earlier versions, including a shutdown that
 * happened between hiding the native session and updating the switch ledger. */
export function restorePreviouslyDeletedEngineThreads(): Promise<void> | undefined {
  if (restoration) return restoration;
  const heads = getEngineSwitchRepository().deletedThreadHeads();
  if (!heads.length) return;
  restoration = Promise.allSettled(heads.map(id => deleteEngineThreadSession(id, async () => {})))
    .then(() => undefined).finally(() => { restoration = undefined; });
  return restoration;
}

/** Remove only the current provider session, then reopen the latest surviving source. */
export async function deleteEngineThreadSession(sessionId: string, remove: () => Promise<unknown>) {
  const repository = getEngineSwitchRepository();
  const threadKey = repository.records.threadOfSession(sessionId) ?? `engine-thread:${sessionId}`;
  const owner = randomUUID();
  if (!repository.acquire(threadKey, owner, Date.now() + 120_000)) {
    throw new RuntimeSessionError("会话正在切换引擎，请稍后重试", "STALE_THREAD");
  }
  try {
    const records = repository.records.list(threadKey, false);
    if (!records.length) {
      await remove();
      return;
    }
    if (repository.threads.get(threadKey)?.currentSessionId !== sessionId) {
      throw new RuntimeSessionError("请从当前会话删除，旧引擎历史仍在该会话中", "STALE_THREAD");
    }
    const visited = new Set([sessionId]);
    let firstRemovedRecordId = records[0]!.id;
    let restored: { id: string; agentType: AgentType } | undefined;
    for (const record of [...records].reverse()) {
      if (visited.has(record.fromSessionId)) continue;
      visited.add(record.fromSessionId);
      try {
        await engineSessionSummary(record.fromSessionId);
      } catch (error) {
        const missing = error instanceof RuntimeSessionError && (error.code === "SESSION_NOT_FOUND"
          || (record.fromSessionId.startsWith("runtime:") && isMissingZCodeSwitchSession(record.fromSessionId, error)));
        if (missing) continue;
      }
      // A runtime outage does not delete the session referenced by the ledger.
      restored = { id: record.fromSessionId, agentType: record.fromAgentType };
      firstRemovedRecordId = record.id;
      break;
    }
    await remove();
    repository.rewindAfterDeletion({ threadKey, owner, deletedSessionId: sessionId, firstRemovedRecordId, restored });
    return restored;
  } finally {
    repository.release(threadKey, owner);
  }
}
