import { sessionHistoryTool } from "../execution/session-history-mcp.js";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NATIVE_AGENT_TYPES, reduceRuntimeProgress, SQLiteDatabase, SQLiteEngineSwitchRepository, type AgentEvent } from "@agent/core";
import { CaRuntimeAdapter } from "../customer-agent/ca-runtime-adapter";
import { hostedCaBrokerId, type HostedCaHandler } from "../customer-agent/hosted-ca-protocol";
import { encodeUnifiedSessionId } from "../session/session-id";
import type { CodexDiskSessionCatalogEntry, CodexSessionCatalogRepository } from "../codex/session/codex-session-disk-catalog";
import {
  NativeRuntimeBrokerClient,
  NativeRuntimeBrokerHost,
  resolveNativeRuntimeSocketPath,
} from "./native-runtime-broker";
import type {
  AgentRuntimeAdapter,
  AgentType,
  AgentWorkspace,
  RuntimeHealth,
  RuntimeQuestionAnswer,
  RuntimeRunOptions,
  UnifiedSessionDetail,
  UnifiedSessionSummary,
  WorkspacePage,
  WorkspaceSessionQuery,
} from "../types";
import { RuntimeSessionError } from "../types";
import { UnifiedSessionService } from "../session/unified-session-service";
import { harnessQuestionId } from "../deepseek-harness/deepseek-harness-interaction-codec";
import { openCodeQuestionId, type OpenCodeQuestionRequest } from "../opencode/opencode-questions";
import { codexAsyncQuestionId } from "../codex/execution/codex-questions";
import { CodexRuntimeAdapter } from "../codex/codex-runtime-adapter";
import { createCodexWorkspaceSessionPolicy } from "../codex/session/codex-workspace-sessions";
import { CopilotRuntimeAdapter } from "../copilot/copilot-runtime-adapter";
import { DeepSeekHarnessRuntimeAdapter } from "../deepseek-harness/deepseek-harness-runtime-adapter";
import { OpenCodeRuntimeAdapter } from "../opencode/opencode-runtime-adapter";
import { mergeProjectionMessages } from "./session-projection";
import { ZCodeRuntimeAdapter } from "../zcode/zcode-runtime-adapter";
import { TodoServiceClient } from "@agent/core";

const sessionId = encodeUnifiedSessionId("codex", "thread-1");

function summary(
  occupancy: UnifiedSessionSummary["occupancy"] = "available",
  status: UnifiedSessionSummary["status"] = "idle",
): UnifiedSessionSummary {
  return {
    id: sessionId,
    agentType: "codex",
    nativeSessionId: "thread-1",
    title: "Native test",
    cwd: "/tmp/native-test",
    created: "2026-09-02T00:00:00.000Z",
    updated: "2026-09-02T00:00:00.000Z",
    status,
    occupancy,
    sourceLabel: "Test native runtime",
    canResume: occupancy !== "owned-externally",
    canDelete: false,
  };
}

class FakeNativeRuntime {
  runAdmissionMode = (agent: AgentType) => agent === "codex" ? "adapter-writer-lock" : agent === "zcode" ? "external-guidance" : undefined;
  questionRoute = (questionId: string) => {
    for (const adapter of [CodexRuntimeAdapter, DeepSeekHarnessRuntimeAdapter, OpenCodeRuntimeAdapter, ZCodeRuntimeAdapter, CopilotRuntimeAdapter]) {
      const route = adapter.prototype.questionRoute(questionId);
      if (route) return route;
    }
  };
  private resolveRun: (() => void) | null = null;
  private adapterRunActive = false;
  readonly runOptions: RuntimeRunOptions[] = [];
  readonly runInputs: Array<{
    input: string;
    images?: string[];
    agentIds?: string[];
    agentName?: string;
  }> = [];
  readonly answers: Array<{ questionId: string; answer: RuntimeQuestionAnswer }> = [];
  occupancy: UnifiedSessionSummary["occupancy"] = "available";
  status: UnifiedSessionSummary["status"] = "idle";
  runFailure: AgentEvent | null = null;
  throwSessionOccupiedOn = new Set<string>();
  immediateTerminal = false;
  forkCalls = 0;
  answerResult = true;
  answerError: Error | null = null;
  completeOnAnswer = true;
  completeOnAbort = true;
  eventsBeforeApproval: AgentEvent[] = [];
  messages: UnifiedSessionDetail["messages"] = [];
  terminalEvent: Extract<AgentEvent, { type: "error" | "done" | "turn_aborted" }> = { type: "done", finalText: "completed" };
  cleanupAfterTerminal: Promise<void> | null = null;
  rejectOverlappingRuns = false;
  listResult: UnifiedSessionSummary[] | null = null;
  createResult: UnifiedSessionSummary | null = null;
  readonly restoredDrafts: UnifiedSessionSummary[] = [];
  readonly archivedSessionIds: string[] = [];
  readonly invalidatedSessionIds: string[] = [];
  readonly releasedSessionIds: string[] = [];
  readonly renamedSessions: Array<{ id: string; title: string }> = [];
  archiveError: Error | null = null;
  renameError: Error | null = null;
  readonly workspaceSessionQueries: WorkspaceSessionQuery[] = [];
  workspaceSessions: UnifiedSessionSummary[] = [];
  steerResult = true;
  readonly steeredInputs: Array<{ id: string; input: string }> = [];
  readonly getUnpaginatedCachePreferences: boolean[] = [];
  readonly toolResultRequests: Array<{ id: string; turnId: string; itemId: string; revision: string }> = [];
  getBarrier: Promise<void> | null = null;
  getCalls = 0;
  getFailuresRemaining = 0;

  health = async (): Promise<RuntimeHealth[]> => [{ agentType: "codex", available: true, label: "Codex" }];
  list = async (): Promise<UnifiedSessionSummary[]> => this.listResult ?? [summary(this.occupancy, this.status)];
  refresh = this.list;
  listWorkspaceSessions = async (
    _agentType: AgentType,
    _workspaceId: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> => {
    this.workspaceSessionQueries.push(query);
    const offset = Number(query.cursor ?? 0);
    const limit = query.limit ?? 50;
    const data = this.workspaceSessions.slice(offset, offset + limit);
    const nextOffset = offset + data.length;
    return {
      data,
      nextCursor: nextOffset < this.workspaceSessions.length ? String(nextOffset) : null,
      watermark: this.workspaceSessions[0]?.updated ?? null,
    };
  };
  create = async (): Promise<UnifiedSessionSummary> => this.createResult ?? summary();
  fork = async (): Promise<UnifiedSessionSummary> => {
    this.forkCalls += 1;
    return summary();
  };
  restoreDrafts = (drafts: UnifiedSessionSummary[]): void => {
    this.restoredDrafts.push(...drafts);
  };
  invalidate = (id: string): void => {
    this.invalidatedSessionIds.push(id);
  };
  archive = async (id: string): Promise<void> => {
    this.archivedSessionIds.push(id);
    if (this.archiveError) throw this.archiveError;
  };
  getSessionWatchPath = async (): Promise<string | null> => null;
  steer = async (id: string, input: string): Promise<boolean> => {
    this.steeredInputs.push({ id, input });
    return this.steerResult;
  };
  abort = async (): Promise<void> => {
    if (this.completeOnAbort) this.resolveRun?.();
  };
  release = async (id: string): Promise<void> => { this.releasedSessionIds.push(id); };
  rename = async (id: string, title: string): Promise<void> => {
    this.renamedSessions.push({ id, title });
    if (this.renameError) throw this.renameError;
  };
  dispose = async (): Promise<void> => { this.resolveRun?.(); };
  get = async (): Promise<UnifiedSessionDetail> => {
    this.getCalls += 1;
    if (this.getBarrier) await this.getBarrier;
    if (this.getFailuresRemaining > 0) {
      this.getFailuresRemaining -= 1;
      throw new Error("Native session detail is unavailable");
    }
    return {
      ...summary(this.occupancy, this.status),
      messages: this.messages,
      events: [],
    };
  };
  getRunSummary = (_id: string): Promise<UnifiedSessionSummary> => this.get();
  getUnpaginated = async (_id: string, preferCache = false): Promise<UnifiedSessionDetail> => {
    this.getUnpaginatedCachePreferences.push(preferCache);
    return this.get();
  };
  getSessionToolResult = async (
    id: string,
    ref: { turnId: string; itemId: string; revision: string },
  ) => {
    this.toolResultRequests.push({ id, ...ref });
    return { ...ref, byteSize: 6, content: "output" };
  };

  async *run(
    _id: string,
    input: string,
    images?: string[],
    agentIds?: string[],
    agentName?: string,
    options?: RuntimeRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (this.rejectOverlappingRuns && this.adapterRunActive) {
      throw new RuntimeSessionError("Native adapter cleanup is still pending", "SESSION_ALREADY_RUNNING");
    }
    if (this.throwSessionOccupiedOn.has(_id)) {
      throw new RuntimeSessionError("Codex session is open in another client", "SESSION_OCCUPIED");
    }
    this.adapterRunActive = true;
    try {
      this.runOptions.push(options ?? {});
      this.runInputs.push({ input, images, agentIds, agentName });
      if (this.immediateTerminal) {
        yield this.terminalEvent;
        return;
      }
      if (this.runFailure) {
        yield this.runFailure;
        return;
      }
      for (const event of this.eventsBeforeApproval) yield event;
      const questionId = `native:${options?.brokerRunId}:approval-1`;
      yield {
        type: "ask_user",
        questionId,
        question: "Approve this native operation?",
        options: [{ label: "允许一次", description: "once" }],
      };
      await new Promise<void>((resolve) => { this.resolveRun = resolve; });
      yield this.terminalEvent;
    } finally {
      if (this.cleanupAfterTerminal) await this.cleanupAfterTerminal;
      this.adapterRunActive = false;
    }
  }

  answerQuestion = async (questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> => {
    this.answers.push({ questionId, answer });
    if (this.answerError) throw this.answerError;
    if (this.completeOnAnswer) this.resolveRun?.();
    return this.answerResult;
  };
}

async function waitFor(assertion: () => unknown): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError;
}

const cleanup: string[] = [];

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "agentroam-native-broker-"));
  cleanup.push(path);
  return path;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("resolveNativeRuntimeSocketPath", () => {
  it("uses a Unix socket inside the runtime directory on POSIX", () => {
    expect(resolveNativeRuntimeSocketPath("/tmp/agentroam", "linux"))
      .toBe(join("/tmp/agentroam", "native-runtime.sock"));
  });

  it("uses a stable directory-scoped named pipe on Windows", () => {
    const first = resolveNativeRuntimeSocketPath("C:\\Users\\Alice\\.agentroam\\native-runtime", "win32");
    const sameDirectory = resolveNativeRuntimeSocketPath("c:\\users\\alice\\.agentroam\\native-runtime", "win32");
    const otherDirectory = resolveNativeRuntimeSocketPath("C:\\Users\\Bob\\.agentroam\\native-runtime", "win32");

    expect(first).toMatch(/^\\\\\.\\pipe\\agentroam-native-runtime-[a-f0-9]{24}$/);
    expect(sameDirectory).toBe(first);
    expect(otherDirectory).not.toBe(first);
  });
});

