import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionQueryIndex, EngineSwitchLedger, paginateSessionHistory, scopedHistory,
  sessionHistoryMessageId, SQLiteDatabase, SQLiteEngineSwitchRepository, type EngineSwitchRecord, type Message, type Session,
  type SessionHistoryQuery } from "@agent/core";
import { EngineHistoryStore } from "./history-store";
import { encodeUnifiedSessionId, RuntimeSessionError } from "@agent/native-runtime";
const mocks = vi.hoisted(() => ({ ledger: null as unknown, store: null as unknown,
  get: vi.fn(), getSummary: vi.fn(), getQueryIndex: vi.fn(), getSessionToolResult: vi.fn(), legacy: null as Session | null }));
vi.mock("./container", () => ({ getEngineSwitchContainer: () => ({ ledger: mocks.ledger }) }));
vi.mock("./delete-session", () => ({ restorePreviouslyDeletedEngineThreads: () => undefined }));
vi.mock("./history-store", async (original) => ({ ...await original<typeof import("./history-store")>(), getEngineHistoryStore: () => mocks.store }));
vi.mock("../native-runtime/native-runtime-service", () => ({ getNativeRuntimeService: () => mocks }));
vi.mock("../../app/api/agent-host", () => ({ agentHost: {
  getSessionStore: () => ({ get: async (id: string) => mocks.legacy?.id === id ? mocks.legacy : null }),
  getRecoverableRun: () => null,
  isSessionRunning: () => false,
  resolveSessionWorkingDirectory: async () => "/tmp",
} }));
import { loadEngineThreadHistory, loadEngineThreadQueryIndex, loadEngineThreadToolResult } from "./history";
import { GET } from "../../app/api/sessions/[id]/thread-history/route";

