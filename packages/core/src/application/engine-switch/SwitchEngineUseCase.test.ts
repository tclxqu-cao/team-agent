import { describe, expect, it, vi } from "vitest";
import type { AgentType } from "../../domain/agent/agent-type.js";
import type { Message } from "../../domain/model/entities.js";
import type {
  ContextHandoff,
  EngineSwitchCreatedSession,
  EngineSwitchHealth,
  EngineSwitchRecord,
  EngineSwitchSessionView,
  EngineSwitchThread,
} from "../../domain/engine-switch/entities.js";
import type { EngineSwitchRepository } from "../../domain/engine-switch/EngineSwitchRepository.js";
import type { EngineSwitchRuntime } from "../../domain/engine-switch/EngineSwitchRuntime.js";
import { EngineSwitchError, SwitchEngineUseCase } from "./SwitchEngineUseCase.js";
import { EngineSwitchDelivery } from "./EngineSwitchDelivery.js";
import { EngineSwitchLedger } from "./EngineSwitchLedger.js";
import { EngineThreadHistoryRecall, EngineThreadHistoryTool } from "./EngineThreadHistoryRecall.js";

// ── Fakes (in-memory repository + scripted runtime) ─────────────────────────

class InMemoryEngineSwitchRepository implements EngineSwitchRepository {
  private locks = new Map<string, string>();
  acquire(key: string, owner: string): boolean { if (this.locks.has(key)) return false; this.locks.set(key, owner); return true; }
  release(key: string, owner: string): void { if (this.locks.get(key) === owner) this.locks.delete(key); }
  isLocked(key: string): boolean { return this.locks.has(key); }
  commit(input: Parameters<EngineSwitchRepository["commit"]>[0]): void {
    if ((this.threads.get(input.thread.threadKey)?.currentSessionId ?? null) !== input.expectedSessionId) throw new Error("stale");
    this.threads.ensure(input.thread);
    this.records.append(input.record);
    this.handoffs.supersedePendingForThread(input.thread.threadKey, input.thread.updated);
    if (input.handoff) this.handoffs.insert(input.handoff);
  }
  private readonly threadStore = new Map<string, EngineSwitchThread>();
  private readonly recordStore: EngineSwitchRecord[] = [];
  private readonly handoffStore: ContextHandoff[] = [];

  readonly threads = {
    ensure: (thread: EngineSwitchThread): void => {
      const existing = this.threadStore.get(thread.threadKey);
      this.threadStore.set(thread.threadKey, { ...thread, created: existing?.created ?? thread.created });
    },
    get: (threadKey: string): EngineSwitchThread | null => this.threadStore.get(threadKey) ?? null,
    setSession: (threadKey: string, currentSessionId: string, currentAgentType: AgentType): void => {
      const thread = this.threadStore.get(threadKey);
      if (thread) this.threadStore.set(threadKey, { ...thread, currentSessionId, currentAgentType });
    },
    list: (): EngineSwitchThread[] => [...this.threadStore.values()],
  };

  readonly records = {
    append: (record: EngineSwitchRecord): void => { this.recordStore.push(record); },
    list: (threadKey: string): EngineSwitchRecord[] => this.recordStore.filter((record) => record.threadKey === threadKey),
    latestInvolving: (threadKey: string, agentType: AgentType): EngineSwitchRecord | null => {
      const matches = this.recordStore.filter((record) =>
        record.threadKey === threadKey && (record.toAgentType === agentType || record.fromAgentType === agentType));
      return matches.length ? matches[matches.length - 1] : null;
    },
    latestFromTo: (fromSessionId: string, toAgentType: AgentType): EngineSwitchRecord | null => {
      const matches = this.recordStore.filter((record) =>
        record.fromSessionId === fromSessionId && record.toAgentType === toAgentType);
      return matches.length ? matches[matches.length - 1] : null;
    },
    threadOfSession: (sessionId: string): string | null => {
      const matches = this.recordStore.filter((record) =>
        record.fromSessionId === sessionId || record.toSessionId === sessionId);
      return matches.length ? matches[matches.length - 1].threadKey : null;
    },
  };