describe("NativeRuntimeBrokerHost", () => {
  const replayRun = {
    sessionId: "session", runId: "run", nativeSessionId: "native", input: "继续",
    permissionMode: "auto-approval", controller: "web", status: "active", nextSequence: 5,
    createdAt: 1, terminalAt: null, goalId: null,
  } as const;

  it.each(NATIVE_AGENT_TYPES.flatMap(agent => ["reasoning", "tool"].map(anchor => [agent, anchor] as const)))(
    "anchors an identical %s steer using the earlier %s in this run", (agentType, anchor) => {
      const prompt = { role: "user" as const, content: replayRun.input };
      const call = { id: "check", name: "shell", arguments: {} };
      const section = { itemId: "step-1", sectionIndex: 0, text: "checking" };
      const history = [
        prompt, { role: "assistant" as const, content: "previous run" },
        prompt, { role: "assistant" as const, content: "early",
          ...(anchor === "tool" ? { toolCalls: [call] } : { presentation: { reasoning: [section] } }) },
        prompt, { role: "assistant" as const, content: "later" },
      ];
      const stream: AgentEvent[] = [
        ...(anchor === "reasoning" ? [{ type: "reasoning_summary_delta" as const, itemId: section.itemId, sectionIndex: 0, delta: section.text }] : []),
        { type: "text_chunk", text: "early" },
        ...(anchor === "tool" ? [{ type: "tool_call" as const, toolCall: call }] : []),
        { type: "reasoning_summary_delta", itemId: "step-2", sectionIndex: 0, delta: "more" },
        { type: "text_chunk", text: "later" },
        { type: "text_chunk", text: " still streaming" },
      ];
      const events = stream.map((event, i) => ({ runId: replayRun.runId, sequence: i + 1, event }));
      const merged = mergeProjectionMessages(history, { ...replayRun, agentType }, events);
      expect(merged.filter(row => row.content).map(row => row.content)).toEqual([
        "继续", "previous run", "继续", "early", "继续", "later", " still streaming",
      ]);
    },
  );

  it.each(NATIVE_AGENT_TYPES.flatMap(agent => ["check", "new"].map(id => [agent, id] as const)))(
    "keeps a separate %s turn when the prompt and response repeat (tool ID %s)", (agentType, id) => {
      const prompt = { role: "user" as const, content: replayRun.input };
      const call = { id: "check", name: "shell", arguments: {} };
      const history = [prompt, { role: "assistant" as const, content: "checking", toolCalls: [call] }, prompt];
      // A reused tool ID alone cannot tie the two prompts to one run.
      const merged = mergeProjectionMessages(history, { ...replayRun, agentType, nextSequence: 2 }, [
        { runId: "run", sequence: 1, event: { type: "text_chunk", text: "checking" } },
        { runId: "run", sequence: 2, event: { type: "tool_call", toolCall: { ...call, id } } },
      ]);
      expect(merged.map(row => row.content)).toEqual(["继续", "checking", "继续", "checking"]);
      expect(merged.at(-1)?.toolCalls?.[0].id).toBe(id);
    },
  );

  it.each(NATIVE_AGENT_TYPES)("does not replay a %s run across a native steering boundary", agentType => {
    const run = { ...replayRun, agentType, input: "start", nextSequence: 2 };
    const after = [{ role: "user", content: "hint" }, {
      role: "assistant", content: "saved", presentation: { forkPoint: { messageId: "reply" } },
    }] as const;
    const full = [{ role: "user" as const, content: "start" }, ...after];
    const text = { runId: run.runId, sequence: 1, event: { type: "text_chunk" as const, text: "saved" } };
    expect(mergeProjectionMessages(full, run, [text])).toEqual(full);
    const done = { runId: run.runId, sequence: 2, event: {
      type: "done" as const, finalText: "saved", forkPoint: { messageId: "reply" },
    } };
    const terminal = { ...run, status: "terminal" as const, terminalAt: 2 };
    expect(mergeProjectionMessages([...after], terminal, [text, done])).toEqual(after);
    expect(mergeProjectionMessages(full, terminal, [text, done])).toEqual(full);
  });

  it("returns confirmed OpenCode changes on repeated core pages without loading tool bodies", async () => {
    const path = await directory();
    const id = encodeUnifiedSessionId("opencode", "thread-1");
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...summary(), id, agentType: "opencode", messages: runtime.messages, events: [] });
    const call = { id: "edit-1", name: "edit", arguments: { filePath: "lib.ts", oldString: "old", newString: "new" } };
    runtime.eventsBeforeApproval = [
      { type: "tool_call", toolCall: call },
      { type: "tool_result", result: { toolCallId: call.id, content: "ok" } },
    ];
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const client = new NativeRuntimeBrokerClient({ directory: path });
    await host.start();
    try {
      await host.startRun(id, "edit");
      await waitFor(() => expect(host.snapshot(id).events.at(-1)?.event.type).toBe("ask_user"));
      runtime.messages = [
        { role: "user", content: "edit" },
        { role: "assistant", content: "", toolCalls: [call] },
        { role: "tool", content: "ok", toolCallId: call.id },
      ];
      for (let i = 0; i < 2; i++) {
        const page = await client.get(id, { view: "core", limit: 20 });
        const files = page.messages.flatMap(message => message.toolCalls?.flatMap(tool => tool.fileChanges ?? []) ?? []);
        expect(files).toEqual([{ path: "lib.ts", kind: "update", lineStats: { added: 1, removed: 1 } }]);
      }
      expect(runtime.toolResultRequests).toEqual([]);
    } finally {
      await runtime.answerQuestion("cleanup", { answer: "continue" });
      await host.stop();
    }
  });

  it.each([
    ["Codex", sessionId],
    ["hosted CA", hostedCaBrokerId("8".repeat(32), "active-ca-session")],
  ])("keeps a follow-up queued during an active %s turn when the gateway registers", async (_, id) => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const client = new NativeRuntimeBrokerClient({ directory: path });
    await host.start();
    try {
      await host.startRun(id, "current");
      await waitFor(() => expect(host.snapshot(id).events).toHaveLength(1));
      const { state } = await host.enqueueMessage(id, { sourceMessageId: "follow-up", content: "next" });
      expect(state.queued).toHaveLength(1);
      await client.connectHostedCa("8".repeat(32), async () => undefined);
      expect(await host.getGoals(id, "web", false)).toEqual(state);
      expect(runtime.runInputs.map(item => item.input)).toEqual(["current"]);

      const question = host.snapshot(id).events[0].event;
      if (question.type !== "ask_user") throw new Error("Expected an active question");
      runtime.immediateTerminal = true;
      await host.answerQuestion(question.questionId, { answer: "continue" });
      await waitFor(() => expect(runtime.runInputs.map(item => item.input)).toEqual(["current", "next"]));
      expect(host.messageSnapshot(id, "follow-up").item).toMatchObject({ id: state.queued[0].id, status: "completed" });
    } finally {
      await runtime.answerQuestion("cleanup", { answer: "continue" });
      await host.stop();
    }
  });

  it.skipIf(process.platform === "win32")("keeps hosted CA reachable when an old socket drains after replacement", async () => {
    const path = await directory();
    const scope = "8".repeat(32);
    const id = hostedCaBrokerId(scope, "existing-ca-session");
    const client = new NativeRuntimeBrokerClient({ directory: path });
    const previous = new NativeRuntimeBrokerHost(path, new FakeNativeRuntime() as unknown as UnifiedSessionService);
    await previous.start();
    const held = createConnection(previous.socketPath);
    let stopping: Promise<void> | undefined;
    let replacement: NativeRuntimeBrokerHost | undefined;
    try {
      // Keep an accepted request socket open while the listener releases its path.
      held.write(JSON.stringify({ id: "probe", method: "ping", params: {} }) + "\n");
      await once(held, "data");
      stopping = previous.stop();
      await waitFor(() => expect(existsSync(previous.socketPath)).toBe(false));
      replacement = new NativeRuntimeBrokerHost(path, ({ hostedCa }) =>
        new UnifiedSessionService([new CaRuntimeAdapter(undefined, hostedCa)], async () => []));
      await replacement.start();
      await client.connectHostedCa(scope, async (request, emit) => {
        if (request.method === "session") return { ...summary(), agentType: "customer-agent", messages: [], events: [] };
        if (request.method === "run") emit({ type: "done", finalText: request.input });
      });
      held.destroy();
      await stopping;
      await expect(client.getSummary(id)).resolves.toMatchObject({ agentType: "customer-agent" });
      await client.startRun(id, "continue after replacement");
      await vi.waitFor(async () => {
        expect((await client.snapshot(id)).events.at(-1)?.event).toMatchObject({
          type: "done", finalText: "continue after replacement",
        });
      });
    } finally {
      held.destroy();
      await (stopping ?? previous.stop());
      await replacement?.stop();
    }
  });

  it.each(["Broker", "gateway"])("resumes a queued hosted CA turn after %s restart", async (restarted) => {
    const path = await directory();
    const scope = "8".repeat(32);
    const id = hostedCaBrokerId(scope, "existing-ca-session");
    const client = new NativeRuntimeBrokerClient({ directory: path });
    const newHost = () => new NativeRuntimeBrokerHost(path, ({ hostedCa }) =>
      new UnifiedSessionService([new CaRuntimeAdapter(undefined, hostedCa)], async () => []));
    const inputs: string[] = [];
    const handle: HostedCaHandler = async (request, emit, signal) => {
      if (request.method === "session") return { ...summary(), agentType: "customer-agent", messages: [], events: [] };
      if (request.method !== "run") return;
      expect(request.sessionId).toBe("existing-ca-session");
      inputs.push(request.input);
      if (request.input === "interrupted") {
        emit({ type: "text_chunk", text: "first turn running" });
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      } else {
        emit({ type: "done", finalText: "recovered queued turn" });
      }
    };
    let host = newHost();
    await host.start();
    try {
      const connection = await client.connectHostedCa(scope, handle);
      await client.startRun(id, "interrupted");
      await vi.waitFor(async () => expect((await client.snapshot(id)).events).toHaveLength(1));
      const queued = await client.enqueueMessage(id, { sourceMessageId: "queued-after-restart", content: "queued" });
      expect(queued.state.queued.map(item => item.objective)).toEqual(["queued"]);

      if (restarted === "Broker") {
        await host.stop();
        host = newHost();
        await host.start();
        await client.connectHostedCa("9".repeat(32), handle);
        expect(await host.getGoals(id, "web", false)).toEqual(queued.state);
      } else {
        connection.close();
        await vi.waitFor(async () => expect((await client.snapshot(id)).controller).toBeNull());
      }
      expect(inputs).toEqual(["interrupted"]);
      await client.connectHostedCa(scope, handle);
      await vi.waitFor(async () => {
        const receipt = await client.messageSnapshot(id, "queued-after-restart");
        expect(receipt.item?.status).toBe("completed");
        expect(receipt.events.at(-1)?.event).toMatchObject({ type: "done", finalText: "recovered queued turn" });
      });
      expect(inputs).toEqual(["interrupted", "queued"]);
    } finally { await host.stop(); }
  });

  it("continues the same Codex session with the installed service's Todo credentials after development stops", async () => {
    const path = await directory();
    const registry = join(path, "services");
    await mkdir(registry);
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.start();
      const client = new NativeRuntimeBrokerClient({ directory: path });
      const previous = { serviceId: "development", ownerId: "old-owner", descriptorPath: join(path, "old.json"), discoveryDirectory: registry };
      const installed = { serviceId: "installed", ownerId: "new-owner", descriptorPath: join(path, "installed.json"), discoveryDirectory: registry };
      const devRegistration = join(registry, "development.json");
      await writeFile(devRegistration, JSON.stringify({ serviceId: previous.serviceId }));
      await writeFile(join(registry, "installed.json"), JSON.stringify({ serviceId: installed.serviceId }));
      await client.bindTodoContext(sessionId, previous);
      await expect(client.bindTodoContext(sessionId, installed)).rejects.toThrow("another Todo scope");
      await rm(devRegistration);
      await client.bindTodoContext(sessionId, installed);
      await client.startRun(sessionId, "continue");
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true));
      expect(runtime.runInputs).toEqual([expect.objectContaining({ input: "continue" })]);
      expect(runtime.runOptions[0].todoMcp?.env.AGENTROAM_TODO_DESCRIPTOR).toBe(installed.descriptorPath);
    } finally { await host.stop(); }
  });

  it("starts an ordinary Codex turn with optional Todo configuration when its service is unavailable", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.start();
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.bindTodoContext(sessionId, { serviceId: "unavailable-service", ownerId: "owner", descriptorPath: join(path, "missing-credential.json") });
      await host.startRun(sessionId, "ordinary task");
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true));
      expect(runtime.runInputs).toHaveLength(1);
      expect(runtime.runOptions[0].todoMcp).toMatchObject({
        readiness: "background",
        env: { AGENTROAM_TODO_DESCRIPTOR: join(path, "missing-credential.json") },
      });
    } finally { await host.stop(); }
  });

  it("starts an ordinary OpenCode turn without a cached Todo configuration when its service is unavailable", async () => {
    const path = await directory();
    const opencodeId = encodeUnifiedSessionId("opencode", "ordinary-session");
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.start();
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.bindTodoContext(opencodeId, { serviceId: "unavailable-service", ownerId: "owner", descriptorPath: join(path, "missing-credential.json") });
      await host.startRun(opencodeId, "ordinary task");
      await waitFor(() => expect(host.snapshot(opencodeId).events.some(({ event }) => event.type === "done")).toBe(true));
      expect(host.snapshot(opencodeId).events.map(({ event }) => event)).toContainEqual(
        expect.objectContaining({ type: "runtime_progress", progressId: "todo-mcp:unavailable" }),
      );
      expect(runtime.runOptions[0].todoMcp).toBeNull();
    } finally { await host.stop(); }
  });

  it.each(["codex", "opencode"] as const)("does not start scheduled %s work when its scoped Todo tools cannot be injected", async agentType => {
    const path = await directory();
    const scheduledId = encodeUnifiedSessionId(agentType, "scheduled-session");
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.start();
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.bindTodoContext(scheduledId, {
        serviceId: "unavailable-service", ownerId: "owner", executionId: "occurrence",
        descriptorPath: join(path, "missing-credential.json"),
      });
      await host.enqueueMessage(scheduledId, { sourceMessageId: "occurrence", content: "scheduled work" });
      await waitFor(() => expect(host.snapshot(scheduledId).events.some(({ event }) => event.type === "error")).toBe(true));
      expect(runtime.runInputs).toHaveLength(0);
    } finally { await host.stop(); }
  });

  it.each([
    { name: "resolves the native provider for an existing model ID", providers: ["magpie"], expectedProvider: "magpie" },
    { name: "rejects a model removed from the catalog", providers: [], error: "is no longer available" },
    { name: "rejects a model ID shared by multiple providers", providers: ["magpie", "other"], error: "matches multiple providers" },
  ])("scheduled ZCode work $name", async ({ providers, expectedProvider, error }) => {
    const path = await directory();
    const modelId = "zhipu/glm-5.3-flash";
    const zcodeId = encodeUnifiedSessionId("zcode", "scheduled-session");
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const listModels = vi.fn(async (_agentType: AgentType) => [
      { id: "glm-5.3-flash", providerID: "zhipu" },
      ...providers.map(providerID => ({ id: modelId, providerID })),
    ]);
    Object.assign(runtime, { listModels });
    const identity = vi.spyOn(TodoServiceClient.prototype, "call").mockResolvedValue({ serviceId: "test-service" });
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.start();
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.bindTodoContext(zcodeId, {
        serviceId: "test-service", ownerId: "owner", executionId: "occurrence",
        descriptorPath: join(path, "credential.json"), model: modelId,
      });
      await host.enqueueMessage(zcodeId, { sourceMessageId: "occurrence", content: "scheduled work" });
      if (error) {
        await waitFor(() => expect(host.snapshot(zcodeId).events.map(({ event }) => event)).toContainEqual(
          expect.objectContaining({ type: "error", message: expect.stringContaining(error) }),
        ));
        expect(runtime.runInputs).toHaveLength(0);
      } else {
        await waitFor(() => expect(host.snapshot(zcodeId).events.some(({ event }) => event.type === "done")).toBe(true));
        expect(runtime.runOptions[0]?.model).toEqual({ id: modelId, providerID: expectedProvider });
      }
      expect(listModels.mock.calls).toEqual([["zcode"]]);
    } finally {
      identity.mockRestore();
      await host.stop();
    }
  });

  it("continues an existing scheduled ZCode session after a broker restart without rebinding the occurrence", async () => {
    const path = await directory();
    const id = encodeUnifiedSessionId("zcode", "scheduled-follow-up");
    const executionId = "occurrence";
    const descriptorPath = join(path, "execution.json");
    let boundRunId: string | undefined;
    const relay = vi.spyOn(TodoServiceClient.prototype, "call").mockImplementation(async (operation, args) => {
      if (operation === "bind_execution") {
        const { runId } = args as { runId: string };
        if (boundRunId && boundRunId !== runId) throw new Error("执行已绑定其他运行");
        boundRunId = runId;
      }
      // Keep the outbox rows to check exactly which runs were eligible for delivery.
      if (operation === "runtime_event") throw new Error("relay offline");
      return { serviceId: "test-service" };
    });
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    let host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.start();
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.bindTodoContext(id, {
        serviceId: "test-service", ownerId: "owner", executionId, descriptorPath,
        relayPath: join(path, "relay.json"),
      });
      await host.enqueueMessage(id, { sourceMessageId: executionId, content: "scheduled work" });
      const scheduled = () => host.messageSnapshot(id, executionId);
      await waitFor(() => expect(scheduled().events.some(({ event }) => event.type === "done")).toBe(true));
      const scheduledRun = scheduled().runId;
      expect(runtime.runOptions[0]?.scheduledFullAccess).toBe(true);
      expect(runtime.runOptions[0]?.todoMcp?.env.AGENTROAM_TODO_DESCRIPTOR).toBe(descriptorPath);
      await host.stop();

      const resumedRuntime = new FakeNativeRuntime();
      resumedRuntime.immediateTerminal = true;
      host = new NativeRuntimeBrokerHost(path, resumedRuntime as unknown as UnifiedSessionService);
      await host.start();
      await host.startRun(id, "ordinary follow-up");
      await waitFor(() => expect(host.snapshot(id).events.some(({ event }) => event.type === "done")).toBe(true));
      await host.enqueueMessage(id, { sourceMessageId: "user-message", content: "queued follow-up" });
      await waitFor(() => expect(host.messageSnapshot(id, "user-message").events.some(({ event }) => event.type === "done")).toBe(true));
      await host.enqueueMessage(id, { sourceMessageId: executionId, content: "scheduler retry" });

      expect(resumedRuntime.runInputs.map(({ input }) => input)).toEqual(["ordinary follow-up", "queued follow-up"]);
      expect(resumedRuntime.runOptions.every(option => !option.scheduledFullAccess)).toBe(true);
      expect(resumedRuntime.runOptions.map(({ todoMcp, model }) => ({ todoMcp, model })))
        .toEqual([{ todoMcp: null, model: undefined }, { todoMcp: null, model: undefined }]);
      expect(relay.mock.calls.filter(([operation]) => operation === "bind_execution"))
        .toEqual([["bind_execution", { runId: scheduledRun }]]);
      const db = new SQLiteDatabase(path);
      try {
        expect(db.db.prepare(`
          SELECT json_extract(payload, '$.runId') AS runId
          FROM native_runtime_notification_outbox WHERE session_id=?
        `).all(id)).toEqual([{ runId: scheduledRun }]);
      } finally { db.close(); }
    } finally {
      await host.stop();
      relay.mockRestore();
    }
  });

  it("publishes admitted runs and distinguishes cancellation from completion without global discovery", async () => {
    const runtime = new FakeNativeRuntime();
    const live = vi.fn(async () => ({ sessions: [] as UnifiedSessionSummary[], agentTypes: [] as AgentType[] }));
    Object.assign(runtime, { liveSessions: live });
    const dataDir = await directory();
    const host = new NativeRuntimeBrokerHost(dataDir, runtime as unknown as UnifiedSessionService);
    let completedAt: string | undefined;
    try {
      await host.startRun(sessionId, "new task");
      const active = await host.liveSessions();
      expect(active.sessions.find(row => row.id === sessionId)?.status).toBe("running");
      expect(active.sessions[0]).not.toHaveProperty("messages");
      expect(active.sessions[0]).not.toHaveProperty("events");
      expect(active.sessions[0]).not.toHaveProperty("goalState");
      await host.abort(sessionId);
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
      expect((await host.liveSessions()).sessions.find(row => row.id === sessionId)).toMatchObject({ status: "idle" });
      expect((await host.list())[0].completedAt).toBeUndefined();
      runtime.immediateTerminal = true;
      await host.startRun(sessionId, "finish task");
      await waitFor(async () => expect((await host.liveSessions()).sessions.find(row => row.id === sessionId)?.status).toBe("completed"));
      const [catalogRow] = await host.list();
      expect(catalogRow.status).toBe("idle");
      expect(catalogRow.completedAt).toEqual(expect.any(String));
      completedAt = catalogRow.completedAt;
      runtime.workspaceSessions = [summary()];
      expect((await host.listWorkspaceSessions("codex", "workspace")).data[0]).toMatchObject({ status: "idle", completedAt });
      live.mockResolvedValue({ sessions: [summary("owned-by-customer-agent", "running")], agentTypes: ["codex"] });
      expect((await host.liveSessions()).sessions.find(row => row.id === sessionId)?.status).toBe("completed");
      live.mockResolvedValue({ sessions: [summary("available", "running")], agentTypes: ["codex"] });
      expect((await host.liveSessions()).sessions.find(row => row.id === sessionId)?.status).toBe("running");
      live.mockResolvedValue({ sessions: [summary()], agentTypes: ["codex"] });
      expect((await host.liveSessions()).sessions.find(row => row.id === sessionId)?.status).toBe("completed");
      live.mockResolvedValue({ sessions: [summary("owned-externally", "running")], agentTypes: ["codex"] });
      expect((await host.liveSessions()).sessions.find(row => row.id === sessionId)?.status).toBe("running");
    } finally { await host.stop(); }

    // Legacy completion rows have a terminal event but no structured result.
    const legacy = new SQLiteDatabase(dataDir);
    try {
      legacy.db.prepare("UPDATE native_runtime_turn_completion SET result = NULL WHERE session_id = ? AND completed_at = ?")
        .run(sessionId, Date.parse(completedAt!));
    } finally { legacy.close(); }
    const restarted = new NativeRuntimeBrokerHost(dataDir, runtime as unknown as UnifiedSessionService);
    try {
      expect((await restarted.list())[0]).toMatchObject({ status: "idle", completedAt });
    } finally { await restarted.stop(); }
  });

  it.each(["deepseek-harness", "codex"] as const)("shows newer %s activity after a rejected broker send", async agentType => {
    const id = encodeUnifiedSessionId(agentType, "shared-session");
    const native = { ...summary(), id, agentType, nativeSessionId: "shared-session" };
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...native, messages: [], events: [] });
    runtime.throwSessionOccupiedOn.add(id);
    const live = vi.fn(async () => ({ sessions: [native] as UnifiedSessionSummary[], agentTypes: [native.agentType] }));
    Object.assign(runtime, { liveSessions: live });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    const status = async () => (await host.liveSessions()).sessions.find(row => row.id === id)?.status;
    try {
      await host.startRun(id, "rejected send");
      await waitFor(async () => expect(await status()).toBe("failed"));
      const updated = new Date(Date.now() + 1_000).toISOString();
      live.mockResolvedValue({ sessions: [{ ...native, updated, status: "running",
        occupancy: agentType === "codex" ? "available" : "owned-externally" }], agentTypes: [native.agentType] });
      expect(await status()).toBe("running");
      live.mockResolvedValue({ sessions: [{ ...native, updated }], agentTypes: [native.agentType] });
      expect(await status()).toBe("idle");
      expect(host.snapshot(id).events).toEqual(expect.arrayContaining([expect.objectContaining({
        event: expect.objectContaining({ type: "error", code: "SESSION_OCCUPIED" }),
      })]));
    } finally { await host.stop(); }
  });

  it.each(["deepseek-harness", "codex", "zcode"] as const)(
    "links the accepted queue input to its source only for Harness (%s)", async agentType => {
      const id = encodeUnifiedSessionId(agentType, "queued-input");
      const native = { ...summary(), id, agentType, nativeSessionId: "queued-input" };
      const runtime = new FakeNativeRuntime();
      runtime.get = async () => ({ ...native, messages: [
        { role: "user", content: "Question", historyId: "older-input" },
        { role: "assistant", content: "Earlier answer" },
        { role: "user", content: "Question", historyId: "current-input" },
        { role: "user", content: "Question", historyId: "clarification", name: "__native_steered:harness:24:1741" },
      ], events: [] });
      const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
      try {
        await host.enqueueMessage(id, { sourceMessageId: "accepted-input", content: "Question" });
        await waitFor(() => expect(runtime.runInputs).toHaveLength(1));
        const detail = await host.get(id);
        expect(detail.messages.filter(message => message.role === "user").map(message => message.historyId)).toEqual([
          "older-input", agentType === "deepseek-harness" ? "accepted-input" : "current-input", "clarification",
        ]);
        const page = await host.get(id, { limit: 100 });
        expect(page.messages.some(message => message.historyId === "accepted-input")).toBe(agentType === "deepseek-harness");
        const index = await host.getQueryIndex(id);
        for (const entry of index.entries) {
          expect(page.messages.some(message => message.historyId === entry.messageId)).toBe(true);
        }
        const older = await host.get(id, { before: "history.v1.2", limit: 1 });
        expect(older.messages.some(message => message.historyId === "accepted-input")).toBe(false);
        expect(runtime.runInputs).toHaveLength(1);
        await host.abort(id);
        await waitFor(() => expect(host.snapshot(id).controller).toBeNull());
        expect((await host.get(id)).messages.find(message => message.historyId === "accepted-input") !== undefined)
          .toBe(agentType === "deepseek-harness");
        expect((await host.get(id, { limit: 100 })).messages.some(message => message.historyId === "accepted-input"))
          .toBe(agentType === "deepseek-harness");
      } finally { await host.stop(); }
    },
  );

  it("admits verified ZCode desktop guidance while retaining guards for other external sessions", async () => {
    const runtime = new FakeNativeRuntime(); runtime.immediateTerminal = true;
    const externalId = encodeUnifiedSessionId("zcode", "desktop-main");
    let supported = false;
    runtime.getRunSummary = async () => ({ ...summary("owned-externally", "running"), id: externalId,
      agentType: "zcode", nativeSessionId: "desktop-main", externalGuideSupported: supported });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await expect(host.startRun(externalId, "must remain readonly")).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
      expect(runtime.runInputs).toHaveLength(0);
      supported = true;
      const started = await host.startRun(externalId, "guide the desktop owner");
      expect(started.runId).toBeTruthy();
      await waitFor(() => expect(host.snapshot(externalId).controller).toBeNull());
      expect(runtime.runInputs).toHaveLength(1);
      expect(runtime.runOptions[0].brokerRunId).toBe(started.runId);
    } finally { await host.stop(); }
  });

  it.skipIf(process.platform === "win32")("leaves socket cleanup to the detached starter under its lock", async () => {
    const path = await directory();
    const socketPath = resolveNativeRuntimeSocketPath(path);
    await writeFile(socketPath, "not a socket");
    const client = new NativeRuntimeBrokerClient({
      directory: path,
      startHost: async () => { throw new Error("cannot bind"); },
    });
    await expect(client.health()).rejects.toThrow("cannot bind");
    expect(existsSync(socketPath)).toBe(true);
  });

  it("starts an external host once and reuses it without building an inline runtime", async () => {
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, new FakeNativeRuntime() as unknown as UnifiedSessionService);
    const startHost = vi.fn(async () => host.start());
    const runtimeFactory = vi.fn(() => { throw new Error("must not own native processes"); });
    const client = new NativeRuntimeBrokerClient({ directory: path, startHost, runtimeFactory });
    try {
      await Promise.all([client.health(), client.health()]);
      await new NativeRuntimeBrokerClient({ directory: path, startHost, runtimeFactory }).health();
      expect(startHost).toHaveBeenCalledTimes(1);
      expect(runtimeFactory).not.toHaveBeenCalled();
    } finally {
      await host.stop();
    }
  });

  it("limits concurrent health callers to one socket and recovers after a stalled broker", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    let entered!: () => void;
    const probing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const health = vi.spyOn(runtime, "health").mockImplementationOnce(async () => {
      entered();
      await gate;
      return [];
    });
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const client = new NativeRuntimeBrokerClient({ directory: path });
    await host.start();
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stalled = Promise.allSettled([client.health(), client.health()]);
      await probing;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(await stalled).toMatchObject([
        { status: "rejected", reason: { code: "RUNTIME_UNAVAILABLE" } },
        { status: "rejected", reason: { code: "RUNTIME_UNAVAILABLE" } },
      ]);
      expect(health).toHaveBeenCalledOnce();
      vi.useRealTimers();
      release();
      expect(await client.health()).toMatchObject([{ agentType: "codex", available: true }]);
      expect(health).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      release();
      await host.stop();
    }
  });

  it.each(["list", "refresh", "liveSessions"] as const)(
    "releases the %s caller even when the Broker never sends that reply",
    async method => {
      const path = await directory();
      const runtime = new FakeNativeRuntime();
      let entered!: () => void;
      const reading = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const read = vi.fn(async () => {
        const sessions = [summary()];
        return method === "liveSessions" ? { sessions, agentTypes: ["codex"] } : sessions;
      }).mockImplementationOnce(async () => {
        entered();
        await gate;
        return method === "liveSessions" ? { sessions: [], agentTypes: [] } : [];
      });
      Object.assign(runtime, { [method]: read });
      const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await host.start();
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const rejected = vi.fn();
        const stalled = client[method]().catch(rejected);
        await reading;
        await vi.advanceTimersByTimeAsync(4_000);
        expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: "RUNTIME_UNAVAILABLE" }));
        await stalled;
        await expect(client.health()).resolves.toMatchObject([{ agentType: "codex", available: true }]);
        const recovered = await client[method]();
        if (Array.isArray(recovered)) expect(recovered).toMatchObject([{ id: sessionId }]);
        else expect(recovered.agentTypes).toEqual(["codex"]);
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        release();
        await host.stop();
      }
    },
  );

  it("bounds a catalog read during shared Broker startup and lets the startup finish", async () => {
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, new FakeNativeRuntime() as unknown as UnifiedSessionService);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const startHost = vi.fn(async () => {
      entered();
      await gate;
      await host.start();
    });
    const client = new NativeRuntimeBrokerClient({ directory: path, startHost });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const rejected = vi.fn();
      const stalled = client.list().catch(rejected);
      await started;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: "RUNTIME_UNAVAILABLE" }));
      await stalled;

      release();
      await expect(client.refresh()).resolves.toMatchObject([{ id: sessionId }]);
      expect(startHost).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      release();
      await startHost.mock.results[0]?.value;
      await host.stop();
    }
  });

  it("reports independent host startup failure instead of silently using the Web process", async () => {
    const runtimeFactory = vi.fn(() => { throw new Error("must not own native processes"); });
    const client = new NativeRuntimeBrokerClient({
      directory: await directory(),
      startHost: async () => { throw new Error("host unavailable"); },
      runtimeFactory,
    });
    await expect(client.health()).rejects.toThrow("host unavailable");
    expect(runtimeFactory).not.toHaveBeenCalled();
  });

  it("does not redispatch the same source while terminal cleanup is still settling", async () => {
    const runtime = new FakeNativeRuntime(); runtime.immediateTerminal = true;
    let release!: () => void;
    runtime.cleanupAfterTerminal = new Promise<void>(resolve => { release = resolve; });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.enqueueMessage(sessionId, { sourceMessageId: "messaging:cleanup", content: "task" });
      await waitFor(() => expect(host.snapshot(sessionId).events.some(item => item.event.type === "done")).toBe(true));
      await host.enqueueMessage(sessionId, { sourceMessageId: "messaging:cleanup", content: "retry same task" });
      expect(runtime.runInputs).toHaveLength(1);
    } finally { release(); await host.stop(); }
  });
  it("retains a message receipt and final result across later turns and event retention cleanup", async () => {
    let now = Date.now();
    const path = await directory();
    const runtime = new FakeNativeRuntime(); runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService, () => now);
    await host.start();
    const client = new NativeRuntimeBrokerClient({ directory: path });
    try {
      await host.enqueueMessage(sessionId, { sourceMessageId: "messaging:first", content: "first task" });
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
      const first = await client.messageSnapshot(sessionId, "messaging:first");
      expect(first.item?.status).toBe("completed");
      expect(first.events.some(entry => entry.event.type === "done")).toBe(true);
      const count = runtime.runInputs.length;
      await host.enqueueMessage(sessionId, { sourceMessageId: "messaging:first", content: "same source" });
      expect(runtime.runInputs).toHaveLength(count);
      await host.enqueueMessage(sessionId, { sourceMessageId: "messaging:second", content: "next task" });
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
      expect((await client.messageSnapshot(sessionId, "messaging:first")).runId).toBe(first.runId);
      now += 11 * 60_000;
    } finally { await host.stop(); }
    const replacement = new NativeRuntimeBrokerHost(path, new FakeNativeRuntime() as unknown as UnifiedSessionService, () => now);
    await replacement.start();
    try {
      const old = await client.messageSnapshot(sessionId, "messaging:first");
      expect(old.runId).toBeTruthy();
      expect(old.events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "done", finalText: "completed" }) }));
      const again = await replacement.enqueueMessage(sessionId, { sourceMessageId: "messaging:first", content: "retry" });
      expect(again.started).toBeUndefined();
    } finally { await replacement.stop(); }
  });
  it("retains explicit user-stop intent across restart and clears it on a new admitted run", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.startRun(sessionId, "task");
    await waitFor(() => expect(host.snapshot(sessionId).events.length).toBeGreaterThan(0));
    await host.abort(sessionId);
    expect(host.snapshot(sessionId).manuallyStopped).toBe(true);
    await host.stop();
    const replacement = new NativeRuntimeBrokerHost(path, new FakeNativeRuntime() as unknown as UnifiedSessionService);
    try {
      expect(replacement.snapshot(sessionId).manuallyStopped).toBe(true);
      await replacement.startRun(sessionId, "用户明确继续");
      expect(replacement.snapshot(sessionId).manuallyStopped).toBe(false);
    } finally { await replacement.stop(); }
  });

  it("rejects an old turn's stop through the broker client without interrupting the current turn", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    const abort = vi.spyOn(runtime, "abort");
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    const client = new NativeRuntimeBrokerClient({ directory: path });
    try {
      const current = await host.startRun(sessionId, "current task");
      await waitFor(() => expect(host.snapshot(sessionId).events.length).toBeGreaterThan(0));
      await expect(client.abort(sessionId, { expectedRunId: "old-run", source: "web", trigger: "keyboard" }))
        .rejects.toMatchObject({ code: "STALE_SESSION_ANCHOR" });
      expect(abort).not.toHaveBeenCalled();
      expect(host.snapshot(sessionId).manuallyStopped).toBe(false);
      expect(host.snapshot(sessionId).controller).toBe("web");
      await client.abort(sessionId, { expectedRunId: current.runId, source: "web", trigger: "button" });
      expect(abort).toHaveBeenCalledOnce();
      expect(host.snapshot(sessionId).manuallyStopped).toBe(true);
    } finally { await host.stop(); }
  });
  it("admits a run from fresh summary metadata without downloading its transcript", async () => {
    const runtime = new FakeNativeRuntime();
    const getRunSummary = vi.fn(async () => summary());
    runtime.getRunSummary = getRunSummary;
    runtime.get = async () => { throw new Error("terminated while reading large history"); };
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const admitted = await host.startRun(sessionId, "continue");
      expect(admitted.runId).toBeTruthy();
      expect(getRunSummary).toHaveBeenCalledWith(sessionId);
      await waitFor(() => expect(runtime.runInputs).toContainEqual(expect.objectContaining({ input: "continue" })));
    } finally {
      await host.stop();
    }
  });

  it("keeps an interrupted Codex run active until the adapter confirms its terminal event", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.completeOnAbort = false;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "wait for Codex cancellation");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));

      vi.useFakeTimers();
      await host.abort(sessionId);
      await vi.advanceTimersByTimeAsync(3_001);

      expect(host.snapshot(sessionId)).toMatchObject({
        controller: "web",
        events: [expect.objectContaining({ event: expect.objectContaining({ type: "ask_user" }) })],
      });
      expect(host.snapshot(sessionId).events).not.toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({
            type: "error",
            message: "Native turn was interrupted before the runtime confirmed completion.",
          }),
        }),
      ]));

      vi.useRealTimers();
      runtime.completeOnAbort = true;
      await host.abort(sessionId);
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
    } finally {
      vi.useRealTimers();
      runtime.completeOnAbort = true;
      await runtime.abort();
      await host.stop();
    }
  });

  it("retains the generic abort fallback for non-Codex runtimes", async () => {
    const claudeSessionId = encodeUnifiedSessionId("claude-code", "thread-1");
    const runtime = new FakeNativeRuntime();
    runtime.completeOnAbort = false;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(claudeSessionId, "wait for fallback cancellation");
      await waitFor(() => expect(host.snapshot(claudeSessionId).events).toHaveLength(1));

      vi.useFakeTimers();
      await host.abort(claudeSessionId);
      await vi.advanceTimersByTimeAsync(3_001);

      expect(host.snapshot(claudeSessionId)).toMatchObject({
        controller: null,
        events: expect.arrayContaining([
          expect.objectContaining({
            event: {
              type: "error",
              code: "NATIVE_PROTOCOL_ERROR",
              message: "Native turn was interrupted before the runtime confirmed completion.",
              durationMs: expect.any(Number),
              result: expect.objectContaining({ status: "interrupted", reason: "runtime_interrupted" }),
            },
          }),
        ]),
      });
    } finally {
      vi.useRealTimers();
      runtime.completeOnAbort = true;
      await runtime.abort();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await host.stop();
    }
  });

  it("cancels the abort fallback before closing the broker database", async () => {
    const id = encodeUnifiedSessionId("deepseek-harness", "shutdown-test");
    const runtime = new FakeNativeRuntime();
    runtime.completeOnAbort = false;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    await host.startRun(id, "wait for cancellation");
    await waitFor(() => expect(host.snapshot(id).events).toHaveLength(1));
    vi.useFakeTimers();
    try {
      await host.abort(id);
      expect(vi.getTimerCount()).toBe(1);
      await host.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(3_001);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops an active Codex turn before releasing it to the native client", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "mobile run");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));

      await host.release(sessionId);

      expect(runtime.releasedSessionIds).toEqual([sessionId]);
      expect(host.snapshot(sessionId).controller).toBeNull();
      expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true);
    } finally {
      await host.stop();
    }
  });

  it.each(["codex", "deepseek-harness", "qoder", "workbuddy", "grok", "agy"] as const)(
    "keeps the measured %s duration after broker restart and event pruning",
    async (agentType) => {
      const path = await directory();
      const id = encodeUnifiedSessionId(agentType, "thread-1");
      const nativeSummary = { ...summary(), id, agentType };
      let now = 1_000;
      const runtime = new FakeNativeRuntime();
      runtime.get = async () => ({ ...nativeSummary, messages: runtime.messages, events: [] });
      const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService, () => now);
      await host.startRun(id, "measure");
      await waitFor(() => expect(host.snapshot(id).events).toHaveLength(1));
      const question = host.snapshot(id).events[0].event;
      now = 4_500;
      await host.answerQuestion(question.type === "ask_user" ? question.questionId : "", { answer: "允许一次" });
      await waitFor(() => expect(host.snapshot(id).events.some(({ event }) => event.type === "done")).toBe(true));
      runtime.messages = [
        { role: "user", content: "measure" },
        { role: "assistant", content: "completed" },
      ];
      expect(host.snapshot(id).events.find(({ event }) => event.type === "done")?.event).toMatchObject({
        type: "done",
        durationMs: 3_500,
      });
      await expect(host.get(id)).resolves.toMatchObject({
        messages: [
          { role: "user", content: "measure" },
          { role: "assistant", content: "completed", presentation: { completionDurationMs: 3_500 } },
        ],
      });
      await host.stop();

      now += 10 * 60 * 1_000 + 1;
      const replacementRuntime = new FakeNativeRuntime();
      replacementRuntime.messages = runtime.messages;
      replacementRuntime.get = async () => ({ ...nativeSummary, messages: replacementRuntime.messages, events: [] });
      const replacementHost = new NativeRuntimeBrokerHost(
        path,
        replacementRuntime as unknown as UnifiedSessionService,
        () => now,
      );
      try {
        await replacementHost.start();
        expect(replacementHost.snapshot(id).events).toEqual([]);
        await expect(replacementHost.get(id)).resolves.toMatchObject({
          messages: [
            { role: "user", content: "measure" },
            { role: "assistant", content: "completed", presentation: { completionDurationMs: 3_500 } },
          ],
        });
      } finally {
        await replacementHost.stop();
      }
    },
  );

  it.each([
    [{ type: "error", code: "INSUFFICIENT_QUOTA", message: "private quota detail" }, "failed", "quota_exceeded"],
    [{ type: "error", code: "NATIVE_ABORTED", message: "native stopped" }, "cancelled", "user_cancelled"],
    [{ type: "error", code: "NATIVE_PROTOCOL_ERROR", message: "Native transport disconnected" }, "interrupted", "runtime_interrupted"],
    [{ type: "turn_aborted" }, "cancelled", "user_cancelled"],
  ] as const)("retains %j as a durable summary without an assistant answer", async (terminal, status, reason) => {
    const path = await directory();
    let now = 1_000;
    const runtime = new FakeNativeRuntime();
    runtime.terminalEvent = terminal;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService, () => now);
    const started = await host.startRun(sessionId, "failed request");
    await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
    now = 3_000;
    const question = host.snapshot(sessionId).events[0].event;
    await host.answerQuestion(question.type === "ask_user" ? question.questionId : "", { answer: "允许一次" });
    await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
    const result = { runId: started.runId, status, reason, durationMs: 2_000 };
    expect(host.snapshot(sessionId).events.at(-1)?.event).toMatchObject({ result });
    runtime.messages = [{ role: "user", content: "failed request" }];
    expect((await host.get(sessionId)).messages).toMatchObject([{ role: "user", content: "failed request", presentation: { runResult: result } }]);
    await host.stop();
    now += 10 * 60_000 + 1;
    const replacementRuntime = new FakeNativeRuntime();
    replacementRuntime.messages = runtime.messages;
    const replacement = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService, () => now);
    try {
      await replacement.start();
      expect(replacement.snapshot(sessionId).events).toEqual([]);
      const detail = await replacement.get(sessionId);
      expect(detail.messages).toHaveLength(1);
      expect(detail.messages[0].presentation?.runResult).toEqual(result);
      expect(detail.messages[0].presentation?.runResult?.usage).toBeUndefined();
      expect(JSON.stringify(detail.messages)).not.toContain("private quota detail");
    } finally { await replacement.stop(); }
  });

  it("broadcasts only the first recorded terminal and preserves reported usage", async () => {
    const runtime = new FakeNativeRuntime();
    const usage = { inputTokens: 9, outputTokens: 2, totalTokens: 11, cacheReadTokens: 4, source: "runtime" as const };
    runtime.eventsBeforeApproval = [{ type: "error", code: "INSUFFICIENT_QUOTA", message: "quota exhausted", usage }];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const admitted = await host.startRun(sessionId, "first wins");
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
      // The fake adapter proceeds to done after the error; the transaction rejects it.
      await runtime.abort();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const events = host.snapshot(sessionId).events;
      expect(events).toHaveLength(1);
      expect(events[0].event).toMatchObject({ type: "error", result: { runId: admitted.runId, status: "failed", reason: "quota_exceeded", usage } });
    } finally { await host.stop(); }
  });

  it("migrates a legacy completion table without fabricating results and keeps paging stable", async () => {
    const path = await directory();
    const legacy = new SQLiteDatabase(path);
    legacy.db.exec(`CREATE TABLE native_runtime_turn_completion (
      run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, input TEXT NOT NULL, final_text TEXT NOT NULL,
      duration_ms INTEGER NOT NULL, completed_at INTEGER NOT NULL
    )`);
    legacy.db.prepare("INSERT INTO native_runtime_turn_completion VALUES (?, ?, ?, ?, ?, ?)").run("legacy", sessionId, "old request", "old answer", 42, 1_000);
    legacy.close();
    const runtime = new FakeNativeRuntime();
    runtime.messages = [{ role: "user", content: "old request" }, { role: "assistant", content: "old answer" }];
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      const detail = await host.get(sessionId);
      expect(detail.messages[1].presentation).toEqual({ completionDurationMs: 42 });
      const page = await host.get(sessionId, { limit: 1 });
      const again = await host.get(sessionId, { limit: 1 });
      expect(again.messages).toEqual(page.messages);
      expect(runtime.messages).toHaveLength(2);
    } finally { await host.stop(); }
    const database = new SQLiteDatabase(path);
    try {
      expect(database.db.prepare("PRAGMA table_info(native_runtime_turn_completion)").all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "result" })]));
      expect(database.db.prepare("SELECT result FROM native_runtime_turn_completion WHERE run_id = 'legacy'").get()).toEqual({ result: null });
    } finally { database.close(); }
  });

  it("does not attach an off-page identical summary to a native window or create messages", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "repeat");
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
      const messages = [{ role: "user" as const, content: "repeat" }, { role: "assistant" as const, content: "completed" }];
      const getPagedDetail = async () => ({ ...summary(), messages, events: [], history: { nextCursor: null, hasMore: true, pageSize: 2, totalItems: 10, olderCursor: null, newerCursor: "later", kind: "before" as const } });
      Object.assign(runtime, { getPagedDetail });
      const page = await host.get(sessionId, { limit: 2 });
      expect(page.messages).toEqual(messages);
      expect((await host.get(sessionId, { limit: 2 })).messages).toEqual(messages);
    } finally { await host.stop(); }
  });

  it("forwards the core image source request through the broker", async () => {
    const path = await directory();
    const getPagedDetail = vi.fn(async () => ({ ...summary(), messages: [], events: [] }));
    const runtime = Object.assign(new FakeNativeRuntime(), { getPagedDetail });
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.get(sessionId, { view: "core", limit: 20, imageView: "source" });
      expect(getPagedDetail).toHaveBeenLastCalledWith(sessionId, {
        view: "core", limit: 20, imageView: "source",
      });

      await client.get(sessionId, { view: "core", limit: 20 });
      expect(getPagedDetail).toHaveBeenLastCalledWith(sessionId, { view: "core", limit: 20 });
    } finally { await host.stop(); }
  });

  it.each(["claude-code", "opencode"] as const)(
    "restores native duration from a stable %s answer ID on a paged history read",
    async (agentType) => {
      const id = encodeUnifiedSessionId(agentType, "native-1");
      const nativeSummary = { ...summary(), id, agentType, nativeSessionId: "native-1" };
      const runtime = new FakeNativeRuntime();
      runtime.immediateTerminal = true;
      runtime.terminalEvent = { type: "done", finalText: "completed", durationMs: 65_000, forkPoint: { messageId: "native-answer" } };
      runtime.get = async () => ({ ...nativeSummary, messages: [], events: [] });
      const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService, () => 1_000);
      try {
        await host.startRun(id, "repeat");
        await waitFor(() => expect(host.snapshot(id).events.at(-1)?.event).toMatchObject({ type: "done", durationMs: 65_000 }));
        const paged = (messageId: string) => async () => ({
          ...nativeSummary,
          messages: [
            { role: "user" as const, content: "repeat" },
            { role: "assistant" as const, content: "completed", presentation: { forkPoint: { messageId } } },
          ],
          events: [],
          history: { nextCursor: null, hasMore: true, pageSize: 2, totalItems: 8, newerCursor: "later", kind: "anchored" as const },
        });
        Object.assign(runtime, { getPagedDetail: paged("other-answer") });
        const otherPage = await host.get(id, { limit: 2 });
        expect(otherPage.messages[1].presentation?.completionDurationMs).toBeUndefined();
        Object.assign(runtime, { getPagedDetail: paged("native-answer") });
        const page = await host.get(id, { limit: 2 });
        expect(page.messages[1].presentation?.completionDurationMs).toBe(65_000);
      } finally { await host.stop(); }
    },
  );

  it("restores only the accepted user input for a failed startup after retention pruning", async () => {
    const path = await directory();
    let now = 1_000;
    const runtime = new FakeNativeRuntime();
    runtime.runFailure = { type: "error", code: "AUTH_REQUIRED", message: "private auth failure" };
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService, () => now);
    const started = await host.startRun(sessionId, "accepted startup input");
    await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
    await host.stop();
    now += 10 * 60_000 + 1;
    const replacementRuntime = new FakeNativeRuntime();
    const replacement = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService, () => now);
    try {
      await replacement.start();
      expect(replacement.snapshot(sessionId).events).toEqual([]);
      const expected = [{ role: "user", content: "accepted startup input", name: `__native_run:${started.runId}`, presentation: { runResult: { runId: started.runId, status: "failed", reason: "auth_required" } } }];
      expect((await replacement.get(sessionId)).messages).toMatchObject(expected);
      expect((await replacement.get(sessionId)).messages).toHaveLength(1);
      Object.assign(replacementRuntime, { getPagedDetail: async () => ({ ...summary(), messages: [], events: [], history: { nextCursor: null, hasMore: false, pageSize: 0, totalItems: 0, delivery: "core" } }) });
      expect((await replacement.get(sessionId, { limit: 20, view: "core" })).messages).toEqual([]);
    } finally { await replacement.stop(); }
  });

  it.each([
    [{ type: "error", code: "CANCEL_CONFIRMATION_TIMEOUT", message: "Codex cancellation confirmation timed out; it may still be running" }, "failed"],
    [{ type: "error", code: "NATIVE_PROTOCOL_ERROR", message: "Native runtime restarted; turn interrupted" }, "interrupted"],
  ] as const)("does not treat stop intent as confirmed cancellation for %j", async (terminal, status) => {
    const runtime = new FakeNativeRuntime();
    runtime.terminalEvent = terminal;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "request stop");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      await host.abort(sessionId);
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
      expect(host.snapshot(sessionId).events.at(-1)?.event).toMatchObject({ result: { status } });
      const event = host.snapshot(sessionId).events.at(-1)?.event;
      expect(event?.type === "error" && event.result?.status).not.toBe("cancelled");
    } finally { await host.stop(); }
  });

  it("omits duration when identical native turns make attribution ambiguous", async () => {
    let now = 1_000;
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(
      await directory(),
      runtime as unknown as UnifiedSessionService,
      () => now,
    );
    try {
      await host.startRun(sessionId, "repeat");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const question = host.snapshot(sessionId).events[0].event;
      now = 2_000;
      await host.answerQuestion(question.type === "ask_user" ? question.questionId : "", { answer: "允许一次" });
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true));
      runtime.messages = [
        { role: "user", content: "repeat" },
        { role: "assistant", content: "completed" },
        { role: "user", content: "repeat" },
        { role: "assistant", content: "completed" },
      ];

      const detail = await host.get(sessionId);
      expect(detail.messages.filter((message) => message.role === "assistant")).toEqual([
        { role: "assistant", content: "completed" },
        { role: "assistant", content: "completed" },
      ]);
    } finally {
      await host.stop();
    }
  });

  it("keeps an interrupted attempt on its own turn and restores a later successful retry with commentary", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.messages = [
      { role: "user", content: "按推荐来" },
      { role: "assistant", content: "正在准备", toolCalls: [{ id: "old-tool", name: "Bash", arguments: {} }] },
      { role: "user", content: "按推荐来" },
      { role: "assistant", content: "正在实现", toolCalls: [{ id: "new-tool", name: "Write", arguments: {} }] },
      { role: "assistant", content: "已建好并实测跑通" },
    ];
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const database = new SQLiteDatabase(path);
    const interrupted = { status: "interrupted", reason: "runtime_interrupted", durationMs: 10, runId: "old-attempt" };
    const completed = { status: "completed", reason: "completed", durationMs: 20, runId: "successful-retry" };
    const insert = database.db.prepare("INSERT INTO native_runtime_turn_completion(run_id,session_id,input,final_text,duration_ms,completed_at,result) VALUES(?,?,?,?,?,?,?)");
    insert.run(interrupted.runId, sessionId, "按推荐来", "正在准备", 10, 100, JSON.stringify(interrupted));
    insert.run(completed.runId, sessionId, "按推荐来", "正在实现已建好并实测跑通", 20, 200, JSON.stringify(completed));
    database.close();
    try {
      const detail = await host.get(sessionId, { limit: 50 });
      expect(detail.messages).toHaveLength(5);
      expect(detail.messages[0].presentation?.runResult).toEqual(interrupted);
      expect(detail.messages[4].presentation).toMatchObject({ runResult: completed, completionDurationMs: 20 });
      expect(detail.messages[2].presentation?.runResult).toBeUndefined();
    } finally { await host.stop(); }
  });

  it("collapses failed ZCode inputs after a successful retry", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    const zcodeSessionId = encodeUnifiedSessionId("zcode", "native-session");
    const originalGet = runtime.get;
    runtime.get = async () => ({
      ...await originalGet(),
      id: zcodeSessionId,
      agentType: "zcode",
      nativeSessionId: "native-session",
    });
    runtime.messages = [
      { role: "user", content: "哪些部分实现的接口是为啥" },
      { role: "user", content: "哪些部分实现的接口是为啥" },
      { role: "user", content: "哪些部分实现的接口是为啥" },
      { role: "assistant", content: "我会按接口逐项核对。" },
    ];
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const database = new SQLiteDatabase(path);
    const insert = database.db.prepare(
      "INSERT INTO native_runtime_turn_completion(run_id,session_id,input,final_text,duration_ms,completed_at,result) VALUES(?,?,?,?,?,?,?)",
    );
    insert.run("failed-1", zcodeSessionId, "哪些部分实现的接口是为啥", "", 5, 100,
      JSON.stringify({ runId: "failed-1", status: "failed", reason: "provider_error", durationMs: 5 }));
    insert.run("failed-2", zcodeSessionId, "哪些部分实现的接口是为啥", "", 5, 200,
      JSON.stringify({ runId: "failed-2", status: "failed", reason: "provider_error", durationMs: 5 }));
    insert.run("success", zcodeSessionId, "哪些部分实现的接口是为啥", "我会按接口逐项核对。", 10, 300,
      JSON.stringify({ runId: "success", status: "completed", reason: "completed", durationMs: 10 }));
    database.close();
    try {
      const detail = await host.get(zcodeSessionId);
      expect(detail.messages.filter(message => message.role === "user")).toHaveLength(1);
      expect(detail.messages).toEqual([
        expect.objectContaining({
          role: "user",
          content: "哪些部分实现的接口是为啥",
        }),
        expect.objectContaining({
          role: "assistant",
          content: "我会按接口逐项核对。",
          presentation: expect.objectContaining({
            runResult: expect.objectContaining({ status: "completed" }),
            completionDurationMs: 10,
          }),
        }),
      ]);
    } finally { await host.stop(); }
  });

  it("keeps intentional repeated ZCode inputs when both turns completed", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    const zcodeSessionId = encodeUnifiedSessionId("zcode", "native-session");
    const originalGet = runtime.get;
    runtime.get = async () => ({
      ...await originalGet(),
      id: zcodeSessionId,
      agentType: "zcode",
      nativeSessionId: "native-session",
    });
    runtime.messages = [
      { role: "user", content: "重复提问" },
      { role: "assistant", content: "第一次回答" },
      { role: "user", content: "重复提问" },
      { role: "assistant", content: "第二次回答" },
    ];
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const database = new SQLiteDatabase(path);
    const insert = database.db.prepare(
      "INSERT INTO native_runtime_turn_completion(run_id,session_id,input,final_text,duration_ms,completed_at,result) VALUES(?,?,?,?,?,?,?)",
    );
    insert.run("success-1", zcodeSessionId, "重复提问", "第一次回答", 10, 100,
      JSON.stringify({ runId: "success-1", status: "completed", reason: "completed", durationMs: 10 }));
    insert.run("success-2", zcodeSessionId, "重复提问", "第二次回答", 10, 200,
      JSON.stringify({ runId: "success-2", status: "completed", reason: "completed", durationMs: 10 }));
    database.close();
    try {
      const detail = await host.get(zcodeSessionId);
      expect(detail.messages.filter(message => message.role === "user")).toHaveLength(2);
      expect(detail.messages.filter(message => message.role === "assistant").map(message => message.content)).toEqual([
        "第一次回答", "第二次回答",
      ]);
    } finally { await host.stop(); }
  });

  it("persists the Codex compatibility catalog in broker-owned SQLite", async () => {
    const path = await directory();
    let firstRepository!: CodexSessionCatalogRepository;
    const firstHost = new NativeRuntimeBrokerHost(path, (callbacks) => {
      firstRepository = callbacks.codexSessionCatalogRepository;
      return new UnifiedSessionService([], async () => []);
    });
    const cachedEntry: CodexDiskSessionCatalogEntry = {
      canonicalPath: "/sessions/legacy.jsonl",
      size: 100,
      mtimeNs: "123",
      nativeSessionId: "019f0000-0000-7000-8000-000000000301",
      probeable: true,
      producerVersion: "0.122.0",
      cwd: "/repo",
      created: "2026-09-04T00:00:00.000Z",
      updated: "2026-09-04T00:00:00.000Z",
      formatKey: "meta-v1:test",
      compatibility: { status: "checking", producerVersion: "0.122.0", readerVersion: "0.153.0" },
    };
    firstRepository.replace([cachedEntry], {
      schemaVersion: 1,
      registryVersion: 1,
      readerVersion: "0.153.0",
    });
    await firstHost.stop();

    let replacementRepository!: CodexSessionCatalogRepository;
    const replacementHost = new NativeRuntimeBrokerHost(path, (callbacks) => {
      replacementRepository = callbacks.codexSessionCatalogRepository;
      return new UnifiedSessionService([], async () => []);
    });
    try {
      expect(replacementRepository.load({
        schemaVersion: 1,
        registryVersion: 1,
        readerVersion: "0.153.0",
      })).toEqual([cachedEntry]);
    } finally {
      await replacementHost.stop();
    }
  });

  it("replaces a previous Codex reader snapshot without path conflicts", async () => {
    const path = await directory();
    let repository!: CodexSessionCatalogRepository;
    const host = new NativeRuntimeBrokerHost(path, (callbacks) => {
      repository = callbacks.codexSessionCatalogRepository;
      return new UnifiedSessionService([], async () => []);
    });
    const cachedEntry: CodexDiskSessionCatalogEntry = {
      canonicalPath: "/sessions/shared.jsonl",
      size: 100,
      mtimeNs: "123",
      nativeSessionId: "019f0000-0000-7000-8000-000000000302",
      probeable: true,
      producerVersion: "0.140.0",
      cwd: "/repo",
      created: "2026-09-04T00:00:00.000Z",
      updated: "2026-09-04T00:00:00.000Z",
      compatibility: { status: "checking", producerVersion: "0.140.0", readerVersion: "0.152.0" },
    };

    try {
      repository.replace([cachedEntry], {
        schemaVersion: 1,
        registryVersion: 1,
        readerVersion: "0.152.0",
      });
      repository.replace([{
        ...cachedEntry,
        compatibility: { status: "checking", producerVersion: "0.140.0", readerVersion: "0.153.0" },
      }], {
        schemaVersion: 1,
        registryVersion: 1,
        readerVersion: "0.153.0",
      });

      expect(repository.load({
        schemaVersion: 1,
        registryVersion: 1,
        readerVersion: "0.152.0",
      })).toEqual([]);
      expect(repository.load({
        schemaVersion: 1,
        registryVersion: 1,
        readerVersion: "0.153.0",
      })).toEqual([expect.objectContaining({
        canonicalPath: cachedEntry.canonicalPath,
        compatibility: expect.objectContaining({ readerVersion: "0.153.0" }),
      })]);
    } finally {
      await host.stop();
    }
  });

  it("fills workspace pages past hidden sessions without skipping later sessions", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.workspaceSessions = Array.from({ length: 50 }, (_, index) => {
      const nativeSessionId = `thread-${index}`;
      return {
        ...summary(),
        id: encodeUnifiedSessionId("codex", nativeSessionId),
        nativeSessionId,
        projectId: "workspace",
        title: `Session ${index}`,
        updated: new Date(Date.UTC(2026, 8, 4, 0, 0, 50 - index)).toISOString(),
      };
    });
    const host = new NativeRuntimeBrokerHost(
      await directory(),
      runtime as unknown as UnifiedSessionService,
    );
    try {
      for (const session of runtime.workspaceSessions.slice(0, 20)) await host.delete(session.id);

      const first = await host.listWorkspaceSessions("codex", "workspace", { limit: 20 });
      expect(first.data).toHaveLength(20);
      expect(first.data[0]?.nativeSessionId).toBe("thread-20");
      expect(first.nextCursor).toBe("40");
      expect(runtime.workspaceSessionQueries.slice(0, 2)).toEqual([
        expect.objectContaining({ cursor: null, limit: 20, refresh: false }),
        expect.objectContaining({ cursor: "20", limit: 20, refresh: false }),
      ]);

      const second = await host.listWorkspaceSessions("codex", "workspace", {
        cursor: first.nextCursor,
        limit: 20,
      });
      expect(second.data).toHaveLength(10);
      expect(second.data[0]?.nativeSessionId).toBe("thread-40");
      expect(second.nextCursor).toBeNull();
    } finally {
      await host.stop();
    }
  });

  it("preserves authoritative workspace order when timestamps imply another order", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.workspaceSessions = [
      {
        ...summary(),
        id: encodeUnifiedSessionId("codex", "recency-first"),
        nativeSessionId: "recency-first",
        projectId: "workspace",
        updated: "2026-09-04T00:00:01.000Z",
      },
      {
        ...summary(),
        id: encodeUnifiedSessionId("codex", "recency-second"),
        nativeSessionId: "recency-second",
        projectId: "workspace",
        updated: "2026-09-04T00:00:03.000Z",
      },
    ];
    const host = new NativeRuntimeBrokerHost(
      await directory(),
      runtime as unknown as UnifiedSessionService,
    );
    try {
      const page = await host.listWorkspaceSessions("codex", "workspace");

      expect(page.data.map((session) => session.nativeSessionId)).toEqual([
        "recency-first",
        "recency-second",
      ]);
    } finally {
      await host.stop();
    }
  });

  it("persists imported workspaces and exposes same-Agent duplicates through the broker", async () => {
    const path = await directory();
    const aliasesOnRestart: string[][] = [];
    const runtimeFactory = (callbacks: import("./native-runtime-broker").NativeRuntimeBrokerCallbacks) => {
      aliasesOnRestart.push(
        callbacks.importedWorkspaceRepository.listWorkspaceRootAliases?.("codex", "native-project") ?? [],
      );
      const adapter: AgentRuntimeAdapter = {
        agentType: "codex",
        createWorkspaceSessionPolicy: createCodexWorkspaceSessionPolicy,
        health: async () => ({ agentType: "codex", available: true, label: "Codex" }),
        discoverSessions: async () => [],
        listWorkspaces: async () => ({
          data: [{
            agentType: "codex",
            workspaceId: "native-project",
            name: "Native",
            roots: ["/native/repo"],
            order: 0,
            source: "native",
          } satisfies AgentWorkspace],
          nextCursor: null,
          watermark: "native",
        }),
        listWorkspaceSessions: async () => ({ data: [], nextCursor: null, watermark: null }),
        listWorkspaceSessionsByPath: async () => ({ data: [], nextCursor: null, watermark: null }),
        getSession: async () => { throw new Error("not used"); },
        create: async () => { throw new Error("not used"); },
        run: async function* () {},
        abort: async () => {},
        answerQuestion: async () => false,
      };
      return new UnifiedSessionService([adapter], async () => [], callbacks.importedWorkspaceRepository);
    };
    const firstHost = new NativeRuntimeBrokerHost(path, runtimeFactory);
    await firstHost.start();
    const firstClient = new NativeRuntimeBrokerClient({ directory: path });
    const created = await firstClient.importWorkspace("codex", "/manual/repo", "Manual");
    expect(created).toMatchObject({ existing: false, workspace: { source: "imported", name: "Manual" } });
    await firstClient.listWorkspaces("codex");
    await firstHost.stop();

    const replacementHost = new NativeRuntimeBrokerHost(path, runtimeFactory);
    await replacementHost.start();
    const replacementClient = new NativeRuntimeBrokerClient({ directory: path });
    try {
      await expect(replacementClient.listWorkspaces("codex")).resolves.toMatchObject({
        data: [
          expect.objectContaining({ workspaceId: "codex:recent", canCreateSession: false }),
          expect.objectContaining({ workspaceId: "native-project" }),
          expect.objectContaining({ workspaceId: created.workspace.workspaceId, source: "imported" }),
        ],
      });
      expect(aliasesOnRestart[1]).toContain("/native/repo");
      await expect(replacementClient.importWorkspace("codex", "/manual/repo/.", "Ignored"))
        .resolves.toMatchObject({ existing: true, workspace: { workspaceId: created.workspace.workspaceId } });
      await expect(replacementClient.importWorkspace("codex", "/native/repo"))
        .resolves.toMatchObject({ existing: true, workspace: { workspaceId: "native-project" } });
    } finally {
      await replacementHost.stop();
    }
  });

  it("keeps pending sessions scoped to their imported workspace path", async () => {
    const path = await directory();
    let sequence = 0;
    const runtimeFactory = (callbacks: import("./native-runtime-broker").NativeRuntimeBrokerCallbacks) => {
      const adapter: AgentRuntimeAdapter = {
        agentType: "codex",
        health: async () => ({ agentType: "codex", available: true, label: "Codex" }),
        discoverSessions: async () => [],
        listWorkspaces: async () => ({ data: [], nextCursor: null, watermark: null }),
        listWorkspaceSessions: async () => ({ data: [], nextCursor: null, watermark: null }),
        listWorkspaceSessionsByPath: async () => ({ data: [], nextCursor: null, watermark: null }),
        getSession: async () => { throw new Error("not used"); },
        create: async (options) => {
          sequence += 1;
          return {
            ...summary(),
            id: encodeUnifiedSessionId("codex", `pending-${sequence}`),
            nativeSessionId: `pending-${sequence}`,
            cwd: options.cwd,
            projectId: options.projectId,
          };
        },
        run: async function* () {},
        abort: async () => {},
        answerQuestion: async () => false,
      };
      return new UnifiedSessionService([adapter], async () => [], callbacks.importedWorkspaceRepository);
    };
    const host = new NativeRuntimeBrokerHost(path, runtimeFactory);
    await host.start();
    try {
      const first = await host.importWorkspace("codex", "/manual/first");
      const second = await host.importWorkspace("codex", "/manual/second");
      const firstSession = await host.create({ agentType: "codex", title: "First", cwd: "/manual/first" });
      await host.create({ agentType: "codex", title: "Second", cwd: "/manual/second" });

      await expect(host.listWorkspaceSessions("codex", first.workspace.workspaceId)).resolves.toMatchObject({
        data: [{ id: firstSession.id, cwd: "/manual/first" }],
      });
      await expect(host.listWorkspaceSessions("codex", second.workspace.workspaceId)).resolves.toMatchObject({
        data: [expect.objectContaining({ cwd: "/manual/second" })],
      });
    } finally {
      await host.stop();
    }
  });

  it("keeps a new Codex session writable while the disk catalog reports it as checking", async () => {
    const created = { ...summary(), projectId: "workspace", title: "新会话" };
    const supplemental = {
      ...created,
      compatibility: { status: "checking" as const, readerVersion: "0.153.0" },
      canResume: false,
    };
    const runtime = new FakeNativeRuntime();
    runtime.createResult = created;
    runtime.workspaceSessions = [supplemental];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.create({ agentType: "codex", title: created.title, cwd: created.cwd, projectId: "workspace" });

      const pendingPage = await host.listWorkspaceSessions("codex", "workspace");
      expect(pendingPage).toMatchObject({
        data: [{ id: created.id, canResume: true }],
      });
      expect(pendingPage.data[0]).not.toHaveProperty("compatibility");

      runtime.workspaceSessions = [created];
      await host.listWorkspaceSessions("codex", "workspace");
      runtime.workspaceSessions = [supplemental];

      await expect(host.listWorkspaceSessions("codex", "workspace")).resolves.toMatchObject({
        data: [{ id: created.id, compatibility: supplemental.compatibility, canResume: false }],
      });
    } finally {
      await host.stop();
    }
  });

  it.each([
    ["codex", "thread-title"],
    ["claude-code", "123e4567-e89b-42d3-a456-426614174099"],
    ["opencode", "session-title"],
  ] as const)("persists the first input title for a newly created %s session", async (agentType, nativeSessionId) => {
    const created: UnifiedSessionSummary = {
      ...summary(),
      id: encodeUnifiedSessionId(agentType, nativeSessionId),
      agentType,
      nativeSessionId,
      title: "新会话",
    };
    const runtime = new FakeNativeRuntime();
    runtime.createResult = created;
    runtime.listResult = [created];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await expect(host.create({ agentType, title: "新会话", cwd: created.cwd })).resolves.toMatchObject({
        title: "新会话",
      });
      await host.startRun(created.id, "第一条消息");
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ id: created.id, title: "第一条消息" }),
      ]);
      expect(runtime.renamedSessions).toEqual(agentType === "codex"
        ? [{ id: created.id, title: "第一条消息" }]
        : []);
    } finally {
      await host.stop();
    }
  });

  it("keeps the auto title across broker replacement and does not overwrite it later", async () => {
    const path = await directory();
    const created = { ...summary(), title: "新会话" };
    const firstRuntime = new FakeNativeRuntime();
    firstRuntime.createResult = created;
    firstRuntime.listResult = [created];
    const firstHost = new NativeRuntimeBrokerHost(path, firstRuntime as unknown as UnifiedSessionService);
    await firstHost.create({ agentType: "codex", title: "新会话", cwd: created.cwd });
    await firstHost.startRun(created.id, "第一条消息");
    await waitFor(() => expect(firstHost.snapshot(created.id).events).toHaveLength(1));
    await firstHost.abort(created.id);
    await waitFor(() => expect(firstHost.snapshot(created.id).events.some(({ event }) => event.type === "done")).toBe(true));
    await firstHost.stop();

    const replacementRuntime = new FakeNativeRuntime();
    replacementRuntime.listResult = [created];
    const replacementHost = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService);
    try {
      await expect(replacementHost.list()).resolves.toEqual([
        expect.objectContaining({ id: created.id, title: "第一条消息" }),
      ]);
      await replacementHost.startRun(created.id, "后续消息");
      await expect(replacementHost.list()).resolves.toEqual([
        expect.objectContaining({ id: created.id, title: "第一条消息" }),
      ]);
    } finally {
      await replacementHost.stop();
    }
  });

  it("does not rename an untracked historical placeholder session", async () => {
    const historical = { ...summary(), title: "新会话" };
    const runtime = new FakeNativeRuntime();
    runtime.listResult = [historical];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(historical.id, "历史会话消息");
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ id: historical.id, title: "新会话" }),
      ]);
      expect(runtime.renamedSessions).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  it("keeps a new placeholder pending until the first non-empty input", async () => {
    const created = { ...summary(), title: "新会话" };
    const runtime = new FakeNativeRuntime();
    runtime.createResult = created;
    runtime.listResult = [created];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.create({ agentType: "codex", title: "新会话", cwd: created.cwd });
      await host.startRun(created.id, "   ");
      expect(runtime.renamedSessions).toEqual([]);
      await waitFor(() => expect(host.snapshot(created.id).events).toHaveLength(1));
      await host.abort(created.id);
      await waitFor(() => expect(host.snapshot(created.id).events.some(({ event }) => event.type === "done")).toBe(true));

      await host.startRun(created.id, "first non-empty input");
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ id: created.id, title: "first non-empty input" }),
      ]);
      expect(runtime.renamedSessions).toEqual([
        { id: created.id, title: "first non-empty input" },
      ]);
    } finally {
      await host.stop();
    }
  });

  it("continues the run when native Codex rename fails", async () => {
    const created = { ...summary(), title: "新会话" };
    const runtime = new FakeNativeRuntime();
    runtime.createResult = created;
    runtime.listResult = [created];
    runtime.renameError = new Error("rename unavailable");
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.create({ agentType: "codex", title: "新会话", cwd: created.cwd });
      await host.startRun(created.id, "第一条消息");
      await waitFor(() => expect(host.snapshot(created.id).events.some(({ event }) => event.type === "done")).toBe(true));

      expect(runtime.renamedSessions).toEqual([{ id: created.id, title: "第一条消息" }]);
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ id: created.id, title: "第一条消息" }),
      ]);
    } finally {
      await host.stop();
    }
  });

  it.each(["claude-code", "qoder", "zcode", "workbuddy"] as const)("restores a persisted empty %s draft in a replacement broker", async (agentType) => {
    const path = await directory();
    const nativeSessionId = "123e4567-e89b-42d3-a456-426614174020";
    const draft: UnifiedSessionSummary = {
      ...summary(),
      id: encodeUnifiedSessionId(agentType, nativeSessionId),
      agentType,
      nativeSessionId,
      title: "Persistent draft",
      cwd: `/repo/${agentType}`,
      sourceLabel: agentType,
    };
    const priorRuntime = new FakeNativeRuntime();
    priorRuntime.listResult = [];
    priorRuntime.createResult = draft;
    const priorHost = new NativeRuntimeBrokerHost(path, priorRuntime as unknown as UnifiedSessionService);
    await priorHost.create({ agentType, title: draft.title, cwd: draft.cwd });
    await priorHost.stop();

    const replacementRuntime = new FakeNativeRuntime();
    replacementRuntime.listResult = [];
    const replacementHost = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService);
    try {
      expect(replacementRuntime.restoredDrafts).toEqual([draft]);
      await expect(replacementHost.list()).resolves.toEqual([
        expect.objectContaining({ id: draft.id, cwd: draft.cwd, title: draft.title }),
      ]);
    } finally {
      await replacementHost.stop();
    }
  });

  it.each(["claude-code", "qoder", "zcode", "workbuddy"] as const)("clears a persisted %s draft after its first run completes", async (agentType) => {
    const path = await directory();
    const nativeSessionId = "123e4567-e89b-42d3-a456-426614174021";
    const draft: UnifiedSessionSummary = {
      ...summary(),
      id: encodeUnifiedSessionId(agentType, nativeSessionId),
      agentType,
      nativeSessionId,
      title: "Materialized draft",
      cwd: `/repo/${agentType}`,
      sourceLabel: agentType,
    };
    const runtime = new FakeNativeRuntime();
    runtime.listResult = [];
    runtime.createResult = draft;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.create({ agentType, title: draft.title, cwd: draft.cwd });
    await host.startRun(draft.id, "materialize");
    await waitFor(() => expect(host.snapshot(draft.id).events).toHaveLength(1));
    await host.abort(draft.id);
    await waitFor(() => {
      expect(host.snapshot(draft.id).events.some(({ event }) => event.type === "done")).toBe(true);
    });
    await host.stop();

    const replacementRuntime = new FakeNativeRuntime();
    replacementRuntime.listResult = [];
    const replacementHost = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService);
    try {
      expect(replacementRuntime.restoredDrafts).toEqual([]);
      await expect(replacementHost.list()).resolves.toEqual([]);
    } finally {
      await replacementHost.stop();
    }
  });

  it("persists hidden native sessions across broker replacement", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.listResult = [summary()];
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ id: sessionId, canDelete: true }),
      ]);

      await host.delete(sessionId);
      await expect(host.list()).resolves.toEqual([]);
      await expect(host.refresh()).resolves.toEqual([]);
      await expect(host.delete(sessionId)).resolves.toBeUndefined();
      expect(runtime.archivedSessionIds).toEqual([sessionId]);
      expect(runtime.invalidatedSessionIds).toEqual([sessionId]);
    } finally {
      await host.stop();
    }

    const replacementRuntime = new FakeNativeRuntime();
    replacementRuntime.listResult = [summary()];
    const replacementHost = new NativeRuntimeBrokerHost(
      path,
      replacementRuntime as unknown as UnifiedSessionService,
    );
    try {
      await expect(replacementHost.list()).resolves.toEqual([]);
    } finally {
      await replacementHost.stop();
    }
  });

  it("keeps a Codex session visible when native archive fails and allows retry", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.listResult = [summary()];
    runtime.archiveError = new Error("archive failed");
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await expect(host.delete(sessionId)).rejects.toThrow("archive failed");
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ id: sessionId }),
      ]);
      expect(runtime.invalidatedSessionIds).toEqual([]);

      runtime.archiveError = null;
      await expect(host.delete(sessionId)).resolves.toBeUndefined();
      await expect(host.list()).resolves.toEqual([]);
      expect(runtime.archivedSessionIds).toEqual([sessionId, sessionId]);
      expect(runtime.invalidatedSessionIds).toEqual([sessionId]);
    } finally {
      await host.stop();
    }
  });

  it("keeps Claude Code and OpenCode deletion tombstone-only", async () => {
    const runtime = new FakeNativeRuntime();
    const claudeId = encodeUnifiedSessionId("claude-code", "claude-1");
    const opencodeId = encodeUnifiedSessionId("opencode", "opencode-1");
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.delete(claudeId);
      await host.delete(opencodeId);

      expect(runtime.archivedSessionIds).toEqual([]);
      expect(runtime.invalidatedSessionIds).toEqual([claudeId, opencodeId]);
    } finally {
      await host.stop();
    }
  });

  it("rejects stale access to a hidden native session", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(
      await directory(),
      runtime as unknown as UnifiedSessionService,
    );
    try {
      await host.delete(sessionId);

      await expect(host.get(sessionId)).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
      await expect(host.fork(sessionId)).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
      await expect(host.getSessionWatchPath(sessionId)).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
      await expect(host.startRun(sessionId, "stale input")).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
      expect(runtime.runOptions).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  it("removes a hidden pending session from broker recovery", async () => {
    const path = await directory();
    const nativeSessionId = "123e4567-e89b-42d3-a456-426614174022";
    const draft: UnifiedSessionSummary = {
      ...summary(),
      id: encodeUnifiedSessionId("claude-code", nativeSessionId),
      agentType: "claude-code",
      nativeSessionId,
      title: "Hidden draft",
    };
    const runtime = new FakeNativeRuntime();
    runtime.listResult = [];
    runtime.createResult = draft;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.create({ agentType: "claude-code", title: draft.title, cwd: draft.cwd });
    await host.delete(draft.id);
    await host.stop();

    const replacementRuntime = new FakeNativeRuntime();
    replacementRuntime.listResult = [];
    const replacementHost = new NativeRuntimeBrokerHost(
      path,
      replacementRuntime as unknown as UnifiedSessionService,
    );
    try {
      expect(replacementRuntime.restoredDrafts).toEqual([]);
      await expect(replacementHost.list()).resolves.toEqual([]);
    } finally {
      await replacementHost.stop();
    }
  });

  it("rejects hiding a session while AgentRoam owns its active run", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "keep running");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));

      await expect(host.delete(sessionId)).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
      expect(runtime.archivedSessionIds).toEqual([]);
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ id: sessionId, canDelete: false }),
      ]);
    } finally {
      await host.abort(sessionId);
      await host.stop();
    }
  });

  it("persists one active goal, reorders the queue, and starts the next goal", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.enqueueGoal(sessionId, "first", "message-1", "desktop");
      await host.enqueueGoal(sessionId, "second", "message-2", "desktop");
      await host.enqueueGoal(sessionId, "third", "message-3", "desktop");
      const reordered = host.reorderGoals(sessionId, [
        (await host.getGoals(sessionId)).queued[1].id,
        (await host.getGoals(sessionId)).queued[0].id,
      ]);
      expect(reordered.active?.objective).toBe("first");
      expect(reordered.queued.map((goal) => goal.objective)).toEqual(["third", "second"]);
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const question = host.snapshot(sessionId).events[0].event;
      await host.answerQuestion(question.type === "ask_user" ? question.questionId : "", { answer: "允许一次" });
      await waitFor(() => expect(runtime.runOptions).toHaveLength(2));
      expect(runtime.runOptions[0].goal).toMatchObject({ objective: "first" });
      expect(runtime.runOptions[1].goal).toMatchObject({ objective: "third" });
      expect((await host.getGoals(sessionId)).active?.objective).toBe("third");
    } finally {
      await host.stop();
    }
  });

  it("runs the edited active objective after the current run and keeps the edited queued goal in order", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const first = await host.enqueueGoal(sessionId, "original");
      const tail = await host.enqueueGoal(sessionId, "tail");
      const tailId = tail.state.queued[0].id;
      host.updateGoal(sessionId, first.state.active!.id, "revised active");
      host.updateGoal(sessionId, tailId, "revised tail");
      const finish = async () => {
        await waitFor(() => expect(host.snapshot(sessionId).events[0]?.event.type).toBe("ask_user"));
        const event = host.snapshot(sessionId).events[0].event;
        if (event.type !== "ask_user") throw new Error("Missing approval");
        await host.answerQuestion(event.questionId, { answer: "允许一次" });
      };
      await finish();
      await waitFor(() => expect(runtime.runInputs.map(item => item.input)).toEqual(["original", "revised active"]));
      expect((await host.getGoals(sessionId)).queued.map(item => item.objective)).toEqual(["revised tail"]);
      await finish();
      await waitFor(() => expect(runtime.runInputs.map(item => item.input)).toEqual(["original", "revised active", "revised tail"]));
    } finally { await host.stop(); }
  });

  it.each(NATIVE_AGENT_TYPES)("keeps goals editable and reorderable during a %s message turn", async (agentType) => {
    const nativeSessionId = "queued-goals";
    const id = encodeUnifiedSessionId(agentType, nativeSessionId);
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...summary(), id, agentType, nativeSessionId, messages: [], events: [] });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(id, "current message");
      const first = await host.enqueueGoal(id, "first goal");
      expect(first.state.active).toBeNull();
      expect(first.state.queued.map(goal => goal.objective)).toEqual(["first goal"]);
      const second = await host.enqueueGoal(id, "second goal");
      const third = await host.enqueueGoal(id, "third goal");
      const [firstGoal, secondGoal, thirdGoal] = third.state.queued;
      expect(firstGoal.id).toBe(first.state.queued[0].id);
      expect(secondGoal.id).toBe(second.state.queued[1].id);
      host.updateGoal(id, secondGoal.id, "edited second goal");
      await host.cancelGoal(id, thirdGoal.id);
      const reordered = host.reorderGoals(id, [secondGoal.id, firstGoal.id]);
      expect(reordered.queued.map(goal => goal.objective)).toEqual(["edited second goal", "first goal"]);
      expect(runtime.runInputs.map(run => run.input)).toEqual(["current message"]);
      await waitFor(() => expect(host.snapshot(id).events[0]?.event.type).toBe("ask_user"));
      const approval = host.snapshot(id).events[0].event;
      if (approval.type !== "ask_user") throw new Error("Missing approval");
      await host.answerQuestion(approval.questionId, { answer: "允许一次" });
      await waitFor(() => expect(runtime.runInputs.map(run => run.input)).toEqual(["current message", "edited second goal"]));
      expect((await host.getGoals(id, "web", false)).queued.map(goal => goal.objective)).toEqual(["first goal"]);
    } finally {
      await host.stop();
    }
  });

  it("keeps ZCode goals queued even if the runtime accepts ordinary text guides", async () => {
    const path = await directory();
    const id = encodeUnifiedSessionId("zcode", "native-goals");
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...summary(), id, agentType: "zcode", nativeSessionId: "native-goals", messages: [], events: [] });
    runtime.steer = vi.fn(async () => true);
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.start();
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.enqueueGoal(id, "active task", "active-source");
      const queued = await client.enqueueGoal(id, "next task", "next-source");
      const goalId = queued.state.queued[0].id;
      await expect(client.steerMessage(id, goalId, "goal")).resolves.toMatchObject({
        steered: false, state: { queued: [{ id: goalId }], history: [] },
      });
      expect(runtime.steer).not.toHaveBeenCalled();
    } finally { await host.stop(); }
  });

  it("consumes a queued Copilot goal only after the insertion is acknowledged", async () => {
    const path = await directory();
    const id = encodeUnifiedSessionId("copilot", "steer-queued-goal");
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...summary(), id, agentType: "copilot", nativeSessionId: "steer-queued-goal", messages: [], events: [] });
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const client = new NativeRuntimeBrokerClient({ directory: path });
    let acknowledge: ((accepted: boolean) => void) | undefined;
    try {
      await host.start();
      await client.enqueueGoal(id, "active task", "active-source");
      const queued = await client.enqueueGoal(id, "supplement current task", "queued-source");
      const goalId = queued.state.queued[0].id;
      await client.enqueueGoal(id, "next task", "next-source");
      runtime.steerResult = false;
      const rejected = await client.steerMessage(id, goalId, "goal");
      expect(rejected.steered).toBe(false);
      expect(rejected.state.queued.map(goal => goal.objective)).toEqual(["supplement current task", "next task"]);
      const steer = vi.fn(() => new Promise<boolean>(resolve => { acknowledge = resolve; }));
      runtime.steer = steer;
      const accepting = client.steerMessage(id, goalId, "goal");
      await waitFor(() => expect(steer).toHaveBeenCalledWith(id, "supplement current task", goalId));
      const repeat = client.steerMessage(id, goalId, "goal");
      await waitFor(() => expect(host.snapshot(id).events[0]?.event.type).toBe("ask_user"));
      const approval = host.snapshot(id).events[0].event;
      if (approval.type !== "ask_user") throw new Error("Missing approval");
      await host.answerQuestion(approval.questionId, { answer: "允许一次" });
      await waitFor(() => expect(host.snapshot(id).controller).toBeNull());
      expect(runtime.runInputs.map(run => run.input)).toEqual(["active task"]);
      acknowledge!(true);
      const result = await accepting;
      expect(result.state.history.find(goal => goal.id === goalId)).toMatchObject({ status: "completed", lastReason: "steered" });
      await expect(repeat).resolves.toMatchObject({ steered: true });
      expect(steer).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(runtime.runInputs.map(run => run.input)).toEqual(["active task", "next task"]));
    } finally {
      acknowledge?.(false);
      await host.stop();
    }
  });

  it("persists ordinary queued messages and starts them without goal semantics", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "current");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));

      const queued = await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-message-1",
        content: "follow up",
        messagePayload: {
          images: ["data:image/png;base64,AAAA"],
          agentIds: ["reviewer"],
          agentName: "Reviewer",
        },
      });
      expect(queued.started).toBeUndefined();
      expect(queued.state.queued).toEqual([
        expect.objectContaining({
          kind: "message",
          objective: "follow up",
          sourceMessageId: "chat-message-1",
        }),
      ]);
      await expect(host.get(sessionId)).resolves.toMatchObject({
        goalState: {
          queued: [expect.objectContaining({ kind: "message", objective: "follow up" })],
        },
      });

      const firstQuestion = host.snapshot(sessionId).events[0].event;
      await host.answerQuestion(
        firstQuestion.type === "ask_user" ? firstQuestion.questionId : "",
        { answer: "允许一次" },
      );
      await waitFor(() => expect(runtime.runInputs).toHaveLength(2));
      expect(runtime.runInputs[1]).toEqual({
        input: "follow up",
        images: ["data:image/png;base64,AAAA"],
        agentIds: ["reviewer"],
        agentName: "Reviewer",
      });
      expect(runtime.runOptions[1].goal).toBeUndefined();
      expect((await host.getGoals(sessionId)).active).toMatchObject({ kind: "message" });
    } finally {
      await host.stop();
    }
  });

  it("runs the second waiting message next after moving it above the first", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "current");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      await host.enqueueMessage(sessionId, { sourceMessageId: "a", content: "first" });
      const { state } = await host.enqueueMessage(sessionId, { sourceMessageId: "b", content: "second" });
      host.reorderMessages(sessionId, [state.queued[1].id, state.queued[0].id]);
      expect((await host.getGoals(sessionId)).queued.map(item => item.sourceMessageId)).toEqual(["b", "a"]);
      expect(runtime.runInputs.map(item => item.input)).toEqual(["current"]);

      const question = host.snapshot(sessionId).events[0].event;
      if (question.type !== "ask_user") throw new Error("Expected an active question");
      await host.answerQuestion(question.questionId, { answer: "允许一次" });
      await waitFor(() => expect(runtime.runInputs.map(item => item.input)).toEqual(["current", "second"]));
      expect((await host.getGoals(sessionId)).queued.map(item => item.sourceMessageId)).toEqual(["a"]);
    } finally {
      await host.stop();
    }
  });

  it("steers a persisted queued message and removes it only after the runtime accepts it", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "current");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const queued = await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-steer",
        content: "use this now",
      });
      const queueItemId = queued.state.queued[0].id;

      await expect(host.steerMessage(sessionId, queueItemId)).resolves.toEqual({
        steered: true,
        state: expect.objectContaining({ queued: [] }),
      });
      expect(runtime.steeredInputs).toEqual([{ id: sessionId, input: "use this now" }]);
      expect((await host.getGoals(sessionId)).queued).toEqual([]);

      await expect(host.steerMessage(sessionId, queueItemId)).resolves.toEqual({
        steered: true,
        state: expect.objectContaining({ queued: [] }),
      });
      expect(runtime.steeredInputs).toEqual([{ id: sessionId, input: "use this now" }]);
    } finally {
      await host.stop();
    }
  });

  it("keeps a persisted queued message when the runtime rejects steering", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.steerResult = false;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "current");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const queued = await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-steer-rejected",
        content: "keep queued",
      });
      const queueItemId = queued.state.queued[0].id;

      await expect(host.steerMessage(sessionId, queueItemId)).resolves.toMatchObject({
        steered: false,
        state: { queued: [expect.objectContaining({ id: queueItemId })] },
      });
      expect((await host.getGoals(sessionId)).queued).toEqual([
        expect.objectContaining({ id: queueItemId, objective: "keep queued" }),
      ]);
    } finally {
      await host.stop();
    }
  });

  it("forwards queued images to native steering without consuming a rejected message", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    const images = ["data:image/png;base64,iVBORw0KGgoB"];
    const steer = vi.spyOn(runtime, "steer").mockResolvedValue(false);
    try {
      await host.startRun(sessionId, "current");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const queued = await host.enqueueMessage(sessionId, { sourceMessageId: "image-steer", content: "inspect", messagePayload: { images } });
      const queueId = queued.state.queued[0].id;
      await expect(host.steerMessage(sessionId, queueId)).resolves.toMatchObject({ steered: false });
      expect(steer).toHaveBeenCalledWith(sessionId, "inspect", undefined, images);
      expect((await host.getGoals(sessionId)).queued[0].messagePayload?.images).toEqual(images);
      steer.mockResolvedValue(true);
      await expect(host.steerMessage(sessionId, queueId)).resolves.toMatchObject({ steered: true, state: { queued: [] } });
    } finally { await host.stop(); }
  });

  it("forwards queued files to Codex steering and preserves them if the turn cannot accept them", async () => {
    const runtime = Object.assign(new FakeNativeRuntime(), { assertPromptFileAttachments: vi.fn() });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    const attachments = [{ name: "test.csv", mimeType: "text/csv", data: "YQ==" }];
    const steer = vi.spyOn(runtime, "steer").mockResolvedValue(false);
    try {
      await host.startRun(sessionId, "current");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const queued = await host.enqueueMessage(sessionId, {
        sourceMessageId: "file-steer", content: "inspect", messagePayload: { runOptions: { attachments } },
      });
      const queueId = queued.state.queued[0].id;
      await expect(host.steerMessage(sessionId, queueId)).resolves.toMatchObject({ steered: false });
      expect(steer).toHaveBeenCalledWith(sessionId, "inspect", undefined, undefined, attachments);
      expect((await host.getGoals(sessionId)).queued[0].messagePayload?.runOptions?.attachments).toEqual(attachments);
      steer.mockResolvedValue(true);
      await expect(host.steerMessage(sessionId, queueId)).resolves.toMatchObject({ steered: true, state: { queued: [] } });
    } finally { await host.stop(); }
  });

  it("passes the ZCode queue identity through and completes the receipt only after native admission", async () => {
    const id = encodeUnifiedSessionId("zcode", "sess-guide");
    const runtime = new FakeNativeRuntime();
    const originalGet = runtime.get;
    runtime.get = async () => ({ ...await originalGet(), id, agentType: "zcode", nativeSessionId: "sess-guide" });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(id, "current");
      await waitFor(() => expect(host.snapshot(id).events).toHaveLength(1));
      const queued = await host.enqueueMessage(id, { sourceMessageId: "zcode-source", content: "guide this" });
      const messageId = queued.state.queued[0].id;
      let accept!: (value: boolean) => void;
      const steer = vi.spyOn(runtime, "steer").mockImplementation(() => new Promise(resolve => { accept = resolve; }));
      const operation = host.steerMessage(id, messageId);
      await waitFor(() => expect(steer).toHaveBeenCalledWith(id, "guide this", messageId));
      expect((await host.getGoals(id)).queued).toHaveLength(1);
      accept(true);
      await expect(operation).resolves.toMatchObject({ steered: true, state: { queued: [], history: [expect.objectContaining({ id: messageId, status: "completed", lastReason: "steered" })] } });
      await expect(host.steerMessage(id, messageId)).resolves.toMatchObject({ steered: true });
      expect(steer).toHaveBeenCalledTimes(1);
    } finally { await host.stop(); }
  });

  it("keeps ZCode image messages intact instead of silently steering only their text", async () => {
    const id = encodeUnifiedSessionId("zcode", "sess-guide");
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(id, "current");
      await waitFor(() => expect(host.snapshot(id).events).toHaveLength(1));
      const queued = await host.enqueueMessage(id, { sourceMessageId: "zcode-image", content: "see image", messagePayload: { images: ["data:image/png;base64,AAAA"] } });
      const messageId = queued.state.queued[0].id;
      await expect(host.steerMessage(id, messageId)).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
      expect((await host.getGoals(id)).queued).toEqual([expect.objectContaining({ id: messageId, messagePayload: { images: ["data:image/png;base64,AAAA"] } })]);
      expect(runtime.steeredInputs).toEqual([]);
    } finally { await host.stop(); }
  });

  it("preserves queued steering on a transport failure and consumes it after retry succeeds", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "current");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const queued = await host.enqueueMessage(sessionId, { sourceMessageId: "retry-steering", content: "retry this" });
      const messageId = queued.state.queued[0].id;
      vi.spyOn(runtime, "steer").mockRejectedValueOnce(new Error("native admission failed"));
      await expect(host.steerMessage(sessionId, messageId)).rejects.toThrow("native admission failed");
      expect((await host.getGoals(sessionId)).queued).toEqual([
        expect.objectContaining({ id: messageId, objective: "retry this" }),
      ]);
      await expect(host.steerMessage(sessionId, messageId)).resolves.toMatchObject({ steered: true, state: { queued: [] } });
      expect(runtime.steeredInputs).toEqual([{ id: sessionId, input: "retry this" }]);
    } finally { await host.stop(); }
  });

  it("recovers a persisted active goal when a replacement broker starts", async () => {
    const path = await directory();
    const priorRuntime = new FakeNativeRuntime();
    const priorHost = new NativeRuntimeBrokerHost(path, priorRuntime as unknown as UnifiedSessionService);
    const replacementRuntime = new FakeNativeRuntime();
    const replacementHost = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService);
    try {
      await priorHost.enqueueGoal(sessionId, "survive restart", "message-restart", "desktop");
      await waitFor(() => expect(priorRuntime.runOptions).toHaveLength(1));

      await replacementHost.start();

      await waitFor(() => expect(replacementRuntime.runOptions).toHaveLength(1));
      expect(replacementRuntime.runOptions[0].goal).toMatchObject({ objective: "survive restart" });
      expect((await replacementHost.getGoals(sessionId, "desktop")).active?.objective).toBe("survive restart");
    } finally {
      await priorHost.stop();
      await replacementHost.stop();
    }
  });

  it("resumes an unclaimed queued message after broker restart", async () => {
    const path = await directory();
    const priorRuntime = new FakeNativeRuntime();
    const priorHost = new NativeRuntimeBrokerHost(path, priorRuntime as unknown as UnifiedSessionService);
    const replacementRuntime = new FakeNativeRuntime();
    const replacementHost = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService);
    try {
      await priorHost.startRun(sessionId, "interrupted current run");
      await waitFor(() => expect(priorRuntime.runInputs).toHaveLength(1));
      await priorHost.enqueueMessage(sessionId, {
        sourceMessageId: "chat-restart",
        content: "survive restart",
      });

      await replacementHost.start();

      await waitFor(() => expect(replacementRuntime.runInputs).toHaveLength(1));
      expect(replacementRuntime.runInputs[0].input).toBe("survive restart");
      expect(replacementRuntime.runOptions[0].goal).toBeUndefined();
    } finally {
      await priorHost.stop();
      await replacementHost.stop();
    }
  });

  it("does not replay a queued message that was already admitted before restart", async () => {
    const path = await directory();
    const priorRuntime = new FakeNativeRuntime();
    const priorHost = new NativeRuntimeBrokerHost(path, priorRuntime as unknown as UnifiedSessionService);
    const replacementRuntime = new FakeNativeRuntime();
    const replacementHost = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService);
    try {
      await priorHost.enqueueMessage(sessionId, {
        sourceMessageId: "chat-admitted",
        content: "do not replay",
      });
      await waitFor(() => expect(priorRuntime.runInputs).toHaveLength(1));

      await replacementHost.start();

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(replacementRuntime.runInputs).toHaveLength(0);
      expect(await replacementHost.getGoals(sessionId)).toEqual({ active: null, queued: [], history: [] });
    } finally {
      await priorHost.stop();
      await replacementHost.stop();
    }
  });

  it("replays native subagent activity snapshots without changing nested messages", async () => {
    const runtime = new FakeNativeRuntime();
    const activity = {
      taskId: "task-1",
      parentToolCallId: "agent-tool",
      agentName: "Explore",
      description: "Inspect",
      status: "running" as const,
      messages: [
        { role: "assistant" as const, content: "Reading", toolCalls: [{ id: "read-1", name: "Read", arguments: {} }] },
        { role: "tool" as const, content: "source", toolCallId: "read-1" },
      ],
    };
    runtime.eventsBeforeApproval = [{ type: "native_subagent_update", activity }];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "delegate");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(2));

      expect(host.snapshot(sessionId).events[0].event).toEqual({
        type: "native_subagent_update",
        activity,
      });
    } finally {
      await host.stop();
    }
  });

  it("projects reasoning summaries while keeping runtime progress event-only", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.eventsBeforeApproval = [
      { type: "reasoning_summary_delta", itemId: "reasoning-1", sectionIndex: 0, delta: "Inspect " },
      { type: "reasoning_summary_delta", itemId: "reasoning-1", sectionIndex: 0, delta: "files" },
      { type: "runtime_progress", progressId: "thinking", phase: "thinking", label: "正在思考" },
    ];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "inspect");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(4));

      const detail = await host.get(sessionId);
      expect(detail.messages.flatMap((message) => message.presentation?.reasoning ?? [])).toEqual([
        { itemId: "reasoning-1", sectionIndex: 0, text: "Inspect files" },
      ]);
      expect(detail.messages.some((message) => message.content.includes("正在思考"))).toBe(false);
      expect(reduceRuntimeProgress(detail.events)).toEqual([
        { progressId: "thinking", phase: "thinking", label: "正在思考" },
      ]);

      const question = detail.events.find((event) => event.type === "ask_user");
      await host.answerQuestion(question?.type === "ask_user" ? question.questionId : "", { answer: "允许一次" });
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true));
      expect(reduceRuntimeProgress((await host.get(sessionId)).events)).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  it("does not duplicate a retained reasoning delta after native history catches up", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.messages = [{
      role: "assistant",
      content: "",
      presentation: {
        reasoning: [{ itemId: "reasoning-1", sectionIndex: 0, text: "Inspect files" }],
      },
    }];
    runtime.eventsBeforeApproval = [
      { type: "reasoning_summary_delta", itemId: "reasoning-1", sectionIndex: 0, delta: "Inspect files" },
    ];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "inspect");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(2));
      const reasoning = (await host.get(sessionId)).messages.flatMap(
        (message) => message.presentation?.reasoning ?? [],
      );
      expect(reasoning).toEqual([
        { itemId: "reasoning-1", sectionIndex: 0, text: "Inspect files" },
      ]);
    } finally {
      await host.stop();
    }
  });

  it("deduplicates retained text and tools across split native assistant items", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.messages = [
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "shell", arguments: {} }] },
      { role: "assistant", content: "Done" },
    ];
    runtime.eventsBeforeApproval = [
      { type: "tool_call", toolCall: { id: "call-1", name: "shell", arguments: {} } },
      { type: "text_chunk", text: "Done" },
    ];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "run");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(3));
      const assistants = (await host.get(sessionId)).messages.filter((message) => message.role === "assistant");
      expect(assistants).toHaveLength(2);
      expect(assistants.filter((message) => message.content === "Done")).toHaveLength(1);
      expect(assistants.flatMap((message) => message.toolCalls ?? []).filter((tool) => tool.id === "call-1")).toHaveLength(1);
    } finally {
      await host.stop();
    }
  });

  it("deduplicates retained text aggregated across consecutive native assistant messages", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.messages = [
      { role: "user", content: "run" },
      { role: "assistant", content: "First update. " },
      { role: "assistant", content: "Second update." },
    ];
    runtime.eventsBeforeApproval = [
      { type: "text_chunk", text: "First update. " },
      { type: "text_chunk", text: "Second update." },
    ];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "run");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(3));

      const assistants = (await host.get(sessionId)).messages.filter((message) => message.role === "assistant");
      expect(assistants.map((message) => message.content)).toEqual([
        "First update. ",
        "Second update.",
      ]);
    } finally {
      await host.stop();
    }
  });

  it("keeps the unpersisted suffix of retained text after a split native prefix", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.messages = [
      { role: "user", content: "run" },
      { role: "assistant", content: "First update. " },
      { role: "assistant", content: "Second update." },
    ];
    runtime.eventsBeforeApproval = [
      { type: "text_chunk", text: "First update. " },
      { type: "text_chunk", text: "Second update." },
      { type: "text_chunk", text: " Still live." },
    ];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "run");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(4));

      const assistants = (await host.get(sessionId)).messages.filter((message) => message.role === "assistant");
      expect(assistants.map((message) => message.content)).toEqual([
        "First update. ",
        "Second update.",
        " Still live.",
      ]);
    } finally {
      await host.stop();
    }
  });

  it("deduplicates a retained run after a later user message reaches native history", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.messages = [
      { role: "user", content: "run" },
      { role: "assistant", content: "First update. " },
      { role: "assistant", content: "Second update." },
      { role: "user", content: "later input" },
    ];
    runtime.eventsBeforeApproval = [
      { type: "text_chunk", text: "First update. " },
      { type: "text_chunk", text: "Second update." },
    ];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "run");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(3));

      const detail = await host.get(sessionId);
      expect(detail.messages.filter((message) => message.role === "user")).toEqual(runtime.messages.filter(
        (message) => message.role === "user",
      ));
      expect(detail.messages.filter((message) => message.role === "assistant").map(
        (message) => message.content,
      )).toEqual(["First update. ", "Second update."]);
    } finally {
      await host.stop();
    }
  });

  it("refreshes latest pages while reusing the warmed detail for index and cursor reads", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.messages = [
      { role: "user", content: "older" },
      { role: "assistant", content: "older answer" },
      { role: "user", content: "latest" },
      { role: "assistant", content: "latest answer" },
    ];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const latest = await host.get(sessionId, { limit: 2 });
      await host.getQueryIndex(sessionId);
      await host.get(sessionId, { limit: 2 });
      await host.get(sessionId, {
        before: latest.history?.olderCursor ?? undefined,
        limit: 2,
      });

      expect(runtime.getUnpaginatedCachePreferences).toEqual([false, true, false, true]);
    } finally {
      await host.stop();
    }
  });

  it("deduplicates the active projection before splitting native history into pages", async () => {
    const runtime = new FakeNativeRuntime();
    const turnResponses = [
      ...Array.from({ length: 53 }, (_, index) => `Update ${index + 1}`),
      "Final response",
    ];
    runtime.messages = [
      { role: "user", content: "older input" },
      { role: "assistant", content: "Older response" },
      { role: "user", content: "long-running goal" },
      ...turnResponses.map((content) => ({
        role: "assistant" as const,
        content,
      })),
    ];
    runtime.eventsBeforeApproval = turnResponses.map((text) => ({ type: "text_chunk" as const, text }));
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "long-running goal");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(55));

      const latest = await host.get(sessionId, { limit: 50 });
      const oldest = await host.get(sessionId, { before: latest.history?.nextCursor ?? undefined, limit: 50 });
      const combined = [...oldest.messages, ...latest.messages];

      expect(latest.messages[0]).toMatchObject({ role: "user", content: "long-running goal" });
      expect(latest.history).toMatchObject({ nextCursor: "history.v1.2", pageSize: 55 });
      expect(oldest.messages.map(({ role, content }) => ({ role, content }))).toEqual([
        { role: "user", content: "older input" },
        { role: "assistant", content: "Older response" },
      ]);
      expect(combined.filter((message) => message.role === "user").map(({ role, content }) => ({ role, content }))).toEqual([
        { role: "user", content: "older input" },
        { role: "user", content: "long-running goal" },
      ]);
      expect(combined.filter((message) => message.name?.startsWith("__native_run:"))).toEqual([]);
      expect(combined.filter((message) => message.role === "assistant" && message.content === "Final response")).toHaveLength(1);
    } finally {
      await host.stop();
    }
  });

  it("defaults policy to full access, snapshots a pending approval, and claims it once", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      expect(host.setPermissionMode(sessionId, "full-access").permissionMode).toBe("full-access");
      const started = await host.startRun(sessionId, "make a change");
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toHaveLength(1);
      });

      const snapshot = host.snapshot(sessionId);
      const question = snapshot.events[0].event;
      expect(question).toMatchObject({ type: "ask_user", questionId: `native:${started.runId}:approval-1` });
      expect(runtime.runOptions[0]?.permissionMode).toBe("full-access");

      await expect(host.answerQuestion(question.type === "ask_user" ? question.questionId : "", { answer: "允许一次" })).resolves.toBe(true);
      await expect(host.answerQuestion(question.type === "ask_user" ? question.questionId : "", { answer: "允许一次" })).resolves.toBe(false);
      await waitFor(() => {
        expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true);
      });
      expect(runtime.answers).toHaveLength(1);
    } finally {
      await host.stop();
    }
  });

  it("rejects duplicate admission without replacing the first live projection", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const first = await host.startRun(sessionId, "first input");
      await waitFor(() => expect(host.snapshot(sessionId).runId).toBe(first.runId));

      await expect(host.startRun(sessionId, "second input")).rejects.toMatchObject({ code: "SESSION_ALREADY_RUNNING" });
      const detail = await host.get(sessionId);
      expect(detail.messages.some((message) => message.role === "user" && message.content === "first input")).toBe(true);
      expect(detail.messages.some((message) => message.content === "second input")).toBe(false);
    } finally {
      await host.stop();
    }
  });

  it("keeps a queued message pending while a restarted Codex turn is still running", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.status = "running";
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const queued = await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-after-restart",
        content: "start after native idle",
        messagePayload: { images: ["data:image/png;base64,AAAA"], agentName: "reviewer" },
      });

      expect(queued.started).toBeUndefined();
      expect(queued.state.active).toBeNull();
      expect(queued.state.queued).toEqual([expect.objectContaining({
        kind: "message", status: "queued", sourceMessageId: "chat-after-restart",
        objective: "start after native idle",
        messagePayload: { images: ["data:image/png;base64,AAAA"], agentName: "reviewer" },
      })]);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await host.getGoals(sessionId)).toMatchObject({
          active: null,
          queued: [expect.objectContaining({ id: queued.state.queued[0].id, status: "queued" })],
        });
      }
      expect(runtime.runInputs).toEqual([]);

      runtime.status = "idle";
      runtime.immediateTerminal = true;
      await host.getGoals(sessionId);
      await waitFor(() => expect(runtime.runInputs).toHaveLength(1));
      expect(runtime.runInputs[0].input).toBe("start after native idle");
      expect(runtime.runInputs[0].images).toEqual(["data:image/png;base64,AAAA"]);
    } finally {
      await host.stop();
    }
  });

  it("inspects a pending message over the socket without starting it and identifies its later run", async () => {
    const runtime = new FakeNativeRuntime(); runtime.status = "running";
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: path });
      const queued = await client.enqueueMessage(sessionId, { sourceMessageId: "supervision:original-action", content: "核对后继续" });
      expect(queued.started).toBeUndefined();
      await expect(client.messageSnapshot(sessionId, "supervision:original-action")).resolves.toMatchObject({
        item: { status: "queued", sourceMessageId: "supervision:original-action" }, runId: null,
      });
      runtime.status = "idle";
      expect(await client.getGoals(sessionId, "web", false)).toMatchObject({
        active: null, queued: [expect.objectContaining({ id: queued.state.queued[0].id })],
      });
      expect(runtime.runInputs).toHaveLength(0);
      expect((await client.snapshot(sessionId)).runId).toBeNull();
      await client.getGoals(sessionId);
      await waitFor(() => expect(runtime.runInputs).toHaveLength(1));
      expect(await client.snapshot(sessionId)).toMatchObject({ runId: expect.any(String), queueItemId: queued.state.queued[0].id });
    } finally { await host.stop(); }
  });

  it("waits for interrupted adapter cleanup before admitting the next run", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.rejectOverlappingRuns = true;
    runtime.terminalEvent = {
      type: "error",
      code: "NATIVE_PROTOCOL_ERROR",
      message: "Codex turn was interrupted.",
    };
    let releaseCleanup: () => void = () => undefined;
    runtime.cleanupAfterTerminal = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "first input");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      await host.abort(sessionId);
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toEqual(expect.arrayContaining([
          expect.objectContaining({ event: expect.objectContaining({ type: "error" }) }),
        ]));
      });

      let secondSettled = false;
      const second = host.startRun(sessionId, "second input").then((started) => {
        secondSettled = true;
        return started;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(secondSettled).toBe(false);
      expect(runtime.runOptions).toHaveLength(1);

      releaseCleanup();
      await expect(second).resolves.toMatchObject({ runId: expect.any(String) });
      await waitFor(() => expect(runtime.runOptions).toHaveLength(2));
      await expect(host.get(sessionId)).resolves.toMatchObject({
        occupancy: "owned-by-customer-agent",
        canResume: true,
      });
    } finally {
      releaseCleanup();
      await host.stop();
    }
  });

  it("promotes a queued message after interrupted adapter cleanup", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.rejectOverlappingRuns = true;
    runtime.terminalEvent = {
      type: "error",
      code: "NATIVE_PROTOCOL_ERROR",
      message: "Codex turn was interrupted.",
    };
    let releaseCleanup: () => void = () => undefined;
    runtime.cleanupAfterTerminal = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "first input");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      await host.abort(sessionId);
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toEqual(expect.arrayContaining([
          expect.objectContaining({ event: expect.objectContaining({ type: "error" }) }),
        ]));
      });

      let enqueueSettled = false;
      const queued = host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-after-interrupt",
        content: "queued after interrupt",
      }).then((result) => {
        enqueueSettled = true;
        return result;
      });
      await expect(host.get(sessionId)).resolves.toMatchObject({
        goalState: {
          active: expect.objectContaining({
            kind: "message",
            objective: "queued after interrupt",
          }),
        },
      });

      let goalsSettled = false;
      const goals = host.getGoals(sessionId).then((state) => {
        goalsSettled = true;
        return state;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(enqueueSettled).toBe(false);
      expect(goalsSettled).toBe(false);
      expect(runtime.runInputs).toHaveLength(1);

      releaseCleanup();
      await expect(queued).resolves.toMatchObject({
        state: {
          active: expect.objectContaining({ kind: "message", objective: "queued after interrupt" }),
          queued: [],
        },
      });
      await expect(goals).resolves.toMatchObject({
        active: expect.objectContaining({ kind: "message", objective: "queued after interrupt" }),
        queued: [],
      });
      await waitFor(() => expect(runtime.runInputs).toHaveLength(2));
      expect(runtime.runInputs[1].input).toBe("queued after interrupt");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(runtime.runInputs).toHaveLength(2);
    } finally {
      releaseCleanup();
      await host.stop();
    }
  });

  it("keeps queued messages paused after Codex cancellation confirmation times out", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.terminalEvent = {
      type: "error",
      code: "CANCEL_CONFIRMATION_TIMEOUT",
      message: "停止确认超时；Codex 可能仍在结束当前任务。请重试停止或释放会话。",
    };
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-first-timeout",
        content: "first input",
      });
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-after-timeout",
        content: "wait until Codex is idle",
      });

      runtime.status = "running";
      await host.abort(sessionId);
      await waitFor(() => expect(host.snapshot(sessionId).controller).toBeNull());
      expect(runtime.runInputs).toHaveLength(1);
      runtime.getFailuresRemaining = 1;
      await expect(host.getGoals(sessionId)).resolves.toMatchObject({
        active: null,
        queued: [expect.objectContaining({
          kind: "message",
          objective: "wait until Codex is idle",
        })],
      });
      await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-still-stopping",
        content: "keep this queued too",
      });
      expect(runtime.runInputs).toHaveLength(1);

      runtime.status = "idle";
      runtime.immediateTerminal = true;
      runtime.terminalEvent = { type: "done", finalText: "resumed" };
      await host.enqueueMessage(sessionId, {
        sourceMessageId: "chat-after-idle",
        content: "resume queue",
      });
      await waitFor(() => expect(runtime.runInputs).toHaveLength(2));
      expect(runtime.runInputs[1].input).toBe("wait until Codex is idle");
    } finally {
      await host.stop();
    }
  });

  it("leaves a message recoverable when shutdown interrupts native admission", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    let release!: () => void;
    runtime.getBarrier = new Promise<void>(resolve => { release = resolve; });
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const pending = host.enqueueMessage(sessionId, {
      sourceMessageId: "pending-during-shutdown",
      content: "resume after shutdown",
    });
    try {
      await waitFor(() => expect(runtime.getCalls).toBe(1));
    } finally {
      await host.stop();
      release();
    }
    expect((await pending).started).toBeUndefined();
    expect(runtime.runInputs).toHaveLength(0);

    const next = new FakeNativeRuntime();
    const replacement = new NativeRuntimeBrokerHost(path, next as unknown as UnifiedSessionService);
    try {
      await replacement.start();
      await waitFor(() => expect(next.runInputs.map(run => run.input)).toEqual(["resume after shutdown"]));
    } finally {
      await replacement.stop();
    }
  });

  it("shares admission when queue reconciliation starts the same message concurrently", async () => {
    const runtime = new FakeNativeRuntime();
    let releaseGet: () => void = () => undefined;
    runtime.getBarrier = new Promise<void>((resolve) => { releaseGet = resolve; });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const queued = host.enqueueMessage(sessionId, {
        sourceMessageId: "single-flight-message",
        content: "start exactly once",
      });
      await waitFor(() => expect(runtime.getCalls).toBe(1));

      const goals = host.getGoals(sessionId);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const getCallsBeforeRelease = runtime.getCalls;
      releaseGet();
      await expect(queued).resolves.toMatchObject({
        state: {
          active: expect.objectContaining({ objective: "start exactly once" }),
          queued: [],
          history: [],
        },
        started: expect.objectContaining({ runId: expect.any(String) }),
      });
      await expect(goals).resolves.toMatchObject({
        active: expect.objectContaining({ objective: "start exactly once" }),
        queued: [],
        history: [],
      });
      expect(getCallsBeforeRelease).toBe(1);
      expect(runtime.runInputs.map(({ input }) => input)).toEqual(["start exactly once"]);

      await host.abort(sessionId);
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toEqual(expect.arrayContaining([
          expect.objectContaining({ event: expect.objectContaining({ type: "done" }) }),
        ]));
      });
      await expect(host.getGoals(sessionId)).resolves.toMatchObject({
        active: null,
        queued: [],
        history: [],
      });
    } finally {
      releaseGet();
      await host.stop();
    }
  });

  it("starts a newly promoted item after the prior admission genuinely fails", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.getFailuresRemaining = 1;
    let releaseGet: () => void = () => undefined;
    runtime.getBarrier = new Promise<void>((resolve) => { releaseGet = resolve; });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const first = host.enqueueGoal(sessionId, "first admission fails");
      await waitFor(() => expect(runtime.getCalls).toBe(1));
      await expect(host.enqueueGoal(sessionId, "second admission starts")).resolves.toMatchObject({
        state: {
          active: expect.objectContaining({ objective: "first admission fails" }),
          queued: [expect.objectContaining({ objective: "second admission starts" })],
        },
      });

      releaseGet();
      await first;
      await waitFor(() => {
        expect(runtime.getCalls).toBe(2);
        expect(runtime.runInputs.map(({ input }) => input)).toEqual(["second admission starts"]);
      });
      await expect(host.getGoals(sessionId)).resolves.toMatchObject({
        active: expect.objectContaining({ objective: "second admission starts" }),
        queued: [],
        history: [expect.objectContaining({ objective: "first admission fails", status: "failed" })],
      });

      await host.abort(sessionId);
      let finalState = await host.getGoals(sessionId);
      for (let attempt = 0; attempt < 80 && finalState.active; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        finalState = await host.getGoals(sessionId);
      }
      expect(finalState).toMatchObject({
        active: null,
        queued: [],
        history: [
          expect.objectContaining({ objective: "first admission fails", status: "failed" }),
          expect.objectContaining({ objective: "second admission starts", status: "completed" }),
        ],
      });
    } finally {
      releaseGet();
      await host.stop();
    }
  });

  it("persists a policy change for the next run without changing an admitted run snapshot", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      host.setPermissionMode(sessionId, "auto-approval");
      await host.startRun(sessionId, "first policy snapshot");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      expect(runtime.runOptions[0]?.permissionMode).toBe("auto-approval");

      host.setPermissionMode(sessionId, "full-access");
      const question = host.snapshot(sessionId).events[0].event;
      if (question.type !== "ask_user") throw new Error("Expected approval request");
      await host.answerQuestion(question.questionId, { answer: "允许一次" });
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true));

      await host.startRun(sessionId, "second policy snapshot");
      await waitFor(() => expect(runtime.runOptions).toHaveLength(2));
      expect(runtime.runOptions[1]?.permissionMode).toBe("full-access");
    } finally {
      await host.stop();
    }
  });

  it("interrupts only the affected run when its claimed approval has expired", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.answerResult = false;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "requires approval");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const question = host.snapshot(sessionId).events[0].event;
      expect(question.type).toBe("ask_user");
      if (question.type !== "ask_user") throw new Error("Expected approval request");

      await expect(host.answerQuestion(question.questionId, { answer: "允许一次" })).rejects.toMatchObject({
        code: "APPROVAL_EXPIRED",
      });
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toEqual(expect.arrayContaining([
          expect.objectContaining({ event: expect.objectContaining({ type: "error", code: "APPROVAL_EXPIRED" }) }),
        ]));
      });
      expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "ask_user")).toBe(false);
      expect((await host.get(sessionId)).occupancy).toBe("available");
    } finally {
      await host.stop();
    }
  });

  it("retains a confirmed external owner when an adapter emits an occupied terminal error", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.runFailure = {
      type: "error",
      code: "SESSION_OCCUPIED",
      message: "Codex session is open in another client",
    };
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "resume");
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toEqual(expect.arrayContaining([
          expect.objectContaining({ event: expect.objectContaining({ code: "SESSION_OCCUPIED" }) }),
        ]));
      });

      const [summary] = await host.list();
      expect(summary).toMatchObject({
        occupancy: "owned-externally",
        canResume: false,
      });
      // The occupied turn is surfaced for manual recovery, never auto-forked.
      expect(runtime.forkCalls).toBe(0);
    } finally {
      await host.stop();
    }
  });

  it("attempts takeover of an occupied codex session and clears the lock when it succeeds", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.occupancy = "owned-externally";
    runtime.status = "running";
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      // The stale owned-externally marker must not refuse admission; the
      // attempted takeover decides.
      await expect(host.startRun(sessionId, "接管试试")).resolves.toBeTruthy();
      await waitFor(() => {
        expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true);
      });
      expect(runtime.runInputs).toHaveLength(1);
      // finalizeRun releases the lock inside the terminal append, so the next
      // discovery keeps the session available despite the stale marker.
      expect((await host.list())[0].occupancy).toBe("available");
    } finally {
      await host.stop();
    }
  });

  it("surfaces a failed codex takeover as an occupied terminal without auto-forking", async () => {
    const runtime = new FakeNativeRuntime();
    runtime.messages = [
      { role: "user", content: "previous question" },
      { role: "assistant", content: "previous answer" },
    ];
    runtime.throwSessionOccupiedOn.add(sessionId);
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "接管失败走手工副本");
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            event: expect.objectContaining({ type: "error", code: "SESSION_OCCUPIED" }),
          }),
        ]));
      });
      // No automatic copy: the UI offers the manual "以副本继续" action instead.
      expect(runtime.forkCalls).toBe(0);
      // The failed takeover leaves an authoritative external lock on the source.
      const [source] = await host.list();
      expect(source.occupancy).toBe("owned-externally");
      // A rejected turn never reached Codex and must not appear as an
      // unanswered user message while the terminal run is retained.
      expect((await host.get(sessionId)).messages).toEqual(runtime.messages);
    } finally {
      await host.stop();
    }
  });

  it("restores an async question after failed steering without interrupting its run", async () => {
    const runtime = new FakeNativeRuntime();
    (runtime as unknown as Record<string, unknown>).getPagedDetail = async () => ({
      ...summary(), messages: [], events: [],
      history: { delivery: "core", newerCursor: null, totalItems: 0, pageSize: 0 },
    });
    runtime.answerError = new RuntimeSessionError("Temporary disconnect", "QUESTION_ANSWER_FAILED");
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "async question");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const question = host.snapshot(sessionId).events[0].event;
      if (question.type !== "ask_user") throw new Error("Expected question");
      await expect(host.answerQuestion(question.questionId, { answer: "recommended" }))
        .rejects.toMatchObject({ code: "QUESTION_ANSWER_FAILED" });
      const restored = await host.get(sessionId, { view: "core" });
      expect(restored.events.some((event) => event.type === "ask_user" && event.questionId === question.questionId)).toBe(true);
      expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "error")).toBe(false);
      runtime.answerError = null;
      await expect(host.answerQuestion(question.questionId, { answer: "recommended" })).resolves.toBe(true);
      expect(runtime.runInputs).toHaveLength(1);
    } finally { await host.stop(); }
  });

  it("resets a subscriber cursor when the same session starts a later run", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const first = await host.startRun(sessionId, "first");
      await waitFor(() => expect(host.snapshot(sessionId).events).toHaveLength(1));
      const initial = host.snapshot(sessionId);
      const received: Array<{ runId: string; sequence: number; event: AgentEvent }> = [];
      const unsubscribe = host.subscribe(sessionId, initial.snapshotRevision, (event) => received.push(event));
      const question = initial.events[0].event;
      if (question.type !== "ask_user") throw new Error("Expected approval request");

      await host.answerQuestion(question.questionId, { answer: "允许一次" });
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true));
      const second = await host.startRun(sessionId, "second");
      await waitFor(() => {
        expect(received).toEqual(expect.arrayContaining([
          expect.objectContaining({
            runId: second.runId,
            sequence: 1,
            event: expect.objectContaining({ type: "ask_user" }),
          }),
        ]));
      });
      expect(received.some((event) => event.runId === first.runId && event.sequence > initial.snapshotRevision)).toBe(true);
      unsubscribe();
    } finally {
      await host.stop();
    }
  });

  it("converts stale active rows to a terminal interruption after a new host owns the socket", async () => {
    const path = await directory();
    const firstRuntime = new FakeNativeRuntime();
    const priorHost = new NativeRuntimeBrokerHost(path, firstRuntime as unknown as UnifiedSessionService);
    const replacementRuntime = new FakeNativeRuntime();
    const replacementHost = new NativeRuntimeBrokerHost(path, replacementRuntime as unknown as UnifiedSessionService);
    try {
      await priorHost.startRun(sessionId, "before restart");
      await waitFor(() => expect(priorHost.snapshot(sessionId).events).toHaveLength(1));

      await replacementHost.start();
      const snapshot = replacementHost.snapshot(sessionId);
      expect(snapshot.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: expect.objectContaining({ type: "error", code: "NATIVE_PROTOCOL_ERROR" }) }),
      ]));
      await expect(replacementHost.startRun(sessionId, "after restart")).resolves.toMatchObject({ runId: expect.any(String) });
    } finally {
      await priorHost.stop();
      await replacementHost.stop();
    }
  });

  it("carries the selected fork boundary across the socket and preserves ordinary forks", async () => {
    const runtime = new FakeNativeRuntime();
    const fork = vi.fn(async () => summary());
    runtime.fork = fork;
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.fork(sessionId, { turnId: "turn-2" });
      expect(fork).toHaveBeenLastCalledWith(sessionId, { turnId: "turn-2" });
      await client.fork(sessionId);
      expect(fork).toHaveBeenLastCalledWith(sessionId);
    } finally {
      await host.stop();
    }
  });

  it.each(["zcode", "qoder", "deepseek-harness", "workbuddy", "copilot"] as const)(
    "forks a completed %s turn with a durable scoped transcript and first-run context",
    async (agentType) => {
      const id = encodeUnifiedSessionId(agentType, "source");
      const childId = encodeUnifiedSessionId(agentType, "child");
      const source = { ...summary(), agentType, id, nativeSessionId: "source" };
      const target = { ...source, id: childId, nativeSessionId: "child" };
      const runtime = new FakeNativeRuntime();
      runtime.create = vi.fn(async () => target);
      const livePoint = { messageId: "native-first-answer" };
      runtime.getUnpaginated = async (sessionId) => sessionId === id
        ? { ...source, events: [], messages: [
          { role: "user", content: "keep the first request" },
          { role: "assistant", content: "keep the first answer", historyId: livePoint.messageId },
          { role: "user", content: "exclude the next request" },
          { role: "assistant", content: "exclude the next answer" },
        ] }
        : { ...target, events: [], messages: [] };
      runtime.getRunSummary = sessionId => runtime.getUnpaginated(sessionId);
      const path = await directory();
      let host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
      await host.start();
      try {
        const client = new NativeRuntimeBrokerClient({ directory: path });
        const detail = await client.get(id, { limit: 20 });
        const answer = detail.messages.find(message => message.content === "keep the first answer");
        const point = answer?.presentation?.forkPoint;
        expect(point).toHaveProperty("messageId");
        if (agentType === "zcode") {
          expect(point).toEqual(livePoint);
          expect(answer?.historyId).toMatch(/^history-message\./);
        }
        await expect(client.fork(id, { messageId: "stale" })).rejects.toMatchObject({ code: "INVALID_SESSION_ID" });
        expect(runtime.create).not.toHaveBeenCalled();

        const legacyPoint = { messageId: answer!.historyId! };
        await expect(client.fork(id, agentType === "zcode" ? legacyPoint : point!)).resolves.toMatchObject({ id: childId, agentType });
        expect(runtime.runInputs).toHaveLength(0);
        expect(runtime.forkCalls).toBe(0);
        expect((await client.get(id)).messages).toHaveLength(4);

        await host.stop();
        host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
        await host.start();
        const resumed = new NativeRuntimeBrokerClient({ directory: path });
        const fork = await resumed.get(childId, { limit: 20 });
        expect(fork.messages.map(message => message.content)).toEqual(["keep the first request", "keep the first answer"]);
        runtime.immediateTerminal = true;
        await resumed.startRun(childId, "follow up");
        await waitFor(() => expect(runtime.runInputs).toHaveLength(1));
        const input = runtime.runInputs[0].input;
        expect(input).toContain("keep the first answer");
        expect(input).toContain("follow up");
        expect(input).not.toContain("exclude the next");
      } finally {
        await host.stop();
      }
    },
  );

  it("uses one socket host for a second client instead of starting another runtime", async () => {
    const runtime = new FakeNativeRuntime();
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await expect(client.setPermissionMode(sessionId, "auto-approval")).resolves.toMatchObject({ permissionMode: "auto-approval" });
      await expect(client.startRun(sessionId, "socket input")).resolves.toMatchObject({ permissionMode: "auto-approval" });
      await waitFor(() => expect(runtime.runOptions).toHaveLength(1));
      await expect(client.startRun(sessionId, "duplicate")).rejects.toMatchObject({ code: "SESSION_ALREADY_RUNNING" });
      expect(runtime.runOptions).toHaveLength(1);
    } finally {
      await host.stop();
    }
  });

  it("restores OpenCode native cards through the Broker without a retained run and forwards recoverable answers", async () => {
    const request: OpenCodeQuestionRequest = { id: "frm_1", sessionID: "ses_1", protocol: "form", questions: [] };
    const questionId = openCodeQuestionId(request, 0);
    const id = encodeUnifiedSessionId("opencode", "ses_1");
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...summary(), id, agentType: "opencode", nativeSessionId: "ses_1", messages: [],
      events: [{ type: "ask_user", questionId, question: "选择方案" }] });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: host.directory });
      await expect(client.get(id, { view: "core" })).resolves.toMatchObject({ events: [{ type: "ask_user", questionId }] });
      runtime.answerError = new RuntimeSessionError("temporary failure", "QUESTION_ANSWER_FAILED");
      await expect(client.answerQuestion(questionId, { answer: "A", selectedIndices: [0] })).rejects.toMatchObject({ code: "QUESTION_ANSWER_FAILED" });
      runtime.answerError = null;
      await expect(client.answerQuestion(questionId, { answer: "A", selectedIndices: [0] })).resolves.toBe(true);
    } finally { await host.stop(); }
  });

  it("answers Harness questions owned by Desktop or a completed turn without claiming a Broker run", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: host.directory });
      const questionId = harnessQuestionId({ sessionId: "desktop-native", kind: "question", requestId: "call", itemId: "item" });
      await expect(client.answerQuestion(questionId, { answer: "手机回答", selectedIndices: [0] })).resolves.toBe(true);
      expect(runtime.answers).toContainEqual({ questionId, answer: { answer: "手机回答", selectedIndices: [0] } });
      await expect(client.answerQuestion("native:expired-run:item", { answer: "x" })).resolves.toBe(false);
    } finally { await host.stop(); }
  });

  it("keeps a live native job visible after its owning Harness turn completes", async () => {
    const id = encodeUnifiedSessionId("deepseek-harness", "job-session");
    const native = { ...summary(), id, agentType: "deepseek-harness" as const, nativeSessionId: "job-session" };
    const progress: AgentEvent = { type: "runtime_progress", kind: "background-job", progressId: "job-1",
      phase: "tool", label: "Studio", status: "running", output: "Server ready" };
    const runtime = new FakeNativeRuntime();
    runtime.listResult = [native];
    runtime.immediateTerminal = true;
    runtime.get = async () => ({ ...native, messages: [], events: [progress] });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(id, "start studio");
      await waitFor(() => expect(host.snapshot(id).events.some(({ event }) => event.type === "done")).toBe(true));
      const detail = await host.get(id);
      expect(detail.status).toBe("idle");
      expect(reduceRuntimeProgress(detail.events)).toEqual([{ kind: "background-job", progressId: "job-1",
        phase: "tool", label: "Studio", status: "running", output: "Server ready" }]);
    } finally { await host.stop(); }
  });

  it("routes restored Codex question answers without requiring a retained Broker approval", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    const questionId = codexAsyncQuestionId("thread-1", "desktop-question", 0);
    try {
      await expect(host.answerQuestion(questionId, { answer: "B" })).resolves.toBe(true);
      expect(runtime.answers).toEqual([{ questionId, answer: { answer: "B" } }]);
      expect(runtime.runInputs).toEqual([]);
      expect(runtime.forkCalls).toBe(0);
    } finally { await host.stop(); }
  });

  it("keeps native pending Harness questions in history even without a retained Broker run", async () => {
    const id = encodeUnifiedSessionId("deepseek-harness", "desktop-native");
    const questionId = harnessQuestionId({ sessionId: "desktop-native", kind: "question", requestId: "call", itemId: "item" });
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...summary(), id, agentType: "deepseek-harness", nativeSessionId: "desktop-native", messages: [],
      events: [{ type: "ask_user", questionId, question: "选择方案" }] });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await expect(host.get(id)).resolves.toMatchObject({ events: [{ type: "ask_user", questionId }] });
      await expect(host.get(id, { limit: 50 })).resolves.toMatchObject({ events: [{ type: "ask_user", questionId }] });
      await expect(host.get(id, { limit: 1, view: "core" })).resolves.toMatchObject({ events: [{ type: "ask_user", questionId }] });
    } finally { await host.stop(); }
  });

  it("restores only the current Copilot approval on latest pages, including after a retained run", async () => {
    const id = encodeUnifiedSessionId("copilot", "ahp-session:/earth");
    const native = { ...summary(), id, agentType: "copilot" as const, nativeSessionId: "ahp-session:/earth" };
    const runtime = new FakeNativeRuntime();
    let pending: AgentEvent[] = [{ type: "ask_user", questionId: "copilot:cdn", question: "Allow CDN?" }];
    runtime.get = async () => ({ ...native, messages: [
      { role: "user", content: "older", historyId: "old:user" },
      { role: "assistant", content: "older answer", historyId: "old:answer" },
      { role: "user", content: "Earth", historyId: "earth:user" },
    ], events: pending });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      const latest = await host.get(id, { limit: 1 });
      expect(latest.events).toEqual(pending);
      expect((await host.get(id, { limit: 1, view: "core" })).events).toEqual(pending);
      expect(latest.history?.nextCursor).toBeTruthy();
      const older = await host.get(id, { before: latest.history!.nextCursor!, limit: 1 });
      expect(older.events).not.toContainEqual(pending[0]);
      await host.startRun(id, "Earth");
      await waitFor(() => expect(host.snapshot(id).events).toHaveLength(1));
      expect((await host.get(id, { limit: 50 })).events.filter(event => event.type === "ask_user")).toEqual(pending);
      pending = [];
      expect((await host.get(id, { limit: 50 })).events.filter(event => event.type === "ask_user")).toEqual([]);
    } finally { await host.stop(); }
  });

  it("answers a recovered native Copilot card without requiring an active Broker run", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    const questionId = `copilot:${"a".repeat(64)}`;
    try {
      await expect(host.answerQuestion(questionId, { answer: "允许一次", selectedIndices: [0] })).resolves.toBe(true);
      expect(runtime.answers).toEqual([{ questionId, answer: { answer: "允许一次", selectedIndices: [0] } }]);
      await expect(host.answerQuestion("copilot:invalid", { answer: "允许一次" })).resolves.toBe(false);
    } finally { await host.stop(); }
  });

  it("does not label an independently running Copilot turn as failed after a gateway restart", async () => {
    const id = encodeUnifiedSessionId("copilot", "ahp-session:/earth");
    const native = { ...summary(), id, agentType: "copilot" as const, nativeSessionId: "ahp-session:/earth", status: "running" as const };
    const runtime = new FakeNativeRuntime();
    runtime.runFailure = { type: "error", code: "NATIVE_PROTOCOL_ERROR", message: "Native runtime restarted; this turn was interrupted. You can send again." };
    runtime.get = async () => ({ ...native, messages: [
      { role: "user", content: "Earth", historyId: "earth:user" },
      { role: "assistant", content: "Checking", historyId: "earth:text" },
    ], events: [{ type: "ask_user", questionId: `copilot:${"b".repeat(64)}`, question: "Allow?" }] });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(id, "Earth");
      await waitFor(() => expect(host.snapshot(id).events.some(({ event }) => event.type === "error")).toBe(true));
      const detail = await host.get(id);
      expect(detail.status).toBe("running");
      expect(detail.events.map(event => event.type)).toEqual(["ask_user"]);
      expect(detail.messages.some(message => message.presentation?.runResult)).toBe(false);
    } finally { await host.stop(); }
  });

  it.each(["message", "goal", "direct"] as const)("keeps a consumed Copilot %s at its native part on reload", async kind => {
    const id = encodeUnifiedSessionId("copilot", "ahp-session:/steered");
    const runtime = new FakeNativeRuntime();
    runtime.eventsBeforeApproval = [{ type: "text_chunk", text: "before", turnId: "turn", itemId: "one" }];
    runtime.messages = [
      { role: "user", content: "start", historyId: "turn:user" },
      { role: "assistant", content: "before", historyId: "turn:one" },
    ];
    runtime.get = async () => ({ ...summary(), id, agentType: "copilot", messages: runtime.messages, events: [] });
    const path = await directory();
    const create = () => new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const host = create();
    try {
      await host.startRun(id, "start");
      await waitFor(() => expect(host.snapshot(id).events).toHaveLength(2));
      if (kind === "direct") {
        await host.steer(id, "start");
      } else {
        const queued = kind === "message"
          ? await host.enqueueMessage(id, { sourceMessageId: "source", content: "start" })
          : await host.enqueueGoal(id, "start", "source");
        await host.steerMessage(id, queued.state.queued[0].id, kind === "goal" ? "goal" : undefined);
      }
      if (kind === "message") runtime.messages[1].content += "after";
      else runtime.messages.push({ role: "assistant", content: "after", historyId: "turn:two" });
      expect((await host.get(id)).messages.map(m => m.content)).toEqual(["start", "before", "start", "after"]);
    } finally { await host.stop(); }
    const replacement = create();
    try {
      expect((await replacement.get(id, { limit: 1 })).messages.map(m => m.content)).toEqual(["start", "after"]);
    } finally { await replacement.stop(); }
  });

  it("persists only accepted Claude steering UUIDs across broker restarts", async () => {
    const id = encodeUnifiedSessionId("claude-code", "123e4567-e89b-42d3-a456-426614174000");
    const runtime = new FakeNativeRuntime();
    runtime.get = async () => ({ ...summary(), id, agentType: "claude-code", messages: [], events: [] });
    const path = await directory();
    let readIds!: (sessionId: string) => string[];
    const create = () => new NativeRuntimeBrokerHost(path, callbacks => {
      readIds = callbacks.claudeSteeringIds!;
      return runtime as unknown as UnifiedSessionService;
    });
    const host = create();
    const steer = vi.spyOn(runtime, "steer");
    try {
      await host.startRun(id, "start");
      const queued = await host.enqueueMessage(id, { sourceMessageId: "source", content: "start" });
      const queueId = queued.state.queued[0].id;
      runtime.steerResult = false;
      await host.steerMessage(id, queueId);
      expect(readIds(id)).toEqual([]);
      runtime.steerResult = true;
      await host.steerMessage(id, queueId);
      expect(steer).toHaveBeenLastCalledWith(id, "start", queueId);
      await host.steer(id, "direct");
    } finally { await host.stop(); }
    const replacement = create();
    try {
      expect(readIds(id)).toEqual(steer.mock.calls.slice(1).map(args => (args as unknown[])[2]));
      expect(readIds(sessionId)).toEqual([]);
    } finally { await replacement.stop(); }
  });

  it("keeps durable Copilot steering until consumption and restores it once after reload", async () => {
    const id = encodeUnifiedSessionId("copilot", "ahp-session:/earth");
    const native = { ...summary(), id, agentType: "copilot" as const, nativeSessionId: "ahp-session:/earth" };
    const runtime = new FakeNativeRuntime();
    runtime.eventsBeforeApproval = [{ type: "text_chunk", text: "Checking", turnId: "earth-turn", itemId: "text" }];
    runtime.get = async () => ({ ...native, messages: [
      { role: "user", content: "Earth", historyId: "earth-turn:user" },
      { role: "assistant", content: "Checking", historyId: "earth-turn:text" },
    ], events: [] });
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(id, "Earth");
      await waitFor(() => expect(host.snapshot(id).events).toHaveLength(2));
      const queued = await host.enqueueMessage(id, { sourceMessageId: "source-steer", content: "follow up" });
      const queueId = queued.state.queued[0].id;
      let consume!: (value: boolean) => void;
      const steering = vi.spyOn(runtime, "steer").mockImplementation(() => new Promise(resolve => { consume = resolve; }));
      const operation = host.steerMessage(id, queueId);
      await waitFor(() => expect(steering).toHaveBeenCalledWith(id, "follow up", queueId));
      expect((await host.getGoals(id)).queued).toHaveLength(1);
      consume(true);
      await expect(operation).resolves.toMatchObject({ steered: true, state: { queued: [], history: [expect.objectContaining({ status: "completed", lastReason: "steered" })] } });
      expect((await host.get(id)).messages.filter(message => message.content === "follow up")).toEqual([
        expect.objectContaining({ role: "user", historyId: "source-steer" }),
      ]);
    } finally { await host.stop(); }
    const replacement = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      const detail = await replacement.get(id, { limit: 50 });
      expect(detail.messages.map(message => message.content)).toEqual(["Earth", "Checking", "follow up"]);
      expect(detail.messages.filter(message => message.name?.startsWith("__native_steered:") && message.content === "follow up")).toHaveLength(1);
    } finally { await replacement.stop(); }
  });

  it.each(["deepseek-harness", "grok", "agy"] as const)("routes %s permission changes through its native preset", async (agentType) => {
    const id = encodeUnifiedSessionId(agentType, "native-permission");
    const setNativePermissionPreset = vi.fn(async (_id: string, preset: string) => ({
      ...summary(), id, agentType, nativeSessionId: "native-permission",
      nativePermissions: { currentValue: preset, options: [{ value: "read-only", label: "read-only" }] },
    }));
    const runtime = Object.assign(new FakeNativeRuntime(), { setNativePermissionPreset });
    runtime.get = async () => ({ ...summary(), id, agentType, nativeSessionId: "native-permission", messages: [], events: [] });
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.startRun(id, "keep working");
      await expect(client.setNativePermissionPreset(id, "read-only")).resolves.toMatchObject({ nativePermissions: { currentValue: "read-only" } });
      expect(setNativePermissionPreset).toHaveBeenCalledWith(id, "read-only");
      await expect(client.setPermissionMode(id, "full-access")).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    } finally {
      await host.stop();
    }
  });

  it("forwards native goal revisions and conflicts without admitting a broker-owned prompt", async () => {
    const id = encodeUnifiedSessionId("deepseek-harness", "native-goal");
    const goal = { id: "g", revision: 2, objective: "work", phase: "paused" as const, activation: "disarmed" as const, roundsStarted: 1, maxGoalRounds: 3, createdAt: 1, updatedAt: 2 };
    const getNativeGoal = vi.fn(async () => goal);
    const mutateNativeGoal = vi.fn(async (_id: string, mutation: unknown) => {
      if ((mutation as { ref?: { revision: number } }).ref?.revision === 1) throw new RuntimeSessionError("目标已更新", "NATIVE_GOAL_CONFLICT");
      return goal;
    });
    const runtime = Object.assign(new FakeNativeRuntime(), { getNativeGoal, mutateNativeGoal });
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: path });
      expect(await client.getNativeGoal(id)).toEqual(goal);
      expect(await client.mutateNativeGoal(id, { action: "resume", ref: { id: "g", revision: 2 } })).toEqual(goal);
      expect(mutateNativeGoal).toHaveBeenCalledWith(id, { action: "resume", ref: { id: "g", revision: 2 } });
      await expect(client.mutateNativeGoal(id, { action: "pause", ref: { id: "g", revision: 1 } })).rejects.toMatchObject({ code: "NATIVE_GOAL_CONFLICT" });
      expect(runtime.runInputs).toEqual([]);
    } finally { await host.stop(); }
  });

  it("carries progressive history queries and lazy result locators over the socket", async () => {
    const runtime = new FakeNativeRuntime();
    let pagedQuery: unknown;
    (runtime as unknown as Record<string, unknown>).getPagedDetail = async (_id: string, query: unknown) => {
      pagedQuery = query;
      return {
        ...summary(),
        messages: [],
        events: [],
        history: { nextCursor: null, hasMore: false, pageSize: 0, totalItems: 0, revision: "rev-1" },
      };
    };
    const path = await directory();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.start();
    try {
      const client = new NativeRuntimeBrokerClient({ directory: path });
      await client.get(sessionId, { limit: 50, view: "trace", revision: "rev-1", turnId: "turn-1" });
      await expect(client.getSessionToolResult(sessionId, {
        turnId: "turn-1",
        itemId: "call-1",
        revision: "rev-1",
      })).resolves.toMatchObject({ content: "output", byteSize: 6 });

      expect(runtime.toolResultRequests).toEqual([{
        id: sessionId,
        turnId: "turn-1",
        itemId: "call-1",
        revision: "rev-1",
      }]);
      expect(pagedQuery).toEqual({ limit: 50, view: "trace", revision: "rev-1", turnId: "turn-1" });
    } finally {
      await host.stop();
    }
  });

  it("preserves adapter execution status while a different client owns the writer lock", async () => {
    let now = 1_000;
    const runtime = new FakeNativeRuntime();
    runtime.occupancy = "owned-externally";
    const host = new NativeRuntimeBrokerHost(
      await directory(),
      runtime as unknown as UnifiedSessionService,
      () => now,
    );
    try {
      await host.list();
      now += 5_000;
      await expect(host.list()).resolves.toEqual([
        expect.objectContaining({ occupancy: "owned-externally", status: "idle", canResume: false }),
      ]);

      runtime.status = "running";
      await expect(host.get(sessionId)).resolves.toMatchObject({
        occupancy: "owned-externally",
        status: "running",
        canResume: false,
      });
    } finally {
      await host.stop();
    }
  });

  it("projects an admitted broker run as running independently from adapter occupancy", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await expect(host.get(sessionId)).resolves.toMatchObject({
        occupancy: "available",
        status: "idle",
      });

      await host.startRun(sessionId, "run through broker");
      await waitFor(() => expect(runtime.runOptions).toHaveLength(1));
      await expect(host.get(sessionId)).resolves.toMatchObject({
        occupancy: "owned-by-customer-agent",
        status: "running",
        controller: "web",
      });
    } finally {
      await host.stop();
    }
  });

  it("preserves native read-only sessions through list, workspace, detail and admission", async () => {
    const child: UnifiedSessionSummary = { ...summary(), id: encodeUnifiedSessionId("zcode", "child"), agentType: "zcode",
      nativeSessionId: "child", parentSessionId: encodeUnifiedSessionId("zcode", "parent"), readOnly: true, canResume: false };
    const runtime = new FakeNativeRuntime();
    runtime.listResult = [child];
    runtime.workspaceSessions = [child];
    runtime.get = async () => ({ ...child, messages: [], events: [] });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      expect((await host.list())[0]).toMatchObject({ id: child.id, readOnly: true, canResume: false });
      expect((await host.listWorkspaceSessions("zcode", "workspace")).data[0]).toMatchObject({ readOnly: true, canResume: false });
      await expect(host.get(child.id)).resolves.toMatchObject({ readOnly: true, canResume: false });
      await expect(host.startRun(child.id, "must not run")).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
      expect(runtime.runInputs).toEqual([]);
    } finally { await host.stop(); }
  });

  it("confirms ownership changes even while the page polls every second", async () => {
    let now = 1_000;
    const runtime = new FakeNativeRuntime();
    runtime.occupancy = "owned-externally";
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService, () => now);
    try {
      for (let index = 0; index < 5; index++, now += 1_000) expect((await host.list())[0].occupancy).toBe("available");
      expect((await host.list())[0].occupancy).toBe("owned-externally");
      runtime.occupancy = "available";
      now += 1_000;
      for (let index = 0; index < 5; index++, now += 1_000) expect((await host.list())[0].occupancy).toBe("owned-externally");
      expect((await host.list())[0]).toMatchObject({ occupancy: "available", canResume: true });
      runtime.occupancy = "owned-externally";
      now += 1_000; await host.list();
      runtime.occupancy = "available";
      now += 4_000; await host.list();
      runtime.occupancy = "owned-externally";
      now += 1_000;
      expect((await host.list())[0].occupancy).toBe("available");
      now += 4_000;
      expect((await host.list())[0].occupancy).toBe("available");
      now += 1_000;
      expect((await host.list())[0].occupancy).toBe("owned-externally");
    } finally { await host.stop(); }
  });

  it("does not flicker an external lock until two debounced observations agree", async () => {
    let now = 1_000;
    const runtime = new FakeNativeRuntime();
    runtime.occupancy = "owned-externally";
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService, () => now);
    try {
      expect((await host.list())[0].occupancy).toBe("available");
      now += 5_000;
      expect((await host.list())[0].occupancy).toBe("owned-externally");
      runtime.occupancy = "available";
      now += 1_000;
      expect((await host.list())[0].occupancy).toBe("owned-externally");
      now += 5_000;
      expect((await host.list())[0].occupancy).toBe("available");
    } finally {
      await host.stop();
    }
  });
});

