import { getDatabase, SQLiteEngineSwitchRepository } from "@agent/core";
import { resolveNativeRuntimeDirectory, RuntimeSessionError } from "@agent/native-runtime";
import { getServerBaseDir } from "../host/server-data-dir";

let repository: SQLiteEngineSwitchRepository | undefined;

/** The detached broker and all gateways share one authoritative switch ledger. */
export function getEngineSwitchRepository(): SQLiteEngineSwitchRepository {
  if (!repository) {
    const destination = getDatabase(resolveNativeRuntimeDirectory()).db;
    const candidate = new SQLiteEngineSwitchRepository(destination);
    const legacy = getDatabase(getServerBaseDir()).db;
    if (legacy !== destination) candidate.importLegacy(new SQLiteEngineSwitchRepository(legacy));
    repository = candidate;
  }
  return repository;
}

export function assertCustomerEngineThreadRunnable(sessionId: string): void {
  const ledger = getEngineSwitchRepository();
  const key = ledger.records.threadOfSession(sessionId) ?? `engine-thread:${sessionId}`;
  if (ledger.isLocked(key)) throw new RuntimeSessionError("会话正在切换引擎，请稍后重试", "STALE_THREAD");
  const thread = ledger.threads.get(key);
  if (thread && thread.currentSessionId !== sessionId) {
    throw new RuntimeSessionError("此线程已切换到另一个引擎，请从当前会话继续", "STALE_THREAD");
  }
}