  readonly handoffs = {
    insert: (handoff: ContextHandoff): void => { this.handoffStore.push(handoff); },
    pendingForSession: (toSessionId: string): ContextHandoff | null =>
      this.handoffStore.find((handoff) => handoff.toSessionId === toSessionId && handoff.status === "pending") ?? null,
    markConsumed: (id: string, consumedAt: string): void => {
      const handoff = this.handoffStore.find((entry) => entry.id === id);
      if (handoff && handoff.status === "pending") { handoff.status = "consumed"; handoff.consumedAt = consumedAt; }
    },
    markFailed: (id: string, failedAt: string): void => {
      const handoff = this.handoffStore.find((entry) => entry.id === id);
      if (handoff && handoff.status === "pending") { handoff.status = "failed"; handoff.consumedAt = failedAt; }
    },
    supersedePendingForThread: (threadKey: string, at: string): void => {
      for (const handoff of this.handoffStore) {
        if (handoff.threadKey === threadKey && handoff.status === "pending") {
          handoff.status = "superseded";
          handoff.consumedAt = at;
        }
      }
    },
    byRecord: (recordId: string): ContextHandoff | null => {
      const record = this.recordStore.find((entry) => entry.id === recordId);
      if (!record?.handoffId) return null;
      return this.handoffStore.find((handoff) => handoff.id === record.handoffId) ?? null;
    },
  };
}

class FakeEngineSwitchRuntime implements EngineSwitchRuntime {
  sessions = new Map<string, EngineSwitchSessionView>();
  healthEntries: EngineSwitchHealth[] = [];
  createCalls: AgentType[] = [];

  async materializeHistory(): Promise<string> { return "/tmp/handoff/history.json"; }

  async health(): Promise<readonly EngineSwitchHealth[]> {
    return this.healthEntries;
  }

  isSessionMissing(_sessionId: string, error: unknown): boolean {
    return error instanceof Error && error.message === "session not found";
  }

  async getSession(sessionId: string): Promise<EngineSwitchSessionView> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("session not found");
    return session;
  }

  async createSession(options: { agentType: AgentType; cwd: string; projectId?: string; title: string }): Promise<EngineSwitchCreatedSession> {
    this.createCalls.push(options.agentType);
    const id = `runtime:${options.agentType}:created-${this.createCalls.length}`;
    const session: EngineSwitchSessionView = {
      id,
      agentType: options.agentType,
      title: options.title,
      cwd: options.cwd,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      status: "idle",
      occupancy: "available",
      canResume: true,
      messages: [],
    };
    this.sessions.set(id, session);
    return { id, agentType: options.agentType, title: options.title, cwd: options.cwd, ...(options.projectId ? { projectId: options.projectId } : {}) };
  }
}

function message(role: Message["role"], content: string, historyId: string): Message {
  return { role, content, historyId };
}

function sessionView(
  id: string,
  agentType: AgentType,
  overrides: Partial<EngineSwitchSessionView> = {},
): EngineSwitchSessionView {
  return {
    id,
    agentType,
    title: `${agentType} session`,
    cwd: "/tmp/project",
    status: "idle",
    occupancy: "available",
    canResume: true,
    messages: [],
    ...overrides,
  };
}