describe("NativeRuntimeBrokerHost run overrides", () => {
  it("retains each durable message's model and effort when queue admission starts a run", async () => {
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.enqueueMessage(sessionId, { sourceMessageId: "parallel-source", content: "same question", messagePayload: {
        runOptions: { model: { id: "per-recipient-model", providerID: "own-provider" }, reasoningEffort: "high" },
      } });
      await waitFor(() => expect(runtime.runOptions).toHaveLength(1));
      expect(runtime.runOptions[0]).toMatchObject({ model: { id: "per-recipient-model", providerID: "own-provider" }, reasoningEffort: "high" });
      expect(runtime.runOptions[0].goal).toBeUndefined();
    } finally { await host.stop(); }
  });

  it("passes composer model/effort choices through to the adapter run options", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "hi", undefined, "web", undefined, undefined, undefined, {
        model: { id: "gpt-5.6-sol", providerID: "openai" },
        reasoningEffort: "xhigh",
      });
      await waitFor(() => expect(runtime.runOptions).toHaveLength(1));
      expect(runtime.runOptions[0]).toMatchObject({
        model: { id: "gpt-5.6-sol", providerID: "openai" },
        reasoningEffort: "xhigh",
      });
    } finally {
      await host.stop();
    }
  });

  it("keeps adapter options untouched when the run carries no overrides", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "hi");
      await waitFor(() => expect(runtime.runOptions).toHaveLength(1));
      expect(runtime.runOptions[0].model).toBeUndefined();
      expect(runtime.runOptions[0].reasoningEffort).toBeUndefined();
    } finally {
      await host.stop();
    }
  });
});