let directory: string, db: SQLiteDatabase, repository: SQLiteEngineSwitchRepository, store: EngineHistoryStore;
const SESSION_A = encodeUnifiedSessionId("opencode", "A");
const SESSION_B = encodeUnifiedSessionId("opencode", "B");
const SESSION_C = encodeUnifiedSessionId("opencode", "C");
const SESSION_D = encodeUnifiedSessionId("opencode", "D");
const msg = (content: string): Message => ({ role: "user", content });
const pair = (input: string): Message[] => [msg(input), { role: "assistant", content: `answer:${input}` }];
function record(id: string, from: string, to: string, messages: Message[], agentType: "codex" | "claude-code" | "opencode" = "claude-code"): EngineSwitchRecord {
  return { id, threadKey: "t", fromSessionId: from, fromAgentType: agentType, toSessionId: to,
    toAgentType: "opencode", strategy: "create", handoffId: null, coveredThroughHistoryId: null,
    sourceSnapshot: messages, phaseMessages: scopedHistory(messages, from, 0, id), at: "now" };
}
function setup(a: Message[], b: Message[] = [], activeType: "codex" | "opencode" = "opencode") {
  repository.records.append(record("ab", SESSION_A, SESSION_B, a));
  setActive(SESSION_B, b, activeType);
}
function setActive(id: string, messages: Message[], agentType: "codex" | "opencode") {
  repository.threads.ensure({ threadKey: "t", currentSessionId: id, currentAgentType: agentType, created: "now", updated: "now" });
  mocks.get.mockImplementation(async (sid: string, query?: SessionHistoryQuery) => {
    expect(sid).toBe(id);
    if (!query) throw new Error("eager full native read is forbidden");
    const page = paginateSessionHistory(messages, [], query, { includePendingQuestions: true });
    return { id, agentType, cwd: "/tmp", title: "active", status: "running", occupancy: "owned-by-customer-agent",
      canResume: true, canDelete: false, nativePermissions: { mode: "test" },
      ...page, history: { ...page.history, delivery: agentType === "codex" ? "core" : "legacy-full" },
      goalState: { active: null, queued: [], history: [] } };
  });
  mocks.getQueryIndex.mockImplementation(async () => buildSessionQueryIndex(id, messages));
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.legacy = null;
  directory = mkdtempSync(join(tmpdir(), "engine-history-")); db = new SQLiteDatabase(directory);
  repository = new SQLiteEngineSwitchRepository(db.db); store = new EngineHistoryStore(db.db);
  mocks.ledger = new EngineSwitchLedger(repository); mocks.store = store;
});
afterEach(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

describe("switched thread history performance and identity", () => {
  it("merges the Codex phase and only new CA turns after returning to the original CA session", async () => {
    const id = "legacy-ca";
    const prior = pair("original CA");
    const boundary = sessionHistoryMessageId(1, prior[1]);
    mocks.legacy = {
      id, title: "CA thread", projectId: "", created: "now", updated: "now", status: "idle",
      metadata: {}, messages: [...prior, ...pair("back on CA")], events: [],
    };
    repository.records.append({
      ...record("out", id, SESSION_B, prior),
      fromAgentType: "customer-agent", toAgentType: "codex", sourceHistoryLastId: boundary, sourceHistoryItemCount: 2,
    });
    repository.records.append({
      ...record("back", SESSION_B, id, pair("work on Codex"), "codex"),
      toAgentType: "customer-agent",
    });
    repository.threads.ensure({ threadKey: "t", currentSessionId: id, currentAgentType: "customer-agent", created: "now", updated: "now" });

    const detail = await loadEngineThreadHistory(id);
    expect(detail).toMatchObject({ id, agentType: "customer-agent", activeSessionId: id, messageQueueVersion: 1 });
    expect(detail?.messages.filter(message => message.role === "user").map(message => message.content))
      .toEqual(["original CA", "work on Codex", "back on CA"]);
    const index = await loadEngineThreadQueryIndex(id);
    expect(index?.entries.map(query => query.preview)).toEqual(["original CA", "work on Codex", "back on CA"]);
    expect(mocks.get).not.toHaveBeenCalled();
  });
  it("returns paged snapshots for a missing pending ZCode target and preserves other failures", async () => {
    const zcode = encodeUnifiedSessionId("zcode", "sess-missing");
    repository.records.append({ ...record("ab", SESSION_A, zcode, [msg("first"), msg("second")]), fromAgentType: "qoder",
      toAgentType: "zcode", handoffId: "handoff" });
    repository.threads.ensure({ threadKey: "t", currentSessionId: zcode, currentAgentType: "zcode", created: "now", updated: "now" });
    repository.handoffs.insert({ id: "handoff", threadKey: "t", fromSessionId: SESSION_A, fromAgentType: "qoder",
      toSessionId: zcode, toAgentType: "zcode", strategy: "full", summaryText: "", omittedHistoryIds: [],
      status: "pending", createdBy: "system", created: "now", consumedAt: null });
    mocks.getSummary.mockResolvedValue({ title: "Original", cwd: "/tmp/original" });
    const missing = new RuntimeSessionError("Session is not available: sess-missing", "NATIVE_PROTOCOL_ERROR");
    mocks.get.mockRejectedValue(missing);

    const response = await GET(new Request("http://localhost/api/history?limit=1"), { params: { id: SESSION_A } });
    expect(response.status).toBe(200);
    const detail = await response.json();
    expect(detail).toMatchObject({ id: zcode, readOnly: true, title: "Original",
      engineSwitchRecovery: { sourceSessionId: zcode, targetAgentType: "qoder" },
      history: { totalItems: 3 }, messages: [{ name: "__thread_switch__", content: "qoder → zcode" }] });
    const older = await loadEngineThreadHistory(SESSION_A, { before: detail.history.olderCursor, limit: 2 });
    expect(older?.messages.map(item => item.content)).toEqual(["first", "second"]);
    const index = await loadEngineThreadQueryIndex(SESSION_A);
    expect(index?.sessionId).toBe(SESSION_A);
    expect(index?.entries.map(item => item.preview)).toEqual(["first", "second"]);
    expect(mocks.getQueryIndex).not.toHaveBeenCalled();

    const timeout = new RuntimeSessionError("Timed out connecting to native runtime broker", "RUNTIME_UNAVAILABLE");
    mocks.get.mockRejectedValueOnce(timeout);
    await expect(loadEngineThreadHistory(SESSION_A)).rejects.toBe(timeout);
    repository.handoffs.markConsumed("handoff", "now");
    await expect(loadEngineThreadHistory(SESSION_A)).rejects.toBe(missing);
  });

  it("pages 300 frozen items without rereading snapshots or full native history", async () => {
    setup(Array.from({ length: 300 }, (_, index) => msg(`item-${index}`)));
    const raw = vi.spyOn(store, "raw");
    let before: string | undefined;
    const seen: string[] = [];
    for (let page = 0; page < 4; page++) {
      const response = await GET(new Request(`http://localhost/api/history?limit=100${before ? `&before=${encodeURIComponent(before)}` : ""}`), { params: { id: SESSION_A } });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.history.totalItems).toBe(301); expect(body.activeSessionId).toBe(SESSION_B);
      expect(body.status).toBe("running"); expect(body.canDelete).toBe(false);
      if (page === 0) {
        expect(body.omitted).toBe(201); expect(body.truncated).toBe(true);
        expect(body.messages.at(-1)).toMatchObject({ name: "__thread_switch__", content: "claude-code → opencode" });
      }
      seen.push(...body.messages.map((message: Message) => message.content)); before = body.history.nextCursor;
    }
    expect(new Set(seen).size).toBe(301); expect(before).toBeNull();
    expect(raw).toHaveBeenCalledTimes(1);
    expect(mocks.get.mock.calls.every(([id, query]) => id === SESSION_B && query?.limit <= 100)).toBe(true);
  });

  it("keeps repeated prompts distinct and recovers full text by item identity", async () => {
    setup([msg("继续"), msg("x".repeat(6_000) + "TAIL")], [msg("继续")]);
    const loaded = await loadEngineThreadHistory(SESSION_A);
    const prompts = loaded!.messages.filter((message) => message.content === "继续");
    expect(prompts).toHaveLength(2); expect(prompts[0].historyId).not.toBe(prompts[1].historyId);
    const long = loaded!.messages.find((message) => message.content.endsWith("TAIL"))!;
    const response = await GET(new Request(`http://localhost/api/history?itemId=${encodeURIComponent(long.historyId!)}&textOffset=4000`), { params: { id: SESSION_B } });
    const body = await response.json(); expect(body.item.content).toHaveLength(2_004);
    expect(body.item.content).toMatch(/TAIL$/); expect(body.nextTextOffset).toBeNull();
  });

  it("keeps both paging directions contiguous across frozen/native phase boundaries", async () => {
    const inputs = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => pair(`${prefix}-${index}`)).flat();
    repository.records.append(record("ab", SESSION_A, SESSION_B, inputs("A", 12)));
    repository.records.append(record("bc", SESSION_B, SESSION_C, inputs("B", 13), "opencode"));
    repository.records.append(record("cd", SESSION_C, SESSION_D, []));
    setActive(SESSION_D, inputs("D", 35), "opencode");
    const expected = [...Array.from({ length: 12 }, (_, index) => `A-${index}`),
      ...Array.from({ length: 13 }, (_, index) => `B-${index}`), ...Array.from({ length: 35 }, (_, index) => `D-${index}`)];
    for (const limit of [1, 3, 7, 50]) {
      let page = await loadEngineThreadHistory(SESSION_D, { limit });
      const pages = [page!];
      const seenCursors = new Set<string>();
      while (page!.history.nextCursor) {
        const before = page!.history.nextCursor;
        expect(seenCursors.has(before)).toBe(false); seenCursors.add(before);
        page = await loadEngineThreadHistory(SESSION_D, { before, limit }); pages.unshift(page!);
      }
      expect(pages.flatMap((part) => part.messages.filter((message) => message.role === "user").map((message) => message.content))).toEqual(expected);
    }
    const index = await loadEngineThreadQueryIndex(SESSION_D);
    let page = await loadEngineThreadHistory(SESSION_D, { anchor: index!.entries[23].pageToken, limit: 3 });
    const pages = [page!];
    const cursors = new Set<string>();
    while (page!.history.newerCursor) {
      const after = page!.history.newerCursor;
      expect(cursors.has(after)).toBe(false); cursors.add(after);
      page = await loadEngineThreadHistory(SESSION_D, { after, limit: 3 }); pages.push(page!);
    }
    const collected = pages.flatMap((part) => part.messages.filter((message) => message.role === "user").map((message) => message.content));
    expect(collected).toEqual(expected.slice(expected.indexOf(collected[0])));
  });

  it("keeps frozen tool output unloaded and routes reused call ids to their own source", async () => {
    const tools = (result: string): Message[] => [msg("read"),
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "Read", arguments: { path: "file.txt" } }] },
      { role: "tool", content: result, toolCallId: "call-1" },
    ];
    setup(tools("A_OUTPUT"), tools("B_OUTPUT"));
    const body = await loadEngineThreadHistory(SESSION_B);
    const results = body!.messages.filter((message) => message.role === "tool");
    expect(results.map((message) => message.content)).toEqual(["", "B_OUTPUT"]);
    expect(new Set(body!.messages.flatMap((message) => message.toolCalls?.map((call) => call.id) ?? [])).size).toBe(2);
    expect((await loadEngineThreadToolResult(SESSION_B, results[0].toolResultRef!))?.content).toBe("A_OUTPUT");
    mocks.get.mockRejectedValue(new Error("active engine offline"));
    expect((await loadEngineThreadToolResult(SESSION_B, results[0].toolResultRef!))?.content).toBe("A_OUTPUT");
    expect(mocks.getSessionToolResult).not.toHaveBeenCalled();
  });

  it("does not ship old Codex execution/tool bodies in core pages or prefetch", async () => {
    const huge = "secret-body:" + "x".repeat(2_000_000);
    const old = [...pair("old"), { role: "assistant" as const, content: "", toolCalls: [{ id: "call", name: "Read", arguments: { text: huge } }] },
      { role: "tool" as const, content: huge, toolCallId: "call" },
      { role: "assistant" as const, content: "", presentation: { reasoning: [{ itemId: "r", sectionIndex: 0, text: huge }] } }];
    repository.records.append(record("ab", SESSION_A, SESSION_B, old, "codex")); setActive(SESSION_B, pair("new"), "opencode");
    const core = await loadEngineThreadHistory(SESSION_B, { limit: 2 });
    const older = await loadEngineThreadHistory(SESSION_B, { before: core!.history.nextCursor!, limit: 2 });
    expect(JSON.stringify(core).length).toBeLessThan(5000); expect(JSON.stringify(older).length).toBeLessThan(5000);
    expect(older!.history.delivery).toBe("core");
    const turnId = older!.messages.find((message) => message.role === "user")!.presentation!.executionTrace!.turnId;
    const trace = await loadEngineThreadHistory(SESSION_B, { view: "trace", turnId, revision: older!.history.revision });
    expect(JSON.stringify(trace).length).toBeLessThan(12_000);
    const tool = trace!.messages.find((message) => message.role === "tool")!;
    expect(tool.content).toBe(""); expect(tool.toolResultRef?.byteSize).toBe(Buffer.byteLength(huge));
    const result = await loadEngineThreadToolResult(SESSION_B, tool.toolResultRef!);
    expect(result?.content).toBe(huge);
    // The persisted lightweight index is independent of native session availability.
    const reopened = new EngineHistoryStore(db.db);
    expect(JSON.stringify(reopened.page("ab", 0, 2))).not.toContain("secret-body");
  });

  it("uses native core ordinals when returning to Codex after a tool-heavy phase", async () => {
    const old = pair("A-old");
    const boundary = paginateSessionHistory(old, [], { limit: 1 });
    repository.records.append({ ...record("ab", SESSION_A, SESSION_B, [...old,
      { role: "assistant", content: "", toolCalls: [{ id: "call", name: "Read", arguments: {} }] },
      { role: "tool", content: "output", toolCallId: "call" }], "codex"),
      sourceHistoryItemCount: 2, sourceHistoryLastId: boundary.messages.at(-1)!.historyId });
    repository.records.append(record("ba", SESSION_B, SESSION_A, pair("B-work"), "opencode"));
    setActive(SESSION_A, [...old, ...pair("A-new")], "codex");
    const latest = await loadEngineThreadHistory(SESSION_A, { limit: 2, view: "core" });
    expect(latest!.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["A-new"]);
    const index = await loadEngineThreadQueryIndex(SESSION_A);
    expect(index!.entries.map((entry) => entry.preview)).toEqual(["A-old", "B-work", "A-new"]);
    for (const entry of index!.entries) {
      const page = await loadEngineThreadHistory(SESSION_A, { anchor: entry.pageToken, limit: 2 });
      expect(page!.messages.some((message) => message.historyId === entry.messageId)).toBe(true);
    }
    const all = await loadEngineThreadHistory(SESSION_A, { limit: 100 });
    expect(all!.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["A-old", "B-work", "A-new"]);
  });

  it("retains all active messages if a resumed source boundary no longer matches", async () => {
    const r = record("ab", SESSION_A, SESSION_B, pair("old"));
    repository.records.append({ ...r, sourceHistoryItemCount: 2, sourceHistoryLastId: "opaque-old-id" });
    repository.records.append(record("ba", SESSION_B, SESSION_A, [])); setActive(SESSION_A, pair("compacted"), "codex");
    const page = await loadEngineThreadHistory(SESSION_A, { limit: 100 });
    expect(page!.segments.at(-1)?.boundaryUncertain).toBe(true);
    expect(page!.messages.some((message) => message.content === "compacted")).toBe(true);
  });

  it("does not relabel a transcript from an older broker as an active turn trace", async () => {
    setup(pair("old"), [...pair("previous"), msg("new")], "codex");
    const core = await loadEngineThreadHistory(SESSION_B);
    await expect(loadEngineThreadHistory(SESSION_B, {
      view: "trace", turnId: "new", revision: core!.history.revision,
    })).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
  });

  it("keeps active trace and tool identities compatible with live native events", async () => {
    setup(pair("old"), [{ ...msg("new"), presentation: { executionTrace: { turnId: "turn-native" } } }], "codex");
    const core = await loadEngineThreadHistory(SESSION_B);
    expect(core!.messages.at(-1)?.presentation?.executionTrace?.turnId).toBe("turn-native");
    const original = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(async (id, query) => query?.view === "trace" ? {
      ...await original(id, { limit: 1 }), history: { delivery: "trace", revision: query.revision }, messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "Read", arguments: {} }], presentation: { executionTrace: { turnId: "turn-native" } } },
        { role: "tool", content: "", toolCallId: "call-1", toolResultRef: { turnId: "turn-native", itemId: "call-1", revision: "native-rev", byteSize: 1 } },
      ],
    } : original(id, query));
    const trace = await loadEngineThreadHistory(SESSION_B, { view: "trace", turnId: "turn-native", revision: core!.history.revision });
    expect(trace!.messages[0].toolCalls?.[0].id).toBe("call-1");
    mocks.getSessionToolResult.mockResolvedValue({ content: "ok" });
    expect(trace!.messages[1].toolResultRef).toEqual({ turnId: "turn-native", itemId: "call-1", revision: "native-rev", byteSize: 1 });
    expect(await loadEngineThreadToolResult(SESSION_B, trace!.messages[1].toolResultRef!)).toBeNull();
    expect(mocks.getSessionToolResult).not.toHaveBeenCalled();
  });

  it("returns a stale-anchor code for cursors from a different switch generation", async () => {
    setup(pair("old"));
    const response = await GET(new Request("http://localhost/api/history?before=engine-history.v1.old-generation.2"), { params: { id: SESSION_B } });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("STALE_SESSION_ANCHOR");
  });

  it("indexes unsnapshotted legacy history once and preserves explicit boundary uncertainty", async () => {
    const legacy = { ...record("ab", SESSION_A, SESSION_B, []), sourceSnapshot: undefined, phaseMessages: undefined };
    repository.records.append(legacy); setActive(SESSION_B, [], "opencode");
    const activeGet = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(async (id, query) => id === SESSION_A && !query
      ? { id: SESSION_A, agentType: "claude-code", messages: pair("legacy"), events: [] }
      : activeGet(id, query));
    const first = await loadEngineThreadHistory(SESSION_B, { limit: 100 });
    expect(first!.segments[0].boundaryUncertain).toBe(true);
    expect(first!.messages.some((message) => message.content === "legacy")).toBe(true);
    await loadEngineThreadHistory(SESSION_B, { limit: 1 });
    expect(mocks.get.mock.calls.filter(([, query]) => !query)).toHaveLength(1);
    const itemId = first!.messages.find((message) => message.role === "user")!.historyId!;
    const response = await GET(new Request(`http://localhost/api/history?itemId=${encodeURIComponent(itemId)}`), { params: { id: SESSION_B } });
    expect((await response.json()).item.content).toBe("legacy");
    expect(mocks.get.mock.calls.filter(([, query]) => !query)).toHaveLength(1);
  });

  it("recovers only an envelope prompt's preview using native core paging", async () => {
    const raw = "[引擎切换上下文交接 · A → B] context\n\n[agentroam:current-user-message]\nactual-question";
    setup(pair("old"), pair(raw), "codex");
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(async (id, query) => {
      const page = await get(id, query);
      return { ...page, messages: page.messages.map((message: Message) => message.content === raw ? { ...message, content: "actual-question" } : message) };
    });
    const index = await loadEngineThreadQueryIndex(SESSION_B);
    expect(index!.entries.at(-1)?.preview).toBe("actual-question");
    expect(mocks.get.mock.calls.filter(([, query]) => query?.anchor)).toHaveLength(1);
    await loadEngineThreadQueryIndex(SESSION_B);
    expect(mocks.get.mock.calls.filter(([, query]) => query?.anchor)).toHaveLength(1);
  });

  it("leaves ordinary reads on the existing path without opening the history index", async () => {
    const raw = vi.spyOn(store, "raw");
    expect(await loadEngineThreadHistory("ordinary")).toBeNull();
    expect(mocks.get).not.toHaveBeenCalled(); expect(raw).not.toHaveBeenCalled();
  });
});