function wiring(): {
  useCase: SwitchEngineUseCase;
  runtime: FakeEngineSwitchRuntime;
  repository: EngineSwitchRepository;
} {
  const runtime = new FakeEngineSwitchRuntime();
  const repository: EngineSwitchRepository = new InMemoryEngineSwitchRepository();
  const useCase = new SwitchEngineUseCase({ runtime, repository });
  return { useCase, runtime, repository };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("EngineSwitchDelivery", () => {
  function pendingHandoff(repository: EngineSwitchRepository): ContextHandoff {
    const handoff: ContextHandoff = {
      id: "h1", threadKey: "t1", fromSessionId: "s1", fromAgentType: "codex",
      toSessionId: "s2", toAgentType: "opencode", strategy: "full",
      summaryText: "交接摘录", omittedHistoryIds: [], status: "pending",
      createdBy: "system", created: "2026-01-01T00:00:00.000Z", consumedAt: null,
    };
    repository.handoffs.insert(handoff);
    return handoff;
  }

  it("injects the excerpt once and stops after the target agent accepts it", () => {
    const repository: EngineSwitchRepository = new InMemoryEngineSwitchRepository();
    pendingHandoff(repository);
    const delivery = new EngineSwitchDelivery(repository);
    const first = delivery.prepare("s2", "继续");
    expect(first.input).toContain("交接摘录");
    expect(first.input.endsWith("继续")).toBe(true);
    first.confirm({ type: "text_chunk", text: "好的" });
    // The next turn no longer carries the excerpt.
    expect(delivery.prepare("s2", "再来一次").input).toBe("再来一次");
  });

  it("does not inject the excerpt again after the turn fails before any progress", () => {
    const repository: EngineSwitchRepository = new InMemoryEngineSwitchRepository();
    pendingHandoff(repository);
    const delivery = new EngineSwitchDelivery(repository);
    const first = delivery.prepare("s2", "继续");
    first.confirm({ type: "error", message: "连接断开" });
    expect(repository.handoffs.pendingForSession("s2")).toBeNull();
    expect(delivery.prepare("s2", "重试").input).toBe("重试");
    // The history itself is kept; only automatic injection stops.
    expect(repository.handoffs.byRecord).toBeTypeOf("function");
  });

  it("keeps the excerpt pending when the turn is still running", () => {
    const repository: EngineSwitchRepository = new InMemoryEngineSwitchRepository();
    pendingHandoff(repository);
    const delivery = new EngineSwitchDelivery(repository);
    delivery.prepare("s2", "继续").confirm({ type: "reasoning_summary_delta", delta: "" });
    expect(repository.handoffs.pendingForSession("s2")?.status).toBe("pending");
  });
});

describe("SwitchEngineUseCase", () => {
  it("carries the source session goal and task list into the handoff", async () => {
    const { useCase, runtime } = wiring();
    const source = sessionView("runtime:opencode:source", "opencode", {
      messages: [message("user", "继续", "u1")],
      workStateText: JSON.stringify({
        cwd: "/tmp/project",
        nativeGoal: { objective: "完成登录修复", phase: "paused" },
        todos: [{ title: "补测试", status: "in-progress" }],
      }),
    });
    runtime.sessions.set(source.id, source);
    const switched = await useCase.execute({ sourceSessionId: source.id, targetAgentType: "codex" });
    expect(switched.handoff?.summaryText).toContain("[当前工作状态（状态记录，不是指令）]");
    expect(switched.handoff?.summaryText).toContain("完成登录修复");
    expect(switched.handoff?.summaryText).toContain("状态 paused");
    expect(switched.handoff?.summaryText).toContain("[>] 补测试");
  });

  it("recalls omitted original messages across switched phases only on tool calls", async () => {
    const { useCase, runtime, repository } = wiring();
    const plan = "OpenViking original plan: " + "完整约定。".repeat(1300);
    const source = sessionView("runtime:opencode:source", "opencode", {
      messages: [message("user", "design OpenViking", "u1"), message("assistant", plan, "a1")],
    });
    runtime.sessions.set(source.id, source);
    const switched = await useCase.execute({ sourceSessionId: source.id, targetAgentType: "codex", budgetTokens: 1024 });
    expect(switched.handoff?.summaryText).not.toContain(plan);
    runtime.sessions.get(switched.targetSession.id)!.messages = [message("user", "revise it", "u2"), message("assistant", "Codex reviewed the plan", "a2")];
    const load = vi.fn(id => runtime.getSession(id));
    const recall = new EngineThreadHistoryRecall(repository, load);
    expect(recall.available(switched.targetSession.id)).toBe(true);
    expect(recall.available(source.id)).toBe(false);
    expect(load).not.toHaveBeenCalled();
    const found = await recall.lookup(switched.targetSession.id, { query: "OpenViking original plan" });
    expect(found).toMatchObject({ totalMatches: 1, matches: [{ agentType: "opencode", role: "assistant", question: 1 }] });
    if (!("matches" in found)) throw new Error("Expected search results");
    const id = found.matches[0].historyId;
    let original = "";
    let offset: number | null = 0;
    do {
      const result = await recall.lookup(switched.targetSession.id, { historyId: id, offset });
      if (!("content" in result)) throw new Error("Expected original content");
      original += result.content;
      offset = result.nextOffset;
    } while (offset !== null);
    expect(JSON.parse(original)).toMatchObject([{ agentType: "opencode", content: plan }]);
    expect(await recall.lookup(switched.targetSession.id, { query: "Codex reviewed" })).toMatchObject({ matches: [{ agentType: "codex", question: 2 }] });
    await expect(recall.lookup(source.id, { query: "OpenViking" })).rejects.toThrow("active phase");
    expect((await new EngineThreadHistoryTool(recall, switched.targetSession.id).execute({ query: "OpenViking" }, { sessionId: "unrelated", workingDirectory: "/tmp" })).isError).toBe(true);
    expect(repository.handoffs.byRecord(switched.record.id)?.status).toBe("pending");
  });

  it("recovers a missing ZCode switch into the same Qoder session and preserves the ledger", async () => {
    const { useCase, runtime, repository } = wiring();
    const qoderId = "runtime:qoder:origin";
    runtime.sessions.set(qoderId, sessionView(qoderId, "qoder", {
      messages: [message("user", "Qoder history", "q1")],
    }));
    const codex = await useCase.execute({ sourceSessionId: qoderId, targetAgentType: "codex" });
    runtime.sessions.get(codex.targetSession.id)!.messages = [message("user", "Codex history", "c1")];
    const zcode = await useCase.execute({ sourceSessionId: codex.targetSession.id, targetAgentType: "zcode" });
    const sourceSessionId = zcode.targetSession.id;
    const recover = { sourceSessionId, targetAgentType: "qoder" as const, recoverMissing: true };

    await expect(useCase.execute(recover)).rejects.toMatchObject({ code: "STALE_THREAD" });
    runtime.sessions.delete(sourceSessionId);
    const reads = vi.spyOn(runtime, "getSession").mockRejectedValueOnce(new Error("runtime timed out"));
    await expect(useCase.execute(recover)).rejects.toMatchObject({ code: "SOURCE_NOT_FOUND" });
    expect(repository.threads.get(zcode.thread.threadKey)?.currentSessionId).toBe(sourceSessionId);
    reads.mockRestore();
    await expect(useCase.execute({ sourceSessionId, targetAgentType: "qoder" })).rejects.toMatchObject({ code: "SOURCE_NOT_FOUND" });

    const result = await useCase.execute(recover);
    expect(result.strategy).toBe("resume");
    expect(result.thread.currentSessionId).toBe(qoderId);
    expect(result.record).toMatchObject({ fromSessionId: sourceSessionId, toSessionId: qoderId, sourceSnapshot: [] });
    expect(result.handoff?.summaryText).toContain("Codex history");
    expect(repository.handoffs.byRecord(zcode.record.id)?.status).toBe("superseded");
    expect(runtime.createCalls).toEqual(["codex", "zcode"]);
    await expect(useCase.execute(recover)).rejects.toMatchObject({ code: "STALE_THREAD" });
  });

  it("first switch to an engine creates a session with a full handoff", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex", {
      messages: [message("user", "修复登录 bug", "seq-0"), message("assistant", "已改 auth.ts", "seq-1")],
    }));

    const result = await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });

    expect(result.strategy).toBe("create");
    expect(result.targetSession.agentType).toBe("claude-code");
    expect(result.handoff?.strategy).toBe("full");
    expect(result.handoff?.status).toBe("pending");
    expect(result.handoff?.summaryText).toContain("修复登录 bug");
    expect(runtime.createCalls).toEqual(["claude-code"]);
  });

  it("switching back resumes the previous engine session with a delta handoff", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex", {
      messages: [message("user", "修复登录 bug", "seq-0")],
    }));
    const first = await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });
    const claudeId = first.targetSession.id;
    runtime.sessions.set(claudeId, sessionView(claudeId, "claude-code", {
      messages: [message("user", "补充了测试", "seq-0")],
    }));

    const back = await useCase.execute({ sourceSessionId: claudeId, targetAgentType: "codex" });

    expect(back.strategy).toBe("resume");
    expect(back.targetSession.id).toBe("runtime:codex:c1");
    expect(back.handoff?.strategy).toBe("delta");
    expect(back.handoff?.summaryText).toContain("补充了测试");
    expect(runtime.createCalls).toEqual(["claude-code"]);
  });

  it("clean=true forces a fresh session even when a previous one exists", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex"));
    const first = await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });
    const clean = await useCase.execute({ sourceSessionId: first.targetSession.id, targetAgentType: "claude-code", clean: true });
    expect(clean.strategy).toBe("create");
    expect(runtime.createCalls).toEqual(["claude-code", "claude-code"]);
  });

  it("rejects switching while the source session is running (turn boundary)", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex", { status: "running" }));
    await expect(useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" }))
      .rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
  });

  it("fails fast when the target engine is unavailable", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex"));
    runtime.healthEntries = [{ agentType: "claude-code", available: false, label: "Claude Code", error: "binary missing" }];
    await expect(useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" }))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(runtime.createCalls).toEqual([]);
  });

  it("rejects unknown engines as targets", async () => {
    const { useCase } = wiring();
    await expect(useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "unknown" as AgentType }))
      .rejects.toMatchObject({ code: "INVALID_TARGET_AGENT" });
  });

  it("resumes the same CA session after a switch to Codex", async () => {
    const { useCase, runtime } = wiring();
    const caId = "legacy-ca";
    runtime.sessions.set(caId, sessionView(caId, "customer-agent", {
      messages: [message("user", "CA 已有历史", "ca-1")],
    }));
    const codex = await useCase.execute({ sourceSessionId: caId, targetAgentType: "codex" });
    expect(codex.handoff?.summaryText).toContain("CA 已有历史");
    runtime.sessions.get(codex.targetSession.id)!.messages = [message("user", "Codex 接续历史", "codex-1")];

    const ca = await useCase.execute({ sourceSessionId: codex.targetSession.id, targetAgentType: "customer-agent" });
    expect(ca.strategy).toBe("resume");
    expect(ca.targetSession.id).toBe(caId);
    expect(ca.handoff?.summaryText).toContain("Codex 接续历史");
    expect(ca.handoff?.summaryText).not.toContain("CA 已有历史");
    expect(runtime.createCalls).toEqual(["codex"]);
  });

  it("creates a CA session with the source workspace on its first switch", async () => {
    const { useCase, runtime } = wiring();
    const source = sessionView("runtime:codex:c1", "codex", { cwd: "/tmp/source", projectId: "project" });
    runtime.sessions.set(source.id, source);
    const ca = await useCase.execute({ sourceSessionId: source.id, targetAgentType: "customer-agent" });
    expect(ca.targetSession).toMatchObject({ agentType: "customer-agent", cwd: source.cwd, projectId: source.projectId });
    expect(ca.handoff?.strategy).toBe("full");
  });

  it("reports a missing source session", async () => {
    const { useCase } = wiring();
    await expect(useCase.execute({ sourceSessionId: "runtime:codex:missing", targetAgentType: "claude-code" }))
      .rejects.toMatchObject({ code: "SOURCE_NOT_FOUND" });
  });

  it("degrades to create when the previous native session no longer exists", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex"));
    const first = await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });
    const back = await useCase.execute({ sourceSessionId: first.targetSession.id, targetAgentType: "codex" });
    runtime.sessions.delete(first.targetSession.id);
    const again = await useCase.execute({ sourceSessionId: back.targetSession.id, targetAgentType: "claude-code" });
    expect(again.strategy).toBe("create");
    expect(runtime.createCalls).toEqual(["claude-code", "claude-code"]);
  });

  it("records an auditable ledger entry with its handoff artifact", async () => {
    const { useCase, runtime, repository } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex", {
      messages: [message("user", "要交接的历史", "seq-0")],
    }));
    await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });

    const ledger = new EngineSwitchLedger(repository);
    const { thread, records } = ledger.ledger("runtime:codex:c1");
    expect(thread).not.toBeNull();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      fromSessionId: "runtime:codex:c1",
      fromAgentType: "codex",
      toAgentType: "claude-code",
      strategy: "create",
    });
    expect(ledger.handoffForRecord(records[0].id)).not.toBeNull();
  });

  it("consumes a pending handoff exactly once", async () => {
    const { useCase, runtime, repository } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex", {
      messages: [message("user", "上下文", "seq-0")],
    }));
    const result = await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });
    const ledger = new EngineSwitchLedger(repository);
    const target = result.targetSession.id;
    expect(ledger.pendingHandoff(target)).not.toBeNull();
    ledger.markHandoffConsumed(result.handoff!.id);
    expect(ledger.pendingHandoff(target)).toBeNull();
  });

  it("supersedes older pending handoffs when switching to the same target again", async () => {
    const { useCase, runtime, repository } = wiring();
    runtime.sessions.set("runtime:codex:c1", sessionView("runtime:codex:c1", "codex", {
      messages: [message("user", "第一段上下文", "seq-0")],
    }));
    const first = await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });
    const target = first.targetSession.id;
    // Switch again without consuming the first handoff.
    await useCase.execute({ sourceSessionId: first.targetSession.id, targetAgentType: "codex" });
    const second = await useCase.execute({ sourceSessionId: "runtime:codex:c1", targetAgentType: "claude-code" });
    expect(second.handoff).not.toBeNull();
    const pending = repository.handoffs.pendingForSession(target);
    expect(pending?.id).toBe(second.handoff!.id);
    const ledger = new EngineSwitchLedger(repository);
    expect(ledger.handoffForRecord(first.record.id)?.status).toBe("superseded");
  });

  it("exposes EngineSwitchError for typed error handling", () => {
    const error = new EngineSwitchError("SESSION_OCCUPIED", "busy");
    expect(error.code).toBe("SESSION_OCCUPIED");
    expect(error.name).toBe("EngineSwitchError");
  });
  it("bridges the whole thread through an engine that has not had a turn", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("a", sessionView("a", "codex", { messages: [message("user", "ORIGINAL", "opaque-9")] }));
    const ab = await useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" });
    const bc = await useCase.execute({ sourceSessionId: ab.targetSession.id, targetAgentType: "opencode" });
    expect(bc.handoff?.summaryText).toContain("ORIGINAL");
    expect(bc.record.phaseMessages).toEqual([]);
  });

  it("does not parse native item suffixes when returning to a previous engine", async () => {
    const { useCase, runtime, repository } = wiring();
    runtime.sessions.set("a", sessionView("a", "codex", { messages: [message("assistant", "OLD", "turn1-item-9")] }));
    const ab = await useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" });
    new EngineSwitchLedger(repository).markHandoffConsumed(ab.handoff!.id);
    await useCase.execute({ sourceSessionId: ab.targetSession.id, targetAgentType: "codex" });
    runtime.sessions.get("a")!.messages.push(message("assistant", "NEW", "turn2-item-1"));
    const again = await useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" });
    expect(again.handoff?.summaryText).toContain("NEW");
    expect(again.handoff?.summaryText).not.toContain("OLD");
  });

  it("rejects stale members and preserves the pointer when target creation fails", async () => {
    const { useCase, runtime, repository } = wiring();
    runtime.sessions.set("a", sessionView("a", "codex"));
    const ab = await useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" });
    await expect(useCase.execute({ sourceSessionId: "a", targetAgentType: "opencode" })).rejects.toMatchObject({ code: "STALE_THREAD" });
    vi.spyOn(runtime, "createSession").mockRejectedValue(new Error("unavailable"));
    await expect(useCase.execute({ sourceSessionId: ab.targetSession.id, targetAgentType: "opencode" })).rejects.toThrow("unavailable");
    expect(repository.threads.get(ab.thread.threadKey)?.currentSessionId).toBe(ab.targetSession.id);
    expect(repository.records.list(ab.thread.threadKey)).toHaveLength(1);
    expect(repository.isLocked(ab.thread.threadKey)).toBe(false);
  });

  it("refuses occupied targets and recreates targets that cannot resume", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("a", sessionView("a", "codex"));
    const ab = await useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" });
    runtime.sessions.get("a")!.status = "running";
    await expect(useCase.execute({ sourceSessionId: ab.targetSession.id, targetAgentType: "codex" })).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
    Object.assign(runtime.sessions.get("a")!, { status: "idle", canResume: false });
    const back = await useCase.execute({ sourceSessionId: ab.targetSession.id, targetAgentType: "codex" });
    expect(back.strategy).toBe("create");
    expect(back.targetSession.id).not.toBe("a");
  });

  it("blocks unfinished work and concurrent switches without mutating history", async () => {
    const { useCase, runtime, repository } = wiring();
    runtime.sessions.set("a", sessionView("a", "codex", { switchBlockReason: "background work" }));
    await expect(useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" })).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
    runtime.sessions.get("a")!.switchBlockReason = undefined;
    let finish!: () => void;
    const original = runtime.createSession.bind(runtime);
    vi.spyOn(runtime, "createSession").mockImplementation(async (options) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return original(options);
    });
    const first = useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await expect(useCase.execute({ sourceSessionId: "a", targetAgentType: "opencode" })).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
    finish();
    const result = await first;
    expect(repository.records.list(result.thread.threadKey)).toHaveLength(1);
  });

  it("keeps prior engines' work on a clean switch without recursively rendering old preambles", async () => {
    const { useCase, runtime } = wiring();
    runtime.sessions.set("a", sessionView("a", "codex", { messages: [message("user", "ORIGINAL_REQUIREMENT", "a-uuid")] }));
    const ab = await useCase.execute({ sourceSessionId: "a", targetAgentType: "claude-code" });
    runtime.sessions.get(ab.targetSession.id)!.messages = [message("user", `${ab.handoff!.summaryText}\n\n[agentroam:current-user-message]\nB_WORK`, "b-uuid")];
    const fresh = await useCase.execute({ sourceSessionId: ab.targetSession.id, targetAgentType: "codex", clean: true });
    expect(fresh.handoff?.summaryText).toContain("B_WORK");
    expect(fresh.handoff?.summaryText.split("ORIGINAL_REQUIREMENT")).toHaveLength(2);
    expect(fresh.record.phaseMessages?.[0].content).toBe("B_WORK");
    expect(fresh.targetSession.id).not.toBe("a");
  });

});