describe("NativeRuntimeBrokerHost native paged get", () => {
  const pagedSummary = () => ({
    ...summary("available", "idle"),
    history: { nextCursor: null, hasMore: false, pageSize: 2, totalItems: 2, olderCursor: null, newerCursor: null as string | null, kind: "latest" as const },
  });

  it.each(["STALE_SESSION_ANCHOR", "NATIVE_PROTOCOL_ERROR"] as const)(
    "propagates %s without reading the full transcript",
    async code => {
      const runtime = new FakeNativeRuntime();
      const failure = new RuntimeSessionError("Native page unavailable", code);
      Object.assign(runtime, { getPagedDetail: vi.fn().mockRejectedValue(failure) });
      const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
      try {
        await expect(host.get(sessionId, { view: "trace", revision: "old", turnId: "turn-1" })).rejects.toBe(failure);
        expect(runtime.getUnpaginatedCachePreferences).toEqual([]);
      } finally { await host.stop(); }
    },
  );

  it.each(["zcode", "qoder", "workbuddy"] as const)("restores %s questions before advancing the paged stream cursor", async agentType => {
    const runtime = new FakeNativeRuntime();
    const id = encodeUnifiedSessionId(agentType, "native-session");
    runtime.messages = [{ role: "user", content: "old input" }, { role: "assistant", content: "old answer" }, { role: "user", content: "run-input" }];
    const originalGet = runtime.get;
    runtime.get = async () => ({ ...await originalGet(), id, agentType, nativeSessionId: "native-session" });
    if (agentType === "zcode") runtime.eventsBeforeApproval = [{ type: "tool_call", toolCall: { id: "old-question-tool", name: "AskUserQuestion", arguments: { questions: [{ question: "Continue?" }] } } }];
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(id, "run-input");
      await waitFor(() => expect(host.snapshot(id).events.some(({ event }) => event.type === "ask_user")).toBe(true));
      const latest = await host.get(id, { limit: 1 });
      const question = latest.events.find(event => event.type === "ask_user");
      expect(question).toMatchObject({ question: "Approve this native operation?" });
      expect(latest.snapshotRevision).toBeGreaterThan(0);
      expect((await host.get(id, { limit: 1 })).events).toContainEqual(question);
      expect((await host.get(id, { before: "history.v1.2", limit: 1 })).events.some(event => event.type === "ask_user")).toBe(false);
      expect(latest.messages.some(message => message.toolCalls?.some(tool => tool.name === "AskUserQuestion"))).toBe(false);
      if (question?.type !== "ask_user") throw new Error("Expected pending question");
      await host.answerQuestion(question.questionId, { answer: "允许一次" });
      await waitFor(() => expect(host.snapshot(id).controller).toBeNull());
      expect((await host.get(id, { limit: 1 })).events.some(event => event.type === "ask_user")).toBe(false);
    } finally {
      await host.stop();
    }
  });

  it("omits an occupied rejection from a retained native tail page", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.throwSessionOccupiedOn.add(sessionId);
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, "rejected input");
      await waitFor(() => {
        expect(host.snapshot(sessionId).events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            event: expect.objectContaining({ type: "error", code: "SESSION_OCCUPIED" }),
          }),
        ]));
      });

      (runtime as unknown as Record<string, unknown>).getPagedDetail = async () => ({
        ...pagedSummary(),
        messages: [
          { role: "user", content: "previous question" },
          { role: "assistant", content: "previous answer" },
        ],
        events: [],
      });
      const detail = await host.get(sessionId, { limit: 50, view: "core" });

      expect(detail.messages.map((message) => message.content)).toEqual([
        "previous question",
        "previous answer",
      ]);
      expect(detail.messages.some((message) => message.content === "rejected input")).toBe(false);
    } finally {
      await host.stop();
    }
  });

  it("keeps the retained broker turn identity distinct from a newer external native turn", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.eventsBeforeApproval = [{ type: "text_chunk", text: "previous output", turnId: "previous-turn" }];
    const startedAt = 21_000;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService, () => startedAt);
    try {
      await host.startRun(sessionId, "previous input");
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "ask_user")).toBe(true));
      expect(await host.get(sessionId)).toMatchObject({
        snapshotRunStatus: "active", snapshotRunStartedAt: startedAt, snapshotTurnId: "previous-turn",
      });
      const question = host.snapshot(sessionId).events.find(({ event }) => event.type === "ask_user")!;
      await host.answerQuestion((question.event as Extract<AgentEvent, { type: "ask_user" }>).questionId, { answer: "allow" });
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => event.type === "done")).toBe(true));
      (runtime as unknown as Record<string, unknown>).getPagedDetail = async () => ({
        ...pagedSummary(), status: "running",
        history: { ...pagedSummary().history, delivery: "core" },
        messages: [{ role: "user", content: "external input", presentation: { executionTrace: { turnId: "external-turn" } } }],
        events: [],
      });

      const detail = await host.get(sessionId, { limit: 1, view: "core" });
      expect(detail.snapshotRunId).toBe(question.runId);
      expect(detail.snapshotRunStatus).toBe("terminal");
      expect(detail.snapshotRunStartedAt).toBeUndefined();
      expect(detail.snapshotTurnId).toBe("previous-turn");
      expect(detail.messages).toEqual([expect.objectContaining({ content: "external input" })]);
      expect(detail.events).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  it("merges the retained run into a tail-inclusive native page without duplication", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.startRun(sessionId, "run-input");
    await waitFor(() => host.snapshot(sessionId).events.some(({ event }) => event.type === "done"));

    (runtime as unknown as Record<string, unknown>).getPagedDetail = async (_id: string, query: unknown) => ({
      ...pagedSummary(),
      messages: [
        { role: "user", content: "run-input" },
        { role: "assistant", content: "completed" },
      ],
      events: [],
      history: { ...pagedSummary().history, nextCursor: null, hasMore: false },
      pagedQuery: query,
    });
    const detail = await host.get(sessionId, { limit: 50 });

    expect(detail.messages.filter((m) => m.role === "user" && m.content === "run-input")).toHaveLength(1);
    expect(detail.messageQueueVersion).toBe(1);
    expect(detail.snapshotRevision).toBeGreaterThan(0);
    expect(detail.goalState).toBeDefined();
    expect((detail as unknown as Record<string, unknown>).pagedQuery).toEqual({ limit: 50 });
    await host.stop();
  });

  it("reconciles a slash skill with its native turn in full, core and trace history", async () => {
    const runtime = new FakeNativeRuntime();
    const input = "/create-branch  draft changes\nKeep this line.";
    const nativeInput = "$create-branch draft changes\nKeep this line.";
    const turnId = "skill-turn";
    const previous = {
      role: "user" as const, content: nativeInput, historyId: "older-skill",
      presentation: { executionTrace: { turnId: "earlier-turn", segmentIndex: 0 } },
    };
    const accepted = {
      role: "user" as const, content: nativeInput, historyId: "accepted-skill",
      presentation: { executionTrace: { turnId, segmentIndex: 0 }, attachments: [{ name: "example.png", type: "image" as const }] },
    };
    const followup = {
      role: "user" as const, content: nativeInput, historyId: "follow-up",
      presentation: { executionTrace: { turnId, segmentIndex: 1 } },
    };
    runtime.messages = [previous];
    runtime.eventsBeforeApproval = [
      { type: "runtime_progress", phase: "status", progressId: "codex:status", label: "Started", turnId },
    ];
    Object.assign(runtime, {
      getPagedDetail: async (_id: string, query: { view?: "core" | "trace" }) => ({
        ...pagedSummary(),
        messages: runtime.messages,
        events: [],
        history: { ...pagedSummary().history, delivery: query.view ?? "legacy-full" },
      }),
    });
    const host = new NativeRuntimeBrokerHost(await directory(), runtime as unknown as UnifiedSessionService);
    try {
      await host.startRun(sessionId, input);
      await waitFor(() => expect(host.snapshot(sessionId).events.some(({ event }) => "turnId" in event && event.turnId === turnId)).toBe(true));
      expect((await host.get(sessionId)).messages.filter(message => message.role === "user")).toEqual([
        previous, expect.objectContaining({ content: input, name: expect.stringMatching(/^__native_run:/) }),
      ]);
      runtime.messages = [previous, accepted, followup];
      for (const query of [undefined, { limit: 10 }, { view: "core" }, { view: "trace" }] as const) {
        const detail = await host.get(sessionId, query);
        expect(detail.messages.filter(message => message.role === "user")).toEqual([
          previous, { ...accepted, content: input }, followup,
        ]);
      }
    } finally {
      await host.stop();
    }
  });

  it("does not inject the live turn into an older native page", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    await host.startRun(sessionId, "run-input");
    await waitFor(() => host.snapshot(sessionId).events.some(({ event }) => event.type === "done"));

    (runtime as unknown as Record<string, unknown>).getPagedDetail = async () => ({
      ...pagedSummary(),
      messages: [{ role: "user", content: "q-old" }, { role: "assistant", content: "s-old" }],
      events: [],
      history: {
        nextCursor: "history.v1.2", hasMore: true, pageSize: 2, totalItems: 10,
        olderCursor: "history.v1.2", newerCursor: "history.v1.4", kind: "latest" as const,
      },
    });
    const detail = await host.get(sessionId, { before: "history.v1.4", limit: 2 });

    expect(detail.messages.some((m) => m.role === "user" && m.content === "run-input")).toBe(false);
    expect(detail.messages.map((m) => m.content)).toEqual(["q-old", "s-old"]);
    expect(detail.messageQueueVersion).toBe(1);
    expect(detail.snapshotRevision).toBeGreaterThan(0);
    await host.stop();
  });

  it.each(["core", "trace"] as const)(
    "keeps retained run payloads out of adapter-native %s responses",
    async (delivery) => {
      const path = await directory();
      const runtime = new FakeNativeRuntime();
      runtime.eventsBeforeApproval = [
        {
          type: "text_chunk",
          text: "checking",
        },
        {
          type: "tool_call",
          toolCall: { id: "call-live", name: "shell", arguments: { command: "pwd" } },
        },
        {
          type: "tool_result",
          result: { toolCallId: "call-live", content: "x".repeat(256 * 1024) },
        },
      ];
      const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
      try {
        await host.startRun(sessionId, "run-input");
        await waitFor(() => expect(host.snapshot(sessionId).events.some(
          ({ event }) => event.type === "ask_user",
        )).toBe(true));

        (runtime as unknown as Record<string, unknown>).getPagedDetail = async () => ({
          ...pagedSummary(),
          status: "running",
          messages: [{
            role: "user",
            content: "run-input",
            presentation: { executionTrace: { turnId: "turn-live" } },
          }],
          events: [],
          history: { ...pagedSummary().history, delivery },
        });

        const detail = await host.get(sessionId, {
          limit: 50,
          view: delivery,
          ...(delivery === "trace" ? { revision: "rev-1", turnId: "turn-live" } : {}),
        });

        expect(detail.status).toBe("running");
        expect(detail.messages).toEqual([expect.objectContaining({
          role: "user",
          content: "run-input",
          presentation: { executionTrace: { turnId: "turn-live" } },
        })]);
        expect(detail.events).toEqual(delivery === "core"
          ? [expect.objectContaining({ type: "ask_user" })]
          : []);
        expect(detail.snapshotRevision).toBeGreaterThan(0);
        expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThan(16 * 1024);
      } finally {
        await host.stop();
      }
    },
  );

  it("falls back to the legacy full read when the adapter cannot page", async () => {
    const path = await directory();
    const runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    (runtime as unknown as Record<string, unknown>).getPagedDetail = async () => null;

    const detail = await host.get(sessionId, { limit: 50 });
    expect(runtime.getUnpaginatedCachePreferences).toEqual([false]);
    expect(detail.messages).toEqual(runtime.messages ?? detail.messages);
    await host.stop();
  });
});


