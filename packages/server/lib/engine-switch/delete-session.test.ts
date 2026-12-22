import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteDatabase, SQLiteEngineSwitchRepository, type EngineSwitchRecord } from "@agent/core";
import { RuntimeSessionError } from "@agent/native-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteEngineThreadSession, restorePreviouslyDeletedEngineThreads } from "./delete-session";

const mocks = vi.hoisted(() => ({ repository: null as unknown, summary: vi.fn() }));
vi.mock("./state", () => ({ getEngineSwitchRepository: () => mocks.repository }));
vi.mock("./session-access", () => ({ engineSessionSummary: mocks.summary }));

const ab: EngineSwitchRecord = {
  id: "ab", threadKey: "thread", fromSessionId: "a", fromAgentType: "codex",
  toSessionId: "b", toAgentType: "zcode", strategy: "create",
  handoffId: "handoff", coveredThroughHistoryId: null, at: "now",
};
const bc: EngineSwitchRecord = {
  ...ab, id: "bc", fromSessionId: "b", fromAgentType: "zcode",
  toSessionId: "c", toAgentType: "opencode", handoffId: null,
};

let directory: string;
let db: SQLiteDatabase;
let repository: SQLiteEngineSwitchRepository;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "engine-thread-delete-"));
  db = new SQLiteDatabase(directory);
  repository = new SQLiteEngineSwitchRepository(db.db);
  mocks.repository = repository;
  mocks.summary.mockReset().mockImplementation(async (id: string) => ({ id, agentType: id === "a" ? "codex" : "zcode" }));
  repository.threads.ensure({
    threadKey: "thread", currentSessionId: "c", currentAgentType: "opencode", created: "now", updated: "now",
  });
  repository.records.append(ab);
  repository.records.append(bc);
  repository.handoffs.insert({
    id: "handoff", threadKey: "thread", fromSessionId: "a", fromAgentType: "codex",
    toSessionId: "b", toAgentType: "zcode", strategy: "full", summaryText: "Prior context",
    omittedHistoryIds: [], status: "pending", createdBy: "system", created: "now", consumedAt: null,
  });
  repository.handoffs.supersedePendingForThread("thread", "now");
});
afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("deleting the current Agent session", () => {
  it("restores one source at a time and preserves earlier history and its pending handoff", async () => {
    expect(repository.supersededSessions()).toEqual(new Map([["a", "c"], ["b", "c"]]));
    await deleteEngineThreadSession("c", async () => {});
    expect(repository.threads.get("thread")?.currentSessionId).toBe("b");
    expect(repository.records.list("thread").map(record => record.id)).toEqual(["ab"]);
    expect(repository.supersededSessions()).toEqual(new Map([["a", "b"]]));
    expect(repository.handoffs.pendingForSession("b")?.id).toBe("handoff");

    await deleteEngineThreadSession("b", async () => {});
    expect(repository.threads.get("thread")?.currentSessionId).toBe("a");
    expect(repository.records.list("thread")).toEqual([]);
    expect(repository.supersededSessions().size).toBe(0);
    expect(repository.handoffs.pendingForSession("b")).toBeNull();
  });

  it("keeps the current session if deletion fails and refuses to delete a hidden source", async () => {
    const remove = vi.fn().mockRejectedValue(new Error("failed deletion"));
    await expect(deleteEngineThreadSession("b", remove)).rejects.toMatchObject({ code: "STALE_THREAD" });
    expect(remove).not.toHaveBeenCalled();
    await expect(deleteEngineThreadSession("c", remove)).rejects.toThrow("failed deletion");
    expect(repository.threads.get("thread")?.currentSessionId).toBe("c");
    expect(repository.records.list("thread")).toHaveLength(2);
  });

  it("repairs a confirmed old deletion even if the previous Agent is offline", async () => {
    expect(restorePreviouslyDeletedEngineThreads()).toBeUndefined();
    db.db.exec("CREATE TABLE native_runtime_hidden_session (session_id TEXT PRIMARY KEY)");
    db.db.prepare("INSERT INTO native_runtime_hidden_session VALUES (?)").run("c");
    mocks.summary.mockRejectedValueOnce(new RuntimeSessionError("offline", "RUNTIME_UNAVAILABLE"));
    await restorePreviouslyDeletedEngineThreads();
    expect(repository.threads.get("thread")?.currentSessionId).toBe("b");
    expect(repository.deletedThreadHeads()).toEqual([]);
  });

  it("skips a source the provider confirms has been deleted", async () => {
    mocks.summary.mockRejectedValueOnce(new RuntimeSessionError("deleted", "SESSION_NOT_FOUND"));
    await deleteEngineThreadSession("c", async () => {});
    expect(repository.threads.get("thread")?.currentSessionId).toBe("a");
    expect(repository.records.list("thread")).toEqual([]);
  });
});