describe("single-agent engine handoff at broker admission", () => {
  function seed(path: string, snapshot?: import("@agent/core").Message[]) {
    const db = new SQLiteDatabase(path);
    const repository = new SQLiteEngineSwitchRepository(db.db);
    const source = encodeUnifiedSessionId("claude-code", "old-engine");
    repository.threads.ensure({ threadKey: "switch-thread", currentSessionId: sessionId, currentAgentType: "codex", created: "now", updated: "now" });
    repository.records.append({ id: "switch-record", threadKey: "switch-thread", fromSessionId: source, fromAgentType: "claude-code", toSessionId: sessionId, toAgentType: "codex", strategy: "create", handoffId: "handoff", coveredThroughHistoryId: null, at: "now", ...(snapshot ? { sourceSnapshot: snapshot } : {}) });
    repository.handoffs.insert({ id: "handoff", threadKey: "switch-thread", fromSessionId: source, fromAgentType: "claude-code", toSessionId: sessionId, toAgentType: "codex", strategy: "full", summaryText: "ORIGINAL_CONTEXT", images: ["data:image/png;base64,aGVsbG8="], omittedHistoryIds: [], includedHistoryIds: ["original"], status: "pending", createdBy: "system", created: "now", consumedAt: null });
    return { db, repository, source };
  }

  it("recalls the original snapshot through the scoped broker tool and rejects a superseded target", async () => {
    const path = await directory(), runtime = new FakeNativeRuntime();
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const original = { role: "assistant" as const, content: "original plan from Claude", historyId: "original" };
    const fixture = seed(path, [original]);
    try {
      await host.start();
      const tool = sessionHistoryTool({ AGENTROAM_HISTORY_THREAD_KEY: "switch-thread",
        AGENTROAM_HISTORY_RECORD_ID: "switch-record", AGENTROAM_HISTORY_RUNTIME_DIR: path })!;
      expect(await tool.execute({ query: "original plan" })).toMatchObject({ matches: [{ agentType: "claude-code", preview: "original plan from Claude" }] });
      const other = encodeUnifiedSessionId("codex", "another-target");
      fixture.repository.threads.setSession("switch-thread", other, "codex");
      await expect(tool.execute({ query: "original plan" })).rejects.toMatchObject({ code: "STALE_THREAD" });
    } finally { fixture.db.close(); await host.stop(); }
  });

  it.each(["direct", "goal", "message"] as const)("delivers context and images through %s without changing the user's objective", async kind => {
    const path = await directory(), runtime = new FakeNativeRuntime();
    runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const fixture = seed(path);
    try {
      if (kind === "direct") await host.startRun(sessionId, "continue");
      else if (kind === "goal") await host.enqueueGoal(sessionId, "continue", "goal-input");
      else await host.enqueueMessage(sessionId, { sourceMessageId: "message-input", content: "continue" });
      await waitFor(() => expect(fixture.repository.handoffs.pendingForSession(sessionId)).toBeNull());
      expect(runtime.runInputs[0].input).toContain("ORIGINAL_CONTEXT");
      expect(runtime.runInputs[0].input).toContain("[agentroam:current-user-message]\ncontinue");
      expect(runtime.runInputs[0].images).toEqual(["data:image/png;base64,aGVsbG8="]);
      if (kind === "goal") await waitFor(async () => {
        expect(await host.getGoals(sessionId, "web", false)).toMatchObject({
          history: [expect.objectContaining({ objective: "continue" })],
        });
      });
    } finally { fixture.db.close(); await host.stop(); }
  });

  it("keeps failed handoff history without injecting the excerpt on retry", async () => {
    const path = await directory(), runtime = new FakeNativeRuntime();
    runtime.runFailure = { type: "error", message: "failed before prompt acceptance" };
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const fixture = seed(path);
    try {
      await host.startRun(sessionId, "continue");
      await waitFor(() => expect(host.snapshot(sessionId).events.at(-1)?.event.type).toBe("error"));
      expect(fixture.repository.handoffs.pendingForSession(sessionId)).toBeNull();
      expect(fixture.repository.handoffs.byRecord("switch-record")).toMatchObject({
        status: "failed", summaryText: "ORIGINAL_CONTEXT",
      });
      runtime.runFailure = null; runtime.immediateTerminal = true;
      await host.startRun(sessionId, "retry");
      await waitFor(() => expect(fixture.repository.handoffs.pendingForSession(sessionId)).toBeNull());
      await waitFor(() => expect(runtime.runInputs[1]?.input).toBe("retry"));
    } finally { fixture.db.close(); await host.stop(); }
  });

  it("rejects old thread members and switch leases while ordinary runs stay unchanged", async () => {
    const path = await directory(), runtime = new FakeNativeRuntime(); runtime.immediateTerminal = true;
    const host = new NativeRuntimeBrokerHost(path, runtime as unknown as UnifiedSessionService);
    const fixture = seed(path);
    try {
      await expect(host.startRun(fixture.source, "wrong engine")).rejects.toMatchObject({ code: "STALE_THREAD" });
      await expect(host.enqueueMessage(fixture.source, { sourceMessageId: "wrong", content: "wrong engine" })).rejects.toMatchObject({ code: "STALE_THREAD" });
      fixture.repository.acquire("switch-thread", "switcher", Date.now() + 60_000);
      await expect(host.startRun(sessionId, "during switch")).rejects.toMatchObject({ code: "STALE_THREAD" });
      fixture.repository.release("switch-thread", "switcher");
      const ordinary = encodeUnifiedSessionId("codex", "ordinary");
      await host.startRun(ordinary, "UNCHANGED", ["current-image"]);
      await waitFor(() => expect(runtime.runInputs).toHaveLength(1));
      expect(runtime.runInputs[0]).toMatchObject({ input: "UNCHANGED", images: ["current-image"] });
    } finally { fixture.db.close(); await host.stop(); }
  });
});
