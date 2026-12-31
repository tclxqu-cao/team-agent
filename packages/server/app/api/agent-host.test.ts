import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  getDatabase,
  NATIVE_AGENT_TYPES,
  type AgentEvent,
  type IAgentLoop,
  type IModelProvider,
  type Message,
  type StreamEvent,
  type StreamOptions,
} from "@agent/core";
import { AgentBuilder } from "../../../agents/ca-agent/src/engine.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// These unit tests exercise host orchestration with a deterministic model.
// The SDK/App Server transport has a separate process integration test.
vi.mock("ca-agent/host", async (importOriginal) => ({
  ...await importOriginal<typeof import("ca-agent/host")>(),
  CaRunPlan: (await import("../../../agents/ca-agent/src/engine.js")).AgentBuilder,
}));

const isolatedAgentData = vi.hoisted(() => {
  const previous = process.env.AGENT_DATA_DIR;
  const previousRuntime = process.env.AGENT_NATIVE_RUNTIME_DIR;
  const directory = `${process.env.TMPDIR || "/tmp"}/agentroam-agent-host-test-${process.pid}-${crypto.randomUUID()}`;
  process.env.AGENT_DATA_DIR = directory;
  const runtime = `${directory}/runtime`;
  process.env.AGENT_NATIVE_RUNTIME_DIR = runtime;
  return { directory, previous, runtime, previousRuntime };
});

const botRuntime = vi.hoisted(() => ({
  create: vi.fn(async (_options: { agentType: string; cwd: string }) => { throw new Error("not available in tests"); }),
  run: vi.fn(async function* (_id: string, _input: string): AsyncGenerator<AgentEvent, void> { throw new Error("not available in tests"); }),
  setPermissionMode: vi.fn(async () => ({})),
}));

// Keep these route tests independent of real Codex/Claude discovery on disk.
vi.mock("../../lib/native-runtime/native-runtime-service", () => ({
  getNativeRuntimeService: () => ({
    health: async () => [],
    list: async () => [],
    refresh: async () => [],
    create: botRuntime.create,
    get: async () => { throw new Error("not available in tests"); },
    run: botRuntime.run,
    setPermissionMode: botRuntime.setPermissionMode,
    connectHostedCa: (...args: Parameters<NativeRuntimeBrokerClient["connectHostedCa"]>) => hostedBroker.connectHostedCa(...args),
    startRun: (...args: Parameters<NativeRuntimeBrokerClient["startRun"]>) => hostedBroker.startRun(...args),
    snapshot: (...args: Parameters<NativeRuntimeBrokerClient["snapshot"]>) => hostedBroker.snapshot(...args),
    subscribe: (...args: Parameters<NativeRuntimeBrokerClient["subscribe"]>) => hostedBroker.subscribe(...args),
    getGoals: (...args: Parameters<NativeRuntimeBrokerClient["getGoals"]>) => hostedBroker.getGoals(...args),
    enqueueMessage: (...args: Parameters<NativeRuntimeBrokerClient["enqueueMessage"]>) => hostedBroker.enqueueMessage(...args),
    answerQuestion: (...args: Parameters<NativeRuntimeBrokerClient["answerQuestion"]>) => hostedBroker.answerQuestion(...args),
    abort: (...args: Parameters<NativeRuntimeBrokerClient["abort"]>) => hostedBroker.abort(...args),
  }),
  isNativeSessionId: () => false,
  runtimeErrorStatus: () => 500,
}));

vi.mock("../../lib/computer-use/computer-use", () => ({
  registerCustomerComputerSkill: () => {},
  registerCustomerComputerTool: async () => ({ registered: false, status: { available: false } }),
}));

import { NativeRuntimeBrokerHost, NativeRuntimeBrokerClient, CaRuntimeAdapter, UnifiedSessionService } from "@agent/native-runtime";
import { agentHost } from "./agent-host";
import { connectHostedCaSession } from "../../lib/native-runtime/hosted-ca-runtime";
import { POST as abortAgent } from "./agent/abort/route";
import { GET as streamAgent } from "./agent/stream/route";
import { POST as enqueueAgentGoal } from "./sessions/[id]/goals/route";

const hostedBroker = new NativeRuntimeBrokerClient({ directory: isolatedAgentData.runtime });
let hostedBrokerHost: NativeRuntimeBrokerHost;

import { getEngineSwitchRepository } from "../../lib/engine-switch/state";
import { businessCatalog } from "../../lib/settings/business-catalog";
import { createPersonalAgentBot } from "../../lib/personal-agent/personal-agent";
import { callBotSessionTool } from "../../lib/personal-agent/bot-session-tools";
import { todoServices } from "../../lib/todo/todo-service";
import { dispatchScheduledTodos } from "../../lib/todo/scheduled-todo-runner";
import { startTodoWorkers } from "../../lib/todo/bootstrap";
import { anonymousPrincipal } from "../../lib/web-auth/anonymous";
import { listPersonalAgentConversations, openPersonalAgentSession, readPersonalAgentProfile, updatePersonalAgentProfile } from "../../lib/personal-agent/personal-agent-store";
import { collaborationSessionIds } from "../../lib/collaboration/visibility";
import { sharedSettings } from "../../lib/settings/shared-settings";
import { POST as answerAgent } from "./agent/answer/route";
import { POST as uploadFile } from "./agent/attachments/route";
import { POST as runAgent } from "./agent/run/route";
import { POST as registerRemoteTools } from "./remote-tools/register/route";
import { GET as listSessions, POST as createSession } from "./sessions/route";
import { GET as getSession, PATCH as updateSession } from "./sessions/[id]/route";

class CapturingModelProvider implements IModelProvider {
  readonly providerId = "test";
  readonly modelId = "test-model";
  messages: Message[] = [];
  options: StreamOptions | undefined;
  eventBatches: StreamEvent[][] = [[{ type: "text_done" }]];

  async *streamChat(messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
    this.messages = messages;
    this.options = options;
    yield* (this.eventBatches.shift() ?? []);
  }

  async countTokens(): Promise<number> { return 1; }
  supportsModel(): boolean { return true; }
}

class BlockingTool {
  readonly name = "blocking_lookup";
  readonly description = "Wait until the test releases the tool";
  readonly parameters = { type: "object", properties: {} };
  readonly schema = {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
  } as never;
  readonly started: Promise<void>;
  private signalStarted!: () => void;
  private releaseTool!: () => void;
  private readonly released: Promise<void>;

  constructor() {
    this.started = new Promise((resolve) => { this.signalStarted = resolve; });
    this.released = new Promise((resolve) => { this.releaseTool = resolve; });
  }

  release(): void {
    this.releaseTool();
  }

  async execute() {
    this.signalStarted();
    await this.released;
    return { toolCallId: "", content: "lookup result" };
  }
}

class LookupTool {
  readonly name = "lookup";
  readonly description = "Return a deterministic lookup result";
  readonly parameters = { type: "object", properties: {} };
  readonly schema = {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
  } as never;
  async execute() { return { toolCallId: "", content: "lookup result" }; }
}

class PrivateObservationTool extends LookupTool {
  override async execute() {
    return {
      toolCallId: "",
      content: "private observation available",
      modelContent: "AX_SECRET_TREE",
    };
  }
}

class FailingLookupTool extends LookupTool {
  override async execute() { return { toolCallId: "", content: "lookup failed", isError: true }; }
}

const setTestBuilder = (builder: AgentBuilder) =>
  agentHost.setRunPlan(builder as unknown as Parameters<typeof agentHost.setRunPlan>[0]);

const kidEarthTool = {
  scheme: "create_kid_earth_course",
  purpose: "创建课程",
  url: "http://kid/api/agent-actions/create-course",
  method: "POST" as const,
};

const projectBTool = {
  scheme: "create_project_b_course",
  purpose: "项目 B 创建课程",
  url: "http://project-b/api/agent-actions/create-course",
  method: "POST" as const,
};

describe("agentHost singleton", () => {
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    hostedBrokerHost = new NativeRuntimeBrokerHost(isolatedAgentData.runtime,
      ({ hostedCa }) => new UnifiedSessionService([new CaRuntimeAdapter(undefined, hostedCa)], async () => []));
    await hostedBrokerHost.start();
  });

  afterAll(async () => {
    await hostedBrokerHost?.stop();
    getDatabase(isolatedAgentData.directory).close();
    rmSync(isolatedAgentData.directory, { recursive: true, force: true });
    if (isolatedAgentData.previous === undefined) delete process.env.AGENT_DATA_DIR;
    else process.env.AGENT_DATA_DIR = isolatedAgentData.previous;
    if (isolatedAgentData.previousRuntime === undefined) delete process.env.AGENT_NATIVE_RUNTIME_DIR;
    else process.env.AGENT_NATIVE_RUNTIME_DIR = isolatedAgentData.previousRuntime;
  });

  it("admits a normal CA session through Broker, streams its reply and reuses its original history", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "text_chunk", text: "broker first reply" }, { type: "text_done" }],
      [{ type: "text_chunk", text: "broker queued reply" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));
    const session = await agentHost.createSession("CA broker routing");
    await agentHost.getSessionStore().addMessage(session.id, { role: "user", content: "existing history" });
    const stream = await streamAgent(new Request(`http://test/api/agent/stream?sessionId=${session.id}&brokerCursor=1`));
    const legacy = await streamAgent(new Request(`http://test/api/agent/stream?sessionId=${session.id}`));
    const response = await runAgent(new Request("http://test/api/agent/run", {
      method: "POST", body: JSON.stringify({ sessionId: session.id, input: "first broker turn" }),
    }));
    expect(response.status).toBe(200);
    const start = await response.json();
    expect(start.sessionId).toBe(session.id);
    expect(await stream.text()).toContain("broker first reply");
    const legacyPayload = await legacy.text();
    expect(legacyPayload).toContain("broker first reply");
    expect(legacyPayload).toMatch(/^id: \d+$/m);
    const replay = await streamAgent(new Request(`http://test/api/agent/stream?sessionId=${session.id}&brokerCursor=1`, {
      headers: { "Last-Event-ID": `${start.runId}:0` },
    }));
    expect(await replay.text()).toContain("broker first reply");
    const brokerId = await connectHostedCaSession(session.id);
    expect((await hostedBroker.snapshot(brokerId)).runId).toBe(start.runId);
    expect(provider.messages.some(message => message.content === "existing history")).toBe(true);

    const queue = await enqueueAgentGoal(new Request(`http://test/api/sessions/${session.id}/goals`, {
      method: "POST", body: JSON.stringify({ kind: "message", objective: "queued broker turn", sourceMessageId: "queued-ca" }),
    }), { params: { id: session.id } });
    expect(queue.status).toBe(200);
    await vi.waitFor(async () => {
      const history = await agentHost.getSessionStore().get(session.id);
      expect(history?.messages.some(message => message.content === "broker queued reply")).toBe(true);
      const snap = await hostedBroker.snapshot(brokerId);
      expect(snap.events.some(({ event }) => event.type === "done")).toBe(true);
      expect((await hostedBroker.messageSnapshot(brokerId, "queued-ca")).item).toMatchObject({
        sourceMessageId: "queued-ca", status: "completed",
      });
    });
    const detail = await getSession(new Request(`http://test/api/sessions/${session.id}`), { params: { id: session.id } });
    expect(await detail.json()).toMatchObject({
      id: session.id,
      goalState: { active: null, queued: [] },
      messages: expect.arrayContaining([expect.objectContaining({ content: "broker queued reply" })]),
    });
  });

  it("routes an ordinary CA approval and an expected-run stop through the Broker", async () => {
    const provider = new CapturingModelProvider();
    const ask = { type: "tool_call", toolCall: {
      id: "hosted-ask", name: "ask_user",
      arguments: { question: "Continue?", options: [{ label: "Yes", description: "Continue" }] },
    } } as const;
    provider.eventBatches = [
      [ask, { type: "text_done" }],
      [{ type: "text_chunk", text: "approval received" }, { type: "text_done" }],
      [ask, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));
    const session = await agentHost.createSession("Hosted CA approval");
    const brokerId = await connectHostedCaSession(session.id);
    const requestRun = async () => {
      const response = await runAgent(new Request("http://test/api/agent/run", {
        method: "POST", body: JSON.stringify({ sessionId: session.id, input: "ask before continuing" }),
      }));
      expect(response.status).toBe(200);
      return (await response.json()).runId as string;
    };
    const waitQuestion = async (runId: string) => vi.waitFor(async () => {
      const snap = await hostedBroker.snapshot(brokerId);
      expect(snap.runId).toBe(runId);
      const question = snap.events.map(({ event }) => event).find(event => event.type === "ask_user");
      if (!question) throw new Error("Broker has not received the question");
      return question.questionId;
    });
    const first = await requestRun();
    const questionId = await waitQuestion(first);
    const answer = await answerAgent(new Request("http://test/api/agent/answer", {
      method: "POST", body: JSON.stringify({ questionId, answer: "Yes" }),
    }));
    expect(answer.status).toBe(200);
    await vi.waitFor(async () => {
      const { events } = await hostedBroker.snapshot(brokerId);
      expect(events.map(({ event }) => event)).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "approval_resolved", questionId }),
        expect.objectContaining({ type: "done" }),
      ]));
    });
    const next = await requestRun();
    await waitQuestion(next);
    const stop = (expectedRunId: string) => abortAgent(new Request("http://test/api/agent/abort", {
      method: "POST", body: JSON.stringify({ sessionId: session.id, expectedRunId }),
    }));
    expect((await stop(first)).status).not.toBe(200);
    expect((await hostedBroker.snapshot(brokerId)).runId).toBe(next);
    expect((await stop(next)).status).toBe(200);
    await vi.waitFor(async () => {
      const snap = await hostedBroker.snapshot(brokerId);
      expect(snap.controller).toBeNull();
      expect(snap.events.at(-1)?.event).toMatchObject({ type: "turn_aborted" });
    });
  });

  it("runs all selected agents in order and emits one terminal completion", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "text_chunk", text: "first agent reply" }, { type: "text_done" }],
      [{ type: "text_chunk", text: "second agent reply" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));
    const catalog = businessCatalog();
    const first = await catalog.call("createAgentDef", [{ name: "first", systemPrompt: "First role" }]) as { id: string };
    const second = await catalog.call("createAgentDef", [{ name: "second", systemPrompt: "Second role" }]) as { id: string };
    const session = await agentHost.createSession("sequential shared agents");
    const events: AgentEvent[] = [];
    const stop = agentHost.subscribe(session.id, (event) => events.push(event));
    try {
      const { runId, completion } = agentHost.startRun("shared request", session.id, undefined, { agentIds: [first.id, second.id] });
      await completion;
      const history = await agentHost.getSessionStore().get(session.id);
      expect(history?.status).toBe("completed");
      expect(history?.messages.filter((m) => m.role === "user")).toHaveLength(1);
      expect(history?.messages.filter((m) => m.role === "assistant").map((m) => m.content)).toEqual(["first agent reply", "second agent reply"]);
      expect(provider.messages.some((m) => m.content === "first agent reply")).toBe(true);
      expect(events.filter((event) => event.type === "done")).toHaveLength(1);
      expect(events.filter(event => event.type === "turn_start" || event.type === "turn_end")).toEqual([
        { type: "turn_start", turnId: `${runId}:1`, sessionId: session.id },
        { type: "turn_end", turnId: `${runId}:1`, sessionId: session.id },
        { type: "turn_start", turnId: `${runId}:2`, sessionId: session.id },
        { type: "turn_end", turnId: `${runId}:2`, sessionId: session.id },
      ]);
    } finally { stop(); await catalog.agents.delete(first.id); await catalog.agents.delete(second.id); }
  });

  it("exposes the memory tools to a normal run and persists what the model saves", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{
        type: "tool_call",
        toolCall: {
          id: "memory-save-1",
          name: "memory_save",
          arguments: {
            name: "gateway-build-command",
            description: "构建命令",
            type: "project",
            content: "网关使用 bun run build 构建。",
          },
        },
      }],
      [{ type: "text_chunk", text: "已记住" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));

    const session = await agentHost.createSession("memory wiring");
    await agentHost.run("记住这个项目的构建命令", session.id);

    // The model must see the memory tools, otherwise it can never call them.
    const toolNames = (provider.options?.tools ?? []).map((tool) => tool.name);
    expect(toolNames).toEqual(expect.arrayContaining(["memory_search", "memory_save", "memory_forget"]));

    // And the call must reach the shared store rather than being silently dropped.
    const entries = await businessCatalog().memory.list();
    const saved = entries.find((entry) => entry.name === "gateway-build-command");
    expect(saved?.content).toContain("bun run build");
    expect(saved?.scope).toBe("project");
  });

  it("does not add memory tools to an explicit run allowlist", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[{ type: "text_chunk", text: "ok" }, { type: "text_done" }]];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));
    const session = await agentHost.createSession("restricted memory tools");
    await agentHost.startRun("Use only the authorized tool", session.id, undefined, { agentIds: [], enabledTools: ["read_file"] }).completion;

    const toolNames = (provider.options?.tools ?? []).map(tool => tool.name);
    expect(toolNames).toContain("read_file");
    expect(toolNames.filter(name => name.startsWith("memory_"))).toEqual([]);
    expect(provider.messages.find(message => message.role === "system")?.content).not.toContain("## Memory Rules");
  });

  it("edits and deletes one scoped entry without affecting memories of the same name", async () => {
    const catalog = businessCatalog();
    const name = "scoped-editor-verification";
    const global = { name, content: "global", description: "", type: "user" };
    const project = { ...global, scope: "project", scopeId: "/example/project", content: "project" };
    await catalog.call("setMemory", [global]);
    await catalog.call("setMemory", [project]);
    await catalog.call("setMemory", [{ ...project, content: "edited" }]);
    expect(await catalog.memory.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name, scope: "global", content: "global" }),
      expect.objectContaining({ name, scope: "project", content: "edited" }),
    ]));
    await expect(catalog.call("deleteMemory", [name, { scope: "project" }])).rejects.toThrow();
    await catalog.call("deleteMemory", [name, { scope: project.scope, scopeId: project.scopeId }]);
    expect((await catalog.memory.list()).filter(entry => entry.name === name)).toMatchObject([{ scope: "global", content: "global" }]);
    await catalog.call("deleteMemory", [name]);
  });

  it.each([
    ["done", "completed", "completed"],
    ["error", "failed", "quota_exceeded"],
    ["turn_aborted", "cancelled", "user_cancelled"],
  ] as const)("persists %s results with the admitted run identity before broadcast", async (kind, status, reason) => {
    const provider = new CapturingModelProvider();
    const builder = new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false);
    const terminal: AgentEvent = kind === "done" ? { type: "done", finalText: "answer", composerTurnId: "ca-turn" }
      : kind === "error" ? { type: "error", message: "private billing detail", code: "INSUFFICIENT_QUOTA" }
      : { type: "turn_aborted" };
    vi.spyOn(builder, "build").mockResolvedValue({ run: async function* () { yield terminal; }, abort() {} } as unknown as IAgentLoop);
    setTestBuilder(builder);
    const session = await agentHost.createSession("result contract");
    const events: AgentEvent[] = [];
    const stop = agentHost.subscribe(session.id, (event) => events.push(event));
    const run = agentHost.startRun("request", session.id);
    try { await run.completion; } finally { stop(); }
    const stored = await agentHost.getSessionStore().get(session.id);
    const result = { status, reason, runId: run.runId, durationMs: expect.any(Number) };
    expect(stored?.metadata.lastRunResult).toMatchObject(result);
    expect(stored?.messages.find((message) => message.presentation?.runResult)?.presentation?.runResult).toMatchObject(result);
    expect(stored?.messages.filter((message) => message.role === "assistant")).toHaveLength(kind === "done" ? 1 : 0);
    expect(events.find((event) => event.type === kind)).toMatchObject({ result });
    if (kind === "done") {
      expect(stored?.messages.at(-1)?.presentation?.composerTurnId).toBe("ca-turn");
      expect(events.find(event => event.type === "done")?.composerTurnId).toBe("ca-turn");
    }
    expect((stored?.metadata.lastRunResult as { usage?: unknown }).usage).toBeUndefined();
    expect(JSON.stringify(stored?.messages)).not.toContain("private billing detail");
  });

  it("keeps the first failed result while preserving a later partial final without duplicates", async () => {
    const builder = new AgentBuilder().withModelProvider(new CapturingModelProvider()).withSemanticSkillMatching(false);
    vi.spyOn(builder, "build").mockResolvedValue({ run: async function* () {
      yield { type: "text_chunk", text: "partial" };
      yield { type: "error", message: "quota exhausted", code: "INSUFFICIENT_QUOTA", usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } };
      yield { type: "done", finalText: "partial final" };
    }, abort() {} } as unknown as IAgentLoop);
    setTestBuilder(builder);
    const session = await agentHost.createSession("first result wins");
    await agentHost.run("request", session.id);
    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.messages).toMatchObject([
      { role: "user", content: "request" },
      { role: "assistant", content: "partial final", presentation: { runResult: { status: "failed", reason: "quota_exceeded", usage: { totalTokens: 9 } } } },
    ]);
    const terminals = stored?.events.filter((event) => event.type === "done" || event.type === "error");
    expect(terminals?.map((event) => "result" in event && event.result)).toEqual([stored?.metadata.lastRunResult, stored?.metadata.lastRunResult]);
  });

  it("moves the result from the user to a reasoning-only message when a partial answer arrives", async () => {
    const builder = new AgentBuilder().withModelProvider(new CapturingModelProvider()).withSemanticSkillMatching(false);
    vi.spyOn(builder, "build").mockResolvedValue({ run: async function* () {
      yield { type: "reasoning_summary_delta", itemId: "reason-1", sectionIndex: 0, delta: "checking" };
      yield { type: "error", message: "quota exhausted", code: "INSUFFICIENT_QUOTA" };
      yield { type: "done", finalText: "partial answer" };
    }, abort() {} } as unknown as IAgentLoop);
    setTestBuilder(builder);
    const session = await agentHost.createSession("single summary owner");
    await agentHost.run("request", session.id);
    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored?.messages.filter((message) => message.presentation?.runResult)).toHaveLength(1);
    expect(stored?.messages[0].presentation?.runResult).toBeUndefined();
    expect(stored?.messages.find((message) => message.content === "partial answer")?.presentation).toMatchObject({
      runResult: { status: "failed", reason: "quota_exceeded" },
    });
  });

  it.each(["throw", "missing", "build"] as const)("settles a %s failure even without an in-band terminal", async (failure) => {
    const builder = new AgentBuilder().withModelProvider(new CapturingModelProvider()).withSemanticSkillMatching(false);
    const error = Object.assign(new Error("private startup failure"), { code: "AUTH_REQUIRED" });
    const build = vi.spyOn(builder, "build");
    if (failure === "build") build.mockRejectedValue(error);
    else build.mockResolvedValue({ run: async function* () {
      if (failure === "throw") throw error;
      yield { type: "thinking", message: "starting" };
    }, abort() {} } as unknown as IAgentLoop);
    setTestBuilder(builder);
    const session = await agentHost.createSession("synthetic result");
    const run = agentHost.startRun("request", session.id);
    if (failure === "build") await expect(run.completion).rejects.toBe(error);
    else await run.completion;
    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored).toMatchObject({ status: "failed", metadata: { lastRunResult: { runId: run.runId, status: "failed", reason: failure === "missing" ? "protocol_error" : "auth_required" } } });
    expect(stored?.messages).toMatchObject([{ role: "user", presentation: { runResult: { status: "failed" } } }]);
  });

  it("does not promote an intermediate selected-agent done to a successful run result", async () => {
    const builder = new AgentBuilder().withModelProvider(new CapturingModelProvider()).withSemanticSkillMatching(false);
    vi.spyOn(builder, "build")
      .mockResolvedValueOnce({ run: async function* () { yield { type: "done", finalText: "first", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }; }, abort() {} } as unknown as IAgentLoop)
      .mockResolvedValueOnce({ run: async function* () { yield { type: "error", message: "quota exceeded", usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } }; }, abort() {} } as unknown as IAgentLoop);
    setTestBuilder(builder);
    const catalog = businessCatalog();
    const first = await catalog.call("createAgentDef", [{ name: "first-result", systemPrompt: "First" }]) as { id: string };
    const second = await catalog.call("createAgentDef", [{ name: "second-result", systemPrompt: "Second" }]) as { id: string };
    const session = await agentHost.createSession("sequential result failure");
    try {
      await agentHost.startRun("request", session.id, undefined, { agentIds: [first.id, second.id] }).completion;
      const stored = await agentHost.getSessionStore().get(session.id);
      expect(stored?.status).toBe("failed");
      expect((stored?.events.find((event) => event.type === "done") as { result?: unknown }).result).toBeUndefined();
      expect(stored?.metadata.lastRunResult).toMatchObject({ status: "failed", usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4, coverage: "partial" } });
      expect(stored?.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
      expect(stored?.messages.find((message) => message.content === "first")?.presentation?.runResult?.status).toBe("failed");
      expect(stored?.messages[0].presentation?.runResult).toBeUndefined();
    } finally { await catalog.agents.delete(first.id); await catalog.agents.delete(second.id); }
  });

  it("preserves a later agent's partial final without changing an earlier agent's answer", async () => {
    const builder = new AgentBuilder().withModelProvider(new CapturingModelProvider()).withSemanticSkillMatching(false);
    vi.spyOn(builder, "build")
      .mockResolvedValueOnce({ run: async function* () { yield { type: "done", finalText: "earlier answer" }; }, abort() {} } as unknown as IAgentLoop)
      .mockResolvedValueOnce({ run: async function* () {
        yield { type: "tool_call", toolCall: { id: "later-tool", name: "lookup", arguments: {} } };
        yield { type: "error", message: "quota exceeded" };
        yield { type: "done", finalText: "later partial answer" };
      }, abort() {} } as unknown as IAgentLoop);
    setTestBuilder(builder);
    const catalog = businessCatalog();
    const first = await catalog.call("createAgentDef", [{ name: "first-partial", systemPrompt: "First" }]) as { id: string };
    const second = await catalog.call("createAgentDef", [{ name: "second-partial", systemPrompt: "Second" }]) as { id: string };
    const session = await agentHost.createSession("partial fragment boundary");
    try {
      await agentHost.startRun("request", session.id, undefined, { agentIds: [first.id, second.id] }).completion;
      const stored = await agentHost.getSessionStore().get(session.id);
      expect(stored?.messages.filter((message) => message.role === "assistant").map((message) => message.content)).toEqual(["earlier answer", "", "later partial answer"]);
      expect(stored?.messages.at(-1)?.presentation?.runResult).toMatchObject({ status: "failed", reason: "quota_exceeded" });
      expect(stored?.messages[0].presentation?.runResult).toBeUndefined();
    } finally { await catalog.agents.delete(first.id); await catalog.agents.delete(second.id); }
  });

  it("marks dispatched usage partial and reports a user stop as cancelled rather than failed", async () => {
    const builder = new AgentBuilder().withModelProvider(new CapturingModelProvider()).withSemanticSkillMatching(false);
    let stop = false;
    vi.spyOn(builder, "build").mockResolvedValue({ run: async function* () {
      yield { type: "agent_dispatch", agentName: "worker", task: "work" };
      if (stop) agentHost.abort(session.id);
      yield { type: "done", finalText: stop ? "" : "answer", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, coverage: "complete" } };
    }, abort() {} } as unknown as IAgentLoop);
    setTestBuilder(builder);
    const session = await agentHost.createSession("delegated coverage");
    await agentHost.run("delegate", session.id);
    expect((await agentHost.getSessionStore().get(session.id))?.metadata.lastRunResult).toMatchObject({ status: "completed", usage: { totalTokens: 7, coverage: "partial" } });
    stop = true;
    const settled = vi.fn();
    const previous = agentHost.onRunSettled;
    agentHost.onRunSettled = settled;
    try {
      await agentHost.run("stop delegate", session.id);
      expect((await agentHost.getSessionStore().get(session.id))?.metadata.lastRunResult).toMatchObject({ status: "cancelled", reason: "user_cancelled" });
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ failed: false }));
    } finally { agentHost.onRunSettled = previous; }
  });

  it("starts an explicitly configured Skill through the persistent shared run contract", async () => {
    process.env.AGENT_WEB_ROOTS = realpathSync(isolatedAgentData.directory);
    const catalog = businessCatalog();
    const timestamp = new Date().toISOString();
    await agentHost.getProjectStore().create({
      id: "configured-project",
      name: "Configured Project",
      description: isolatedAgentData.directory,
      created: timestamp,
      updated: timestamp,
    });
    await catalog.call("saveSkill", [{
      name: "configured-skill",
      description: "Configured behavior",
      triggers: ["/configured"],
      prompt: "Return configured output",
    }]);
    await catalog.agents.create({
      id: "configured-agent",
      name: "Configured Agent",
      description: "Runtime-configured behavior",
      systemPrompt: "Use the configured capabilities",
      contextPlaceholders: [],
      capabilities: {
        profileId: "",
        enabledTools: ["skill_load"],
        enabledSkills: ["configured-skill"],
        enabledMCPServers: [],
      },
      isDefault: false,
      created: timestamp,
      updated: timestamp,
    });
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "text_chunk", text: "configured response" },
      { type: "text_done" },
    ]];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));

    const response = await runAgent(new Request("http://test/api/agent/run", {
      method: "POST",
      body: JSON.stringify({
        input: "/configured",
        agentId: "configured-agent",
        skillName: "configured-skill",
        projectId: "configured-project",
        title: "Configured run",
        metadata: { callerId: "test-flow" },
        context: { intent: "configured" },
        source: "flow-studio",
      }),
    }));

    expect(response.status).toBe(200);
    const started = await response.json() as { sessionId: string; runId: string; streamUrl: string };
    expect(started).toMatchObject({ runId: expect.any(String), streamUrl: `/api/agent/stream?sessionId=${started.sessionId}` });
    for (let attempt = 0; attempt < 200 && agentHost.isSessionRunning(started.sessionId); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(agentHost.isSessionRunning(started.sessionId)).toBe(false);
    await expect(agentHost.getSessionStore().get(started.sessionId)).resolves.toMatchObject({
      projectId: "configured-project",
      title: "Configured run",
      status: "completed",
      metadata: {
        source: "flow-studio",
        callerId: "test-flow",
        agentId: "configured-agent",
        skillName: "configured-skill",
      },
      messages: [
        { role: "user", content: "/configured" },
        { role: "assistant", content: "configured response" },
      ],
    });
    expect(provider.messages.find((message) => message.role === "system")?.content)
      .toContain("## Skill: configured-skill");
  });

  it("routes the Bot conversation to its selected engine and keeps one visible chat", async () => {
    const nativeThread = "runtime:codex:cHJpdmF0ZS1ib3Q";
    botRuntime.create.mockImplementationOnce(async () => ({ id: nativeThread }) as never);
    botRuntime.run.mockImplementationOnce(async function* () {
      yield { type: "text_chunk", text: "Codex Bot reply" } as never;
      yield { type: "done", finalText: "Codex Bot reply" } as never;
    });
    botRuntime.run.mockImplementationOnce(async function* () {
      yield { type: "text_chunk", text: "Same Codex thread" } as never;
      yield { type: "done", finalText: "Same Codex thread" } as never;
    });
    const bot = await createPersonalAgentBot({
      name: "Project Bot", instructions: "Follow the user's project rules",
      memory: "The user prefers concise replies", skills: [], projectIds: [],
    });
    const defaultProfile = readPersonalAgentProfile(bot.id);
    const session = await openPersonalAgentSession(bot.id);
    await agentHost.getSessionStore().addMessage(session.id, { role: "assistant", content: "Earlier CA response" });
    expect(updatePersonalAgentProfile(bot.id, { ...defaultProfile, conversationEngine: "codex" }, defaultProfile)).toBe(true);
    expect(readPersonalAgentProfile(bot.id).conversationEngine).toBe("codex");
    await agentHost.startRun("Use the new engine", session.id).completion;
    await agentHost.startRun("Continue with it", session.id).completion;

    expect(botRuntime.create).toHaveBeenCalledTimes(1);
    expect(botRuntime.create).toHaveBeenCalledWith(expect.objectContaining({ agentType: "codex" }));
    expect(botRuntime.setPermissionMode).toHaveBeenCalledWith(nativeThread, "full-access");
    expect(botRuntime.run.mock.calls.map(([id]) => id)).toEqual([nativeThread, nativeThread]);
    expect(botRuntime.run).toHaveBeenCalledWith(nativeThread, expect.any(String), undefined, undefined, undefined, "desktop", { allowBotTools: "delegate", botMemoryId: bot.id });
    expect(botRuntime.run.mock.calls[0]?.[1]).toContain("Earlier CA response");
    expect(botRuntime.run.mock.calls[0]?.[1]).toContain("Follow the user's project rules");
    expect(botRuntime.run.mock.calls[0]?.[1]).toContain("The user prefers concise replies");
    expect(botRuntime.run.mock.calls[1]?.[1]).not.toContain("Earlier CA response");
    const visible = await agentHost.getSessionStore().get(session.id);
    expect(visible?.messages.filter(message => message.role === "assistant").map(message => message.content))
      .toEqual(["Earlier CA response", "Codex Bot reply", "Same Codex thread"]);
    expect(visible?.metadata.personalAgentRuntimeIds).toEqual([nativeThread]);
    expect(collaborationSessionIds()).toContain(nativeThread);
    const direct = await getSession(new Request("http://localhost/api/sessions/" + nativeThread), { params: { id: nativeThread } });
    expect(direct.status).toBe(403);

    const selected = readPersonalAgentProfile(bot.id);
    expect(updatePersonalAgentProfile(bot.id, { ...selected, memoryEnabled: false }, selected)).toBe(true);
    const nativeWithoutMemory = "runtime:codex:bWVtb3J5LW9mZg";
    botRuntime.create.mockImplementationOnce(async () => ({ id: nativeWithoutMemory }) as never);
    botRuntime.run.mockImplementationOnce(async function* () {
      yield { type: "done", finalText: "Native memory disabled" } as never;
    });
    await agentHost.startRun("Continue without memory", session.id).completion;
    expect(botRuntime.run.mock.calls[2]?.[0]).toBe(nativeWithoutMemory);
    expect(botRuntime.run.mock.calls[2]?.[1]).not.toContain("The user prefers concise replies");
    expect(botRuntime.run).toHaveBeenLastCalledWith(nativeWithoutMemory, expect.any(String), undefined, undefined, undefined,
      "desktop", { allowBotTools: "delegate", botMemoryId: undefined });
    expect(botRuntime.run.mock.calls[2]?.[1]).toContain("Same Codex thread");

    const disabled = readPersonalAgentProfile(bot.id);
    expect(updatePersonalAgentProfile(bot.id, { ...disabled, conversationEngine: "customer-agent" }, disabled)).toBe(true);
    const settings = sharedSettings();
    const database = getDatabase(isolatedAgentData.directory).db;
    const previous = database.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "text_chunk", text: "CA Bot reply" }, { type: "text_done" }],
      [{ type: "text_chunk", text: "CA Bot reply with memory" }, { type: "text_done" }],
    ];
    const withModel = vi.spyOn(AgentBuilder.prototype, "withModel").mockImplementation(function (this: AgentBuilder) {
      return this.withModelProvider(provider);
    });
    try {
      settings.save({
        profiles: [{ id: "bot-switch-fixture", name: "CA test", modelId: "fixture", provider: "openai", apiKey: "fixture", baseUrl: "" }],
        activeProfileId: "bot-switch-fixture",
      });
      await agentHost.startRun("Back to CA", session.id).completion;
      const reverted = await agentHost.getSessionStore().get(session.id);
      expect(reverted?.messages.at(-1)?.content).toBe("CA Bot reply");
      expect(reverted?.metadata.personalAgentRuntime).toBeUndefined();
      expect(botRuntime.run).toHaveBeenCalledTimes(3);
      expect(provider.messages.some(message => message.content.includes("Same Codex thread"))).toBe(true);
      expect(provider.messages.find(message => message.role === "system")?.content).not.toContain("The user prefers concise replies");
      expect(provider.options?.tools?.map(tool => tool.name)).not.toContain("memory_save");

      const current = readPersonalAgentProfile(bot.id);
      expect(updatePersonalAgentProfile(bot.id, { ...current, memoryEnabled: true }, current)).toBe(true);
      await agentHost.startRun("Enable memory again", session.id).completion;
      expect(provider.messages.find(message => message.role === "system")?.content).toContain("The user prefers concise replies");
      expect(provider.options?.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(["memory_search", "memory_save", "memory_forget"]));
    } finally {
      withModel.mockRestore();
      database.transaction(() => {
        database.prepare("DELETE FROM settings").run();
        const restore = database.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
        for (const row of previous) restore.run(row.key, row.value);
      })();
    }
  });

  it("executes local commands and files by default, then enforces this Bot's restricted next run", async () => {
    const directory = isolatedAgentData.directory;
    const database = getDatabase(directory).db;
    const before = database.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
    const provider = new CapturingModelProvider();
    const withModel = vi.spyOn(AgentBuilder.prototype, "withModel").mockImplementation(function (this: AgentBuilder) {
      return this.withModelProvider(provider);
    });
    const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent[] => [
      { type: "tool_call", toolCall: { id, name, arguments: args } }, { type: "text_done" },
    ];
    const done: StreamEvent[] = [{ type: "text_chunk", text: "finished" }, { type: "text_done" }];
    try {
      sharedSettings().save({
        profiles: [{ id: "local-bot", name: "Local test", modelId: "fixture", provider: "openai", apiKey: "fixture", baseUrl: "" }],
        activeProfileId: "local-bot",
      });
      const bot = await createPersonalAgentBot({
        name: "Local Bot", instructions: "", memory: "", skills: [], projectIds: [], computerEnabled: false,
      });
      const session = await openPersonalAgentSession(bot.id);
      const file = join(directory, "local-bot.txt");
      provider.eventBatches = [
        call("write", "write_file", { file_path: file, content: "before" }),
        call("edit", "str_replace", { file_path: file, old_string: "before", new_string: "after" }),
        call("read", "read_file", { file_path: file }),
        call("shell", "bash", { command: "printf local-shell-ok" }), done,
      ];
      await agentHost.startRun("local file task", session.id).completion;
      const tools = provider.options?.tools?.map(t => t.name);
      expect(tools).toEqual(expect.arrayContaining(["read_file", "write_file", "str_replace", "apply_patch", "bash", "session_history", "personal_agent_dispatch"]));
      expect(tools).not.toContain("computer");
      expect(provider.messages[0].content).toContain("优先使用已启用的命令或文件工具");
      expect(readFileSync(file, "utf8")).toBe("after");
      expect(provider.messages.find(m => m.toolCallId === "read")?.content).toContain("after");
      expect(provider.messages.find(m => m.toolCallId === "shell")?.content).toContain("local-shell-ok");

      const previous = readPersonalAgentProfile(bot.id);
      const root = join(directory, "allowed");
      mkdirSync(root, { recursive: true });
      expect(updatePersonalAgentProfile(bot.id, {
        ...previous, delegationEnabled: false,
        localTools: { shell: false, read: true, write: true, directories: [root], mode: "full-access" },
      }, previous)).toBe(true);
      const forbidden = join(directory, "forbidden.txt");
      provider.eventBatches = [
        call("forbidden", "write_file", { file_path: forbidden, content: "no" }),
        call("outside", "read_file", { file_path: file }),
        call("fabricated", "bash", { command: "printf unexpected" }),
        call("allowed", "write_file", { file_path: join(root, "ok.txt"), content: "ok" }), done,
      ];
      await agentHost.startRun("restricted task", session.id).completion;
      const restricted = provider.options?.tools?.map(t => t.name);
      for (const name of ["bash", "personal_agent_dispatch", "personal_agent_schedule", "bot_delegate", "computer"]) {
        expect(restricted).not.toContain(name);
      }
      expect(existsSync(forbidden)).toBe(false);
      expect(readFileSync(join(root, "ok.txt"), "utf8")).toBe("ok");
      for (const id of ["outside", "forbidden", "fabricated"]) {
        expect(provider.messages.find(m => m.toolCallId === id)?.isError).toBe(true);
      }
    } finally {
      withModel.mockRestore();
      database.transaction(() => {
        database.prepare("DELETE FROM settings").run();
        const restore = database.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
        for (const row of before) restore.run(row.key, row.value);
      })();
    }
  }, 20000);

  it("uses the Bot chat's selected model for that run and falls back to the shared model on the next run", async () => {
    const settings = sharedSettings();
    const previous = settings.read();
    const profiles = ["shared-default", "legacy-bot-default", "chat-override"].map(id => ({
      id, name: id, modelId: id, provider: "openai", apiKey: "test", baseUrl: "",
    }));
    const model = vi.spyOn(AgentBuilder.prototype, "withModel").mockImplementation(function (this: AgentBuilder) {
      return this.withModelProvider(new CapturingModelProvider());
    });
    try {
      settings.save({ profiles, activeProfileId: "shared-default" });
      const bot = await createPersonalAgentBot({
        name: "Bot with a legacy model setting", modelProfileId: "legacy-bot-default",
        instructions: "", memory: "", projectIds: [], skills: [],
      });
      const session = await openPersonalAgentSession(bot.id);

      await agentHost.startRun("Use the chat selection", session.id, undefined, { profileId: "chat-override" }).completion;
      await agentHost.startRun("Follow the shared default", session.id).completion;

      expect(model.mock.calls.map(([, options]) => options.modelId)).toEqual(["chat-override", "shared-default"]);
      expect(readPersonalAgentProfile(bot.id).modelProfileId).toBe("legacy-bot-default");
      expect(settings.read().activeProfileId).toBe("shared-default");
    } finally {
      settings.store.saveAll(previous);
    }
  });

  it("routes a request using the Bot directory and runs it in the receiving Bot's model and identity", async () => {
    const settings = sharedSettings();
    const previous = settings.read();
    const profiles = ["router-fixture", "receiver-fixture"].map(id => ({
      id, name: id, modelId: id, provider: "openai", apiKey: "test", baseUrl: "",
    }));
    const router = new CapturingModelProvider();
    const receiver = new CapturingModelProvider();
    const task = "请审查发布步骤";
    const role = "你是发布审查专员，负责评审发布步骤";
    receiver.eventBatches = [[{ type: "text_chunk", text: "审查完成" }, { type: "text_done" }]];
    const model = vi.spyOn(AgentBuilder.prototype, "withModel").mockImplementation(function (this: AgentBuilder, _provider, options) {
      return this.withModelProvider(options.modelId === "receiver-fixture" ? receiver : router);
    });
    const runs = vi.spyOn(agentHost, "startRun");
    let routerStep = 0;
    vi.spyOn(router, "streamChat").mockImplementation(async function* (messages) {
      const step = routerStep++;
      if (step === 0) yield { type: "tool_call", toolCall: { id: "routing-list", name: "personal_agent_bots", arguments: {} } };
      else if (step === 1) {
        const directory = JSON.parse([...messages].reverse().find(message => message.role === "tool")!.content) as { botId: string; role: string }[];
        const match = directory.find(candidate => candidate.role === role)!;
        yield { type: "tool_call", toolCall: { id: "route-specialist", name: "personal_agent_delegate", arguments: { botId: match.botId, task } } };
      } else yield { type: "text_chunk", text: "已交给发布审查专员" };
      yield { type: "text_done" };
    });
    try {
      settings.save({ profiles, activeProfileId: "router-fixture" });
      const bot = await createPersonalAgentBot({
        name: "发布审查专员", modelProfileId: "receiver-fixture", instructions: role, memory: "接收方专用记忆", projectIds: [], skills: [],
      });
      const source = await openPersonalAgentSession(undefined, undefined, "派发测试");
      const started = await runAgent(new Request("http://localhost/api/agent/run", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agentroam-device-id": "fixture" },
        body: JSON.stringify({
          input: task, sessionId: source.id,
          metadata: { personalAgentBotId: bot.id, delegatedByPersonalAgentSession: "injected", delegatedPersonalAgentName: "injected" },
        }),
      }));
      expect(started.status).toBe(200);
      await runs.mock.results[0]!.value.completion;
      const saved = await agentHost.getSessionStore().get(source.id);
      expect(saved?.metadata.personalAgentBotId).toBe("personal-agent");
      expect(saved?.metadata.delegatedByPersonalAgentSession).toBeUndefined();
      expect(saved?.metadata.delegatedPersonalAgentName).toBeUndefined();
      const [delegated] = listPersonalAgentConversations(bot).filter(conversation => !conversation.main);
      expect(delegated?.id).toMatch(/^personal-agent:delegated-/);
      expect(runs.mock.calls[1]?.[1]).toBe(delegated!.id);
      await runs.mock.results[1]!.value.completion;
      expect(model.mock.calls.map(([, options]) => options.modelId)).toEqual(["router-fixture", "receiver-fixture"]);
      expect(receiver.messages.find(message => message.role === "system")?.content).toContain(role);
      expect(receiver.messages.find(message => message.role === "system")?.content).toContain("接收方专用记忆");
      expect(receiver.options?.tools?.map(tool => tool.name)).not.toContain("personal_agent_delegate");
      expect(receiver.options?.tools?.map(tool => tool.name)).not.toContain("bot_schedule");
      expect(receiver.messages[0].content).not.toContain("用 bot_schedule");
      expect(receiver.messages[0].content).toContain("当前会话无法管理本 Bot 的日历任务");
      await expect(agentHost.getSessionStore().get(delegated!.id)).resolves.toMatchObject({
        status: "completed",
        messages: [{ role: "user", content: task }, { role: "assistant", content: "审查完成" }],
      });
    } finally {
      settings.store.saveAll(previous);
    }
  }, 15_000);

  it("lets a specialist Bot call another opted-in Bot from a normal conversation", async () => {
    const settings = sharedSettings();
    const previous = settings.read();
    const profiles = ["peer-source", "peer-target"].map(id => ({
      id, name: id, modelId: id, provider: "openai", apiKey: "test", baseUrl: "",
    }));
    const sourceModel = new CapturingModelProvider();
    const targetModel = new CapturingModelProvider();
    vi.spyOn(AgentBuilder.prototype, "withModel").mockImplementation(function (this: AgentBuilder, _provider, options) {
      return this.withModelProvider(options.modelId === "peer-target" ? targetModel : sourceModel);
    });
    try {
      settings.save({ profiles, activeProfileId: "peer-source" });
      const caller = await createPersonalAgentBot({ name: "整理 Bot", instructions: "", memory: "", projectIds: [], skills: [] });
      const receiver = await createPersonalAgentBot({
        name: "核对 Bot", modelProfileId: "peer-target", allowAgentDelegation: true, instructions: "核对资料", memory: "", projectIds: [], skills: [],
      });
      const source = await openPersonalAgentSession(caller.id);
      const store = agentHost.getSessionStore();
      const saved = (await store.get(source.id))!;
      await store.update(source.id, { metadata: { ...saved.metadata, permissionMode: "full-access" } });
      sourceModel.eventBatches = [
        [{ type: "tool_call", toolCall: { id: "peer-call", name: "bot_delegate",
          arguments: { botId: receiver.id, requestId: "peer-request", task: "核对这份资料" } } }, { type: "text_done" }],
        [{ type: "text_chunk", text: "已交给核对 Bot" }, { type: "text_done" }],
      ];
      targetModel.eventBatches = [[{ type: "text_chunk", text: "资料核对完成" }, { type: "text_done" }]];
      await agentHost.startRun("请让核对 Bot 查一下", source.id).completion;
      const [delegated] = listPersonalAgentConversations(receiver).filter(conversation => !conversation.main);
      expect(delegated?.id).toMatch(/^personal-agent:delegated-/);
      expect(sourceModel.options?.tools?.map(tool => tool.name)).not.toContain("bot_delete");
      expect(sourceModel.options?.tools?.map(tool => tool.name)).toContain("bot_schedule");
      expect(sourceModel.messages[0].content).toContain("用 bot_schedule");
      await vi.waitFor(async () => {
        const session = await store.get(delegated!.id);
        expect(session?.metadata.delegatedByPersonalAgentSession).toBe(source.id);
        expect(session?.messages).toEqual([
          expect.objectContaining({ role: "user", content: "核对这份资料" }),
          expect.objectContaining({ role: "assistant", content: "资料核对完成" }),
        ]);
      });
      expect(targetModel.options?.tools?.map(tool => tool.name)).not.toContain("bot_schedule");
      expect(targetModel.messages[0].content).not.toContain("用 bot_schedule");
      expect(targetModel.options?.tools?.map(tool => tool.name)).toContain("bot_delegate_status");
    } finally {
      settings.store.saveAll(previous);
    }
  }, 15_000);

  it("schedules through the model and wakes the same Bot conversation with its current model and memory", async () => {
    const settings = sharedSettings(), before = settings.read();
    const provider = new CapturingModelProvider();
    const model = vi.spyOn(AgentBuilder.prototype, "withModel").mockImplementation(function (this: AgentBuilder) {
      return this.withModelProvider(provider);
    });
    const { todos, scheduler } = todoServices();
    const at = Date.now() + 60000;
    const action = (id: string, args: Record<string, unknown>): StreamEvent[] => [
      { type: "tool_call", toolCall: { id, name: "bot_schedule", arguments: args } }, { type: "text_done" },
    ];
    try {
      const profiles = ["before", "after"].map(id => ({ id, name: id, modelId: id, provider: "openai", apiKey: "fixture", baseUrl: "" }));
      settings.save({ profiles, activeProfileId: "before" });
      const bot = await createPersonalAgentBot({ name: "日报", instructions: "", memory: "", skills: [], projectIds: [],
        delegationEnabled: false, agentTypes: [], modelProfileId: "before" });
      const chat = await openPersonalAgentSession(bot.id, undefined, "晨报");
      provider.eventBatches = [
        action("schedule", { action: "create", title: "日报", task: "汇总今日更新", requestId: "new", at: new Date(at).toISOString() }),
        [{ type: "text_chunk", text: "已安排" }, { type: "text_done" }],
        action("report", { action: "report", outcome: "succeeded", summary: "生成一份日报" }),
        [{ type: "text_chunk", text: "今日更新已汇总" }, { type: "text_done" }],
      ];
      await agentHost.run("请定时汇总今日更新", chat.id);
      const result = provider.messages.find(m => m.toolCallId === "schedule");
      expect(result?.isError, result?.content).not.toBe(true);
      const { taskId } = JSON.parse(result!.content);
      const profile = readPersonalAgentProfile(bot.id);
      expect(updatePersonalAgentProfile(bot.id, { ...profile, modelProfileId: "after", memory: "记住只列三条" }, profile)).toBe(true);
      expect(scheduler.tick(at).queued).toBe(1);
      await Promise.all([dispatchScheduledTodos(), dispatchScheduledTodos()]);
      await vi.waitFor(() => expect(agentHost.isSessionRunning(chat.id)).toBe(false), { timeout: 8000 });
      await dispatchScheduledTodos();
      expect(model.mock.calls.at(-1)?.[1].modelId).toBe("after");
      expect(provider.messages[0].content).toContain("记住只列三条");
      expect(provider.messages[0].content).toContain("action=report");
      expect(provider.messages.find(m => m.toolCallId === "report")).toMatchObject({ content: expect.stringContaining("succeeded") });
      const detail = todos.get(taskId, anonymousPrincipal().userId);
      expect(detail.executions).toMatchObject([{ sessionId: chat.id, status: "succeeded", summary: "生成一份日报" }]);
      expect(detail.task.status).toBe("completed");
      const messages = (await agentHost.getSessionStore().get(chat.id))!.messages;
      expect(messages.filter(m => m.role === "user")).toHaveLength(2);
      expect(messages.at(-1)?.content).toBe("今日更新已汇总");
    } finally {
      settings.store.saveAll(before);
    }
  }, 20000);

  it("wakes the default Bot on the real server timer without a client and requires an explicit success report", async () => {
    const worker = globalThis as typeof globalThis & { __todoWorker?: ReturnType<typeof setInterval> };
    expect(worker.__todoWorker).toBeUndefined();
    const settings = sharedSettings(), before = settings.read();
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[{ type: "text_chunk", text: "无法核实结果" }, { type: "text_done" }]];
    vi.spyOn(AgentBuilder.prototype, "withModel").mockImplementation(function (this: AgentBuilder) {
      return this.withModelProvider(provider);
    });
    try {
      settings.save({ profiles: [{ id: "clock", name: "Clock", modelId: "clock", provider: "openai", apiKey: "fixture", baseUrl: "" }],
        activeProfileId: "clock" });
      const chat = await openPersonalAgentSession();
      const { taskId } = await callBotSessionTool("bot_schedule", { action: "create", requestId: "clock",
        title: "定时检查", task: "查询进度", at: new Date(Date.now() + 700).toISOString() }, chat.id) as { taskId: string };
      startTodoWorkers();
      await vi.waitFor(() => {
        const { executions } = todoServices().todos.get(taskId, anonymousPrincipal().userId);
        expect(executions).toMatchObject([{ status: "needs_review", sessionId: chat.id }]);
      }, { timeout: 8000, interval: 100 });
      expect((await agentHost.getSessionStore().get(chat.id))?.messages.at(-1)?.content).toBe("无法核实结果");
    } finally {
      clearInterval(worker.__todoWorker);
      delete worker.__todoWorker;
      settings.store.saveAll(before);
    }
  }, 12000);

  it.each(NATIVE_AGENT_TYPES)("runs a scheduled Bot through its own %s engine without delegation", async engine => {
    const bot = await createPersonalAgentBot({ name: "定时检查", instructions: "检查更新", memory: "短回复", skills: [],
      projectIds: [], conversationEngine: engine, delegationEnabled: false, agentTypes: [] });
    const chat = await openPersonalAgentSession(bot.id);
    const at = Date.now() + 60000;
    const { taskId } = await callBotSessionTool("bot_schedule", { action: "create", title: "检查", task: "输出最新情况",
      requestId: "create", at: new Date(at).toISOString() }, chat.id) as { taskId: string };
    const nativeId = "runtime:" + engine + ":" + bot.id;
    botRuntime.create.mockImplementationOnce(async () => ({ id: nativeId }) as never);
    botRuntime.run.mockImplementationOnce(async function* (id, input) {
      expect(id).toBe(nativeId);
      expect(input).toContain("短回复");
      expect(input).toContain("action=report");
      expect(input).toContain("输出最新情况");
      await expect(callBotSessionTool("bot_schedule", { action: "create", title: "递归", task: "递归",
        requestId: "recursive", cron: "* * * * *" }, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await callBotSessionTool("bot_schedule", { action: "report", outcome: "succeeded", summary: "检查完毕" }, id);
      yield { type: "text_chunk", text: "回复来自 " + engine } as never;
      yield { type: "done", finalText: "回复来自 " + engine } as never;
    });
    const { todos, scheduler } = todoServices();
    expect(scheduler.tick(at).queued).toBe(1);
    await dispatchScheduledTodos();
    await vi.waitFor(() => expect(agentHost.isSessionRunning(chat.id)).toBe(false));
    await dispatchScheduledTodos();
    expect(botRuntime.create).toHaveBeenLastCalledWith(expect.objectContaining({ agentType: engine, botTools: "self" }));
    expect(todos.get(taskId, anonymousPrincipal().userId).executions).toMatchObject([{ status: "succeeded", sessionId: chat.id }]);
    expect((await agentHost.getSessionStore().get(chat.id))?.messages.at(-1)?.content).toBe("回复来自 " + engine);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    await businessCatalog().agents.delete("configured-agent");
    await businessCatalog().skills.delete("configured-skill");
    await agentHost.getProjectStore().delete("configured-project");
    await agentHost.getProjectStore().delete("agent-host-cwd-test");
  });

  it("stores the shared AgentHost on globalThis so answer routes can see pending questions from run routes", () => {
    expect((globalThis as unknown as { __agentHost?: unknown }).__agentHost).toBe(agentHost);
  });

  it("registers remote tools through the server route and exposes them through the runtime builder", async () => {
    process.env.AGENT_REMOTE_TOOLS_REGISTER_TOKEN = "test-token";
    const provider = new CapturingModelProvider();
    setTestBuilder(new AgentBuilder().withModelProvider(provider));

    const response = await registerRemoteTools(new Request("http://test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({ projectId: "kid-earth-learning", tools: [kidEarthTool] }),
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, tools: [{ scheme: "create_kid_earth_course" }] });

    const session = await agentHost.createSession("remote tools runtime test", "kid-earth-learning");
    const agent = await agentHost.getRunPlan().withRemoteToolStore(agentHost.getRemoteToolStore(), "kid-earth-learning").build();
    for await (const event of agent.run("生成课程", session.id)) {
      if (event.type === "done") break;
    }

    const remoteToolDefinition = provider.options?.tools?.find((tool) => tool.name === "remote_project_action");
    expect(remoteToolDefinition?.description).toContain("create_kid_earth_course");
    expect(provider.messages.find((message) => message.role === "system")?.content).toContain("create_kid_earth_course");
  });

  it("stores projectId from the sessions API", async () => {
    const response = await createSession(new Request("http://test/api/sessions", {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({ title: "课程创建", projectId: "kid-earth-learning" }),
    }));

    expect(response.status).toBe(201);
    const session = await response.json();
    expect(session).toMatchObject({ title: "课程创建", projectId: "kid-earth-learning" });
    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({ projectId: "kid-earth-learning" });
  });

  it("defaults permission mode to full access and persists session updates", async () => {
    const session = await agentHost.createSession("permission mode test");
    expect(session.metadata.permissionMode).toBe("full-access");

    const response = await updateSession(new Request(`http://test/api/sessions/${session.id}`, {
      method: "PATCH",
      body: JSON.stringify({ permissionMode: "request-approval" }),
    }), { params: { id: session.id } });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: session.id,
      permissionMode: "request-approval",
      metadata: { permissionMode: "request-approval" },
    });
    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      metadata: { permissionMode: "request-approval" },
    });
  });

  it("persists the first input as the title only for newly marked placeholder sessions", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "text_done" }],
      [{ type: "text_done" }],
      [{ type: "text_done" }],
      [{ type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));

    const placeholder = await agentHost.createSession("新会话");
    expect(placeholder.metadata.autoTitleFromFirstMessage).toBe(true);
    await agentHost.run("第一条消息", placeholder.id);
    await agentHost.run("后续消息", placeholder.id);
    await expect(agentHost.getSessionStore().get(placeholder.id)).resolves.toMatchObject({
      title: "第一条消息",
      metadata: { permissionMode: "full-access" },
    });

    const explicit = await agentHost.createSession("显式标题");
    await agentHost.run("不能覆盖显式标题", explicit.id);
    await expect(agentHost.getSessionStore().get(explicit.id)).resolves.toMatchObject({ title: "显式标题" });

    const now = new Date().toISOString();
    const historicalId = crypto.randomUUID();
    await agentHost.getSessionStore().create({
      id: historicalId,
      projectId: "",
      title: "新会话",
      status: "idle",
      messages: [],
      events: [],
      created: now,
      updated: now,
      metadata: { permissionMode: "full-access" },
    });
    await agentHost.run("不能回填历史会话", historicalId);
    await expect(agentHost.getSessionStore().get(historicalId)).resolves.toMatchObject({ title: "新会话" });
  }, 15_000);

  it("rejects invalid permission modes", async () => {
    const session = await agentHost.createSession("invalid permission mode test");
    const response = await updateSession(new Request(`http://test/api/sessions/${session.id}`, {
      method: "PATCH",
      body: JSON.stringify({ permissionMode: "anything" }),
    }), { params: { id: session.id } });
    expect(response.status).toBe(400);
  });

  it("resolves a registered project path and rejects a missing project", async () => {
    const store = agentHost.getProjectStore();
    const id = "agent-host-cwd-test";
    // 允许根默认是 $HOME，而仓库可能位于任意卷（如外置盘）；把 cwd 显式
    // 加入 AGENT_WEB_ROOTS，测试才不依赖检出路径的位置。
    const previousRoots = process.env.AGENT_WEB_ROOTS;
    process.env.AGENT_WEB_ROOTS = [previousRoots, process.cwd()].filter(Boolean).join(":");
    try {
      const existing = await store.get(id);
      if (existing) await store.update(id, { description: process.cwd() });
      else {
        const now = new Date().toISOString();
        await store.create({ id, name: "cwd test", description: process.cwd(), created: now, updated: now });
      }

      await expect(agentHost.resolveProjectWorkingDirectory(id, true)).resolves.toBe(process.cwd());
      await expect(agentHost.resolveProjectWorkingDirectory("missing-project", true)).rejects.toMatchObject({
        code: "PROJECT_NOT_FOUND",
        status: 404,
      });
    } finally {
      if (previousRoots === undefined) delete process.env.AGENT_WEB_ROOTS;
      else process.env.AGENT_WEB_ROOTS = previousRoots;
    }
  });

  it("can use a registered project in a custom installation outside the configured runtime roots", async () => {
    const installation = join(isolatedAgentData.directory, "custom-installation");
    const directory = join(installation, "project");
    mkdirSync(directory, { recursive: true });
    vi.stubEnv("AGENTROAM_DATA_DIR", installation);
    vi.stubEnv("AGENT_WEB_ROOTS", process.cwd());
    try {
      const id = "agent-host-installation-project";
      const now = new Date().toISOString();
      await agentHost.getProjectStore().create({
        id, name: "Installation project", description: directory, created: now, updated: now,
      });
      await expect(agentHost.resolveProjectWorkingDirectory(id, true)).resolves.toBe(realpathSync(directory));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("filters session listing by projectId", async () => {
    await createSession(new Request("http://test/api/sessions", {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({ title: "项目 A", projectId: "project-a" }),
    }));
    await createSession(new Request("http://test/api/sessions", {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({ title: "项目 B", projectId: "project-b" }),
    }));

    const response = await listSessions(new Request("http://test/api/sessions?projectId=project-a", {
      headers: { authorization: "Bearer test-token" },
    }));

    expect(response.status).toBe(200);
    const sessions = await response.json();
    expect(sessions).toEqual(expect.arrayContaining([expect.objectContaining({ title: "项目 A", projectId: "project-a" })]));
    expect(sessions).not.toEqual(expect.arrayContaining([expect.objectContaining({ title: "项目 B", projectId: "project-b" })]));
  });

  it("scopes emitted events to the subscribed session", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "scope-call", name: "lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [
        { type: "text_chunk", text: "Only A" },
        { type: "text_done" },
      ],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider));
    const sessionA = await agentHost.createSession("session A");
    const sessionB = await agentHost.createSession("session B");
    const eventsA: unknown[] = [];
    const eventsB: unknown[] = [];
    const subscribe = agentHost.subscribe as unknown as (
      sessionId: string,
      listener: (event: unknown) => void,
    ) => () => void;
    const unsubscribeA = subscribe.call(agentHost, sessionA.id, (event) => eventsA.push(event));
    const unsubscribeB = subscribe.call(agentHost, sessionB.id, (event) => eventsB.push(event));

    await agentHost.run("hello A", sessionA.id);
    unsubscribeA();
    unsubscribeB();

    expect(eventsA).toEqual(expect.arrayContaining([expect.objectContaining({ type: "done", finalText: "Only A" })]));
    expect(eventsB).toEqual([]);
  });

  it("delivers a switch handoff to legacy CA on its next accepted run", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "text_chunk", text: "Continued" }, { type: "text_done" }],
      [{ type: "text_chunk", text: "Again" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider));
    const session = await agentHost.createSession("Switch target");
    const repository = getEngineSwitchRepository();
    repository.handoffs.insert({
      id: `handoff:${session.id}`, threadKey: `thread:${session.id}`, fromSessionId: "runtime:codex:YWJj",
      toSessionId: session.id, fromAgentType: "codex", toAgentType: "customer-agent",
      strategy: "full", summaryText: "Codex finished the previous edit", omittedHistoryIds: [],
      status: "pending", createdBy: "system", created: new Date().toISOString(), consumedAt: null,
    });
    await agentHost.run("Continue the work", session.id);
    expect(provider.messages.some(message => message.content.includes("Codex finished the previous edit"))).toBe(true);
    expect(repository.handoffs.pendingForSession(session.id)).toBeNull();
    expect((await agentHost.getSessionStore().get(session.id))?.messages.filter(message => message.role === "user")
      .map(message => message.content)).toEqual(["Continue the work"]);

    await agentHost.run("Follow up", session.id);
    expect(provider.messages.some(message => message.content.includes("Codex finished the previous edit"))).toBe(false);
  });

  it("rejects sends to a CA session after its conversation has switched to Codex", async () => {
    const session = await agentHost.createSession("Inactive CA phase");
    const repository = getEngineSwitchRepository();
    const codex = "runtime:codex:YWJj";
    const threadKey = `thread:${session.id}`;
    const at = new Date().toISOString();
    repository.records.append({
      id: `switch:${session.id}`, threadKey, fromSessionId: session.id, fromAgentType: "customer-agent",
      toSessionId: codex, toAgentType: "codex", strategy: "create", handoffId: null, coveredThroughHistoryId: null, at,
    });
    repository.threads.ensure({ threadKey, currentSessionId: codex, currentAgentType: "codex", created: at, updated: at });

    expect(() => agentHost.startRun("A stale client sent this", session.id)).toThrow(expect.objectContaining({ code: "STALE_THREAD" }));
    expect((await agentHost.getSessionStore().get(session.id))?.messages).toEqual([]);
  });

  it("persists the assistant reply before emitting done", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "ordering-call", name: "lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [
        { type: "text_chunk", text: "Persisted first" },
        { type: "text_done" },
      ],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withTool(new LookupTool()));
    const session = await agentHost.createSession("done ordering test");
    let sessionAtDone: Promise<{ messages?: Message[] } | null> | undefined;
    let completedEvent: { type?: string; durationMs?: number } | undefined;
    const subscribe = agentHost.subscribe as unknown as (
      sessionId: string,
      listener: (event: { type?: string; durationMs?: number }) => void,
    ) => () => void;
    const unsubscribe = subscribe.call(agentHost, session.id, (event) => {
      if (event.type === "done") {
        completedEvent = event;
        sessionAtDone = agentHost.getSessionStore().get(session.id);
      }
    });

    await agentHost.run("persist before done", session.id);
    unsubscribe();

    await expect(sessionAtDone).resolves.toMatchObject({
      messages: [
        { role: "user", content: "persist before done" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "ordering-call", name: "lookup", arguments: {} }],
        },
        { role: "tool", content: "lookup result", toolCallId: "ordering-call" },
        {
          role: "assistant",
          content: "Persisted first",
          presentation: { completionDurationMs: expect.any(Number), runResult: expect.objectContaining({ status: "completed", runId: expect.any(String), durationMs: expect.any(Number) }) },
        },
      ],
    });
    expect(completedEvent?.durationMs).toEqual(expect.any(Number));
  });

  it("restores the current customer-agent tool call while the tool is still running", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "blocking-call", name: "blocking_lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [{ type: "text_chunk", text: "Tool finished" }, { type: "text_done" }],
    ];
    const tool = new BlockingTool();
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false)
      .withTool(tool));
    const session = await agentHost.createSession("active tool recovery test");

    const running = agentHost.run("look it up", session.id);
    await tool.started;

    const response = await getSession(
      new Request(`http://test/api/sessions/${session.id}`),
      { params: { id: session.id } },
    );
    const active = await response.json();

    expect(active).toMatchObject({
      status: "active",
      activeRun: {
        eventId: expect.any(Number),
        runId: expect.any(String),
      },
      messages: [
        { role: "user", content: "look it up" },
        {
          role: "assistant",
          toolCalls: [{ id: "blocking-call", name: "blocking_lookup", arguments: {} }],
        },
      ],
    });

    tool.release();
    await running;
  });

  it("keeps repeated CA steers after earlier progress during recovery and after commit", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "text_chunk", text: "early" },
        { type: "tool_call", toolCall: { id: "blocking-call", name: "blocking_lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [{ type: "text_chunk", text: "later" }, { type: "text_done" }],
      [{ type: "text_chunk", text: "next answer" }, { type: "text_done" }],
    ];
    const tool = new BlockingTool();
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false).withTool(tool));
    const { id } = await agentHost.createSession("steering order");
    const read = async (query = "") => {
      const response = await getSession(new Request(`http://test/api/sessions/${id}${query}`), { params: { id } });
      const { messages } = await response.json() as { messages: Message[] };
      return messages.filter(m => m.role !== "tool").map(m => m.content);
    };
    const running = agentHost.run("start", id);
    await tool.started;
    const expected = ["start", "early", "guide", "start"];
    try {
      expect(await agentHost.steer("guide", id)).toBe(true);
      expect(await agentHost.steer("start", id)).toBe(true);
      expect(await read()).toEqual(expected);
    } finally {
      tool.release();
      await running;
    }
    expect(await read()).toEqual([...expected, "later"]);
    expect(await read("?limit=1")).toEqual(["start", "later"]);
    await agentHost.run("next", id);
    expect(await read()).toEqual([...expected, "later", "next", "next answer"]);
  });

  it("preserves chronological message order across customer-agent turns", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "text_chunk", text: "first answer" }, { type: "text_done" }],
      [{ type: "text_chunk", text: "second answer" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("turn ordering test");

    await agentHost.run("first question", session.id);
    await agentHost.run("second question", session.id);

    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored?.messages).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer", presentation: { completionDurationMs: expect.any(Number), runResult: expect.objectContaining({ status: "completed", runId: expect.any(String), durationMs: expect.any(Number) }) } },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer", presentation: { completionDurationMs: expect.any(Number), runResult: expect.objectContaining({ status: "completed", runId: expect.any(String), durationMs: expect.any(Number) }) } },
    ]);
  });

  it("rehydrates a live CA question after refresh and accepts a reply from the restored card", async () => {
    const question = "Which option?";
    const options = [{ label: "First", description: "First option" }];
    const fields = [{ name: "name", label: "Name", type: "text" as const }];
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "tool_call", toolCall: { id: "ask-call", name: "ask_user", arguments: { question, options, fields, multiSelect: true } } }, { type: "text_done" }],
      [{ type: "text_chunk", text: "Question answered" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));
    const session = await agentHost.createSession("question recovery");
    const args = { params: { id: session.id } };
    const request = () => new Request(`http://test/api/sessions/${session.id}?view=core&limit=1`);
    let stop = () => {};
    const emittedQuestion = new Promise<Extract<AgentEvent, { type: "ask_user" }>>((resolve) => {
      stop = agentHost.subscribe(session.id, (event) => {
        if (event.type === "ask_user") resolve(event);
      });
    });
    const { completion } = agentHost.startRun("ask before continuing", session.id);
    try {
      const event = await Promise.race([
        emittedQuestion,
        completion.then(() => { throw new Error("Run ended before asking"); }),
      ]);
      const active = await (await getSession(request(), args)).json();
      const cards = (active.messages as Message[]).flatMap(message => message.presentation?.question ?? []);
      expect(active.activeRun.running).toBe(true);
      expect(cards).toEqual([expect.objectContaining({
        questionId: event.questionId, question, options, fields, multiSelect: true, status: "pending",
      })]);

      const answer = await answerAgent(new Request("http://test/api/agent/answer", {
        method: "POST",
        body: JSON.stringify({ questionId: cards[0].questionId, answer: "First", selectedIndices: [0] }),
      }));
      expect(answer.status).toBe(200);
      await completion;
      const settled = await (await getSession(request(), args)).json();
      expect(settled.status).toBe("completed");
      expect((settled.messages as Message[]).flatMap(message => message.presentation?.question ?? []))
        .toEqual([expect.objectContaining({ questionId: event.questionId, status: "answered" })]);
      expect(settled.messages).toContainEqual(expect.objectContaining({ content: "Question answered" }));
    } finally {
      stop();
      if (agentHost.isSessionRunning(session.id)) agentHost.abort(session.id);
      await completion;
    }
  });

  it("renders a question from an interrupted CA run without reopening it for answers", async () => {
    const session = await agentHost.createSession("interrupted question recovery");
    const store = agentHost.getSessionStore();
    await store.addMessage(session.id, { role: "user", content: "please investigate" });
    await store.addEvent(session.id, { type: "text_chunk", text: "I need some detail." });
    await store.addEvent(session.id, { type: "ask_user", questionId: "interrupted-question", question: "What happened?" });
    await store.update(session.id, {
      status: "active",
      metadata: {
        ...session.metadata,
        customerAgentActiveRun: { runId: "interrupted-question-run", eventStart: 0, startedAt: "2026-11-24T15:35:31Z" },
      },
    });

    const response = await getSession(new Request(`http://test/api/sessions/${session.id}?view=core&limit=1`), { params: { id: session.id } });
    const detail = await response.json();
    expect(detail).toMatchObject({ status: "failed", activeRun: { running: false } });
    expect((detail.messages as Message[]).flatMap(message => message.presentation?.question ?? []))
      .toEqual([expect.objectContaining({ questionId: "interrupted-question", question: "What happened?", status: "cancelled" })]);
  });

  it("commits a stale interrupted run before starting the next customer-agent turn", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "text_chunk", text: "new answer" },
      { type: "text_done" },
    ]];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("stale run recovery test");
    await agentHost.getSessionStore().addMessage(session.id, { role: "user", content: "old question" });
    await agentHost.getSessionStore().addEvent(session.id, { type: "text_chunk", text: "old partial" });
    await agentHost.getSessionStore().update(session.id, {
      status: "active",
      metadata: {
        ...session.metadata,
        customerAgentActiveRun: {
          runId: "stale-run",
          eventStart: 0,
          startedAt: "2026-09-07T00:00:00.000Z",
        },
      },
    });

    await agentHost.run("new question", session.id);

    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      status: "completed",
      messages: [
        { role: "user", content: "old question" },
        { role: "assistant", content: "old partial", presentation: { runResult: { runId: "stale-run", status: "interrupted", reason: "runtime_interrupted", durationMs: expect.any(Number) } } },
        { role: "user", content: "new question" },
        { role: "assistant", content: "new answer" },
      ],
    });
  });

  it("rejects a duplicate customer-agent run without disturbing the active turn", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "blocking-call", name: "blocking_lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [{ type: "text_chunk", text: "original answer" }, { type: "text_done" }],
    ];
    const tool = new BlockingTool();
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false)
      .withTool(tool));
    const session = await agentHost.createSession("duplicate run test");

    const running = agentHost.run("original question", session.id);
    await tool.started;
    const duplicate = await runAgent(new Request("http://test/api/agent/run", {
      method: "POST",
      body: JSON.stringify({ input: "duplicate question", sessionId: session.id }),
    }));

    expect(duplicate.status).toBe(409);
    await expect(duplicate.json()).resolves.toMatchObject({ code: "SESSION_ALREADY_RUNNING" });
    expect(agentHost.isSessionRunning(session.id)).toBe(true);

    tool.release();
    await running;
    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      messages: [
        { role: "user", content: "original question" },
        expect.any(Object),
        expect.any(Object),
        { role: "assistant", content: "original answer" },
      ],
    });
  });

  it("commits the recoverable tool trace when a customer-agent run is aborted", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "tool_call", toolCall: { id: "aborted-call", name: "blocking_lookup", arguments: {} } },
      { type: "text_done" },
    ]];
    const tool = new BlockingTool();
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false)
      .withTool(tool));
    const session = await agentHost.createSession("aborted run history test");

    const running = agentHost.run("start then stop", session.id);
    await tool.started;
    agentHost.abort(session.id);
    await running;
    tool.release();

    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      status: "aborted",
      metadata: expect.not.objectContaining({ customerAgentActiveRun: expect.anything() }),
      messages: [
        { role: "user", content: "start then stop" },
        {
          role: "assistant",
          toolCalls: [{ id: "aborted-call", name: "blocking_lookup", arguments: {} }],
        },
      ],
    });
  });

  it("persists sent images as display attachments without replaying them on later turns", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [{ type: "text_chunk", text: "First reply" }, { type: "text_done" }],
      [{ type: "text_chunk", text: "Second reply" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("image history test");
    const pngDataUrl = "data:image/png;base64,iVBORw0KGgo=";

    await agentHost.run("inspect", session.id, [pngDataUrl]);

    expect(provider.messages.filter((message) => message.role === "user")).toEqual([
      expect.objectContaining({ content: "inspect", images: [pngDataUrl] }),
    ]);
    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      messages: [
        {
          role: "user",
          content: "inspect",
          presentation: {
            attachments: [{ type: "image", name: "image-1.png", dataUrl: pngDataUrl }],
          },
        },
        { role: "assistant", content: "First reply" },
      ],
    });

    await agentHost.run("continue", session.id);

    const historicalUserMessage = provider.messages.find((message) => message.content === "inspect");
    expect(historicalUserMessage?.images).toBeUndefined();
    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored?.messages.find((message) => message.content === "inspect")).toMatchObject({
      role: "user",
      presentation: {
        attachments: [{ type: "image", name: "image-1.png", dataUrl: pngDataUrl }],
      },
    });
  });

  it.each(["direct", "queued"])("delivers uploaded attachment bytes to a %s CA turn and rejects another device", async mode => {
    vi.stubEnv("HOME", isolatedAgentData.directory);
    try {
      const provider = new CapturingModelProvider();
      provider.eventBatches = [[{ type: "text_chunk", text: "ok" }, { type: "text_done" }]];
      setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false));
      const session = await agentHost.createSession("CA upload " + mode);
      const content = Uint8Array.of(0x41, 0x00, 0x42);
      const uploaded = await uploadFile(new Request("http://test/api/agent/attachments?size=3&offset=0", {
        method: "POST", headers: { "x-agentroam-device-id": "mobile", "content-type": "application/octet-stream" }, body: content,
      }));
      const { uploadId } = await uploaded.json();
      const attachments = [{ uploadId, name: "demo.mov", size: 3, mimeType: "video/quicktime" }];
      const send = (device: string) => {
        const headers = { "x-agentroam-device-id": device };
        return mode === "direct"
          ? runAgent(new Request("http://test/api/agent/run", { method: "POST", headers,
              body: JSON.stringify({ sessionId: session.id, input: "read", attachments }) }))
          : enqueueAgentGoal(new Request(`http://test/api/sessions/${session.id}/goals`, {
              method: "POST", headers, body: JSON.stringify({ kind: "message", objective: "read",
                sourceMessageId: "queued-file", messagePayload: { runOptions: { attachments } } }),
            }), { params: { id: session.id } });
      };
      expect((await send("other")).status).toBe(400);
      expect((await send("mobile")).status).toBe(200);
      await vi.waitFor(() => {
        const prompt = provider.messages.map(item => item.content).join("\n");
        const path = /"demo\.mov": (".*")/.exec(prompt)?.[1];
        expect(path).toBeTruthy();
        expect(readFileSync(JSON.parse(path!))).toEqual(Buffer.from(content));
        expect(prompt).not.toContain(uploadId);
        expect(agentHost.isSessionRunning(session.id)).toBe(false);
      });
    } finally { vi.unstubAllEnvs(); }
  });

  it("accepts prompt file attachments for legacy customer-agent sessions", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "text_chunk", text: "B2 value" },
      { type: "text_done" },
    ]];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("file attachment route test");
    const attachment = {
      name: "notes.txt",
      mimeType: "text/plain",
      data: Buffer.from("B2 value").toString("base64"),
    };

    const response = await runAgent(new Request("http://test/api/agent/run", {
      method: "POST",
      body: JSON.stringify({
        input: "读取附件的 B2",
        sessionId: session.id,
        attachments: [attachment],
      }),
    }));

    expect(response.status).toBe(200);
    const started = await response.json() as { runId: string };
    for (let attempt = 0; attempt < 200 && agentHost.isSessionRunning(session.id); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(agentHost.isSessionRunning(session.id)).toBe(false);
    expect(provider.messages.filter((message) => message.role === "user")).toEqual([
      expect.objectContaining({ content: "读取附件的 B2" }),
      expect.objectContaining({
        content: expect.stringContaining("# Files mentioned by the user:"),
      }),
    ]);
    expect(provider.messages.at(-1)?.content).toContain('"notes.txt": "QjIgdmFsdWU="');
    expect(started.runId).toEqual(expect.any(String));
  });

  it("marks failed runs without persisting a synthetic assistant reply", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "error", message: "provider unavailable" },
    ]];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("failed history test");

    await agentHost.run("This will fail", session.id);

    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      status: "failed",
      messages: [{ role: "user", content: "This will fail" }],
    });
  });

  it("persists partial assistant output when a customer-agent run fails", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "text_chunk", text: "Partial answer" },
      { type: "error", message: "provider unavailable" },
    ]];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("partial failure history test");

    await agentHost.run("This partly fails", session.id);

    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      status: "failed",
      messages: [
        { role: "user", content: "This partly fails" },
        { role: "assistant", content: "Partial answer" },
      ],
    });
  });

  it("persists Step reasoning and answer text on one assistant message", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "reasoning_delta", text: "Inspect " },
      { type: "reasoning_delta", text: "the request" },
      { type: "text_chunk", text: "Final answer" },
      { type: "text_done" },
    ]];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("reasoning history test");

    await agentHost.run("Please reason", session.id);

    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored).toMatchObject({
      status: "completed",
      messages: [
        { role: "user", content: "Please reason" },
        {
          role: "assistant",
          content: "Final answer",
          presentation: {
            reasoning: [{ sectionIndex: 0, text: "Inspect the request" }],
            completionDurationMs: expect.any(Number),
          },
        },
      ],
    });
  });

  it("keeps SSE ids monotonic for a subscriber spanning consecutive runs", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "text_chunk", text: "First answer" },
        { type: "text_done" },
      ],
      [
        { type: "reasoning_delta", text: "Inspecting the follow-up" },
        { type: "text_chunk", text: "Second answer" },
        { type: "text_done" },
      ],
    ];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("cross-run SSE cursor test");

    await agentHost.run("First request", session.id);
    const previousRunCursor = agentHost.getLatestEventId(session.id);
    const streamed: Array<{ id: number; type: string }> = [];
    const stop = agentHost.subscribe(
      session.id,
      (event, id) => streamed.push({ id, type: event.type }),
      previousRunCursor,
    );

    try {
      await agentHost.run("Second request", session.id);
    } finally {
      stop();
    }

    expect(streamed.map((event) => event.type)).toEqual(expect.arrayContaining([
      "reasoning_summary_delta",
      "text_chunk",
      "done",
    ]));
    expect(streamed.every((event) => event.id > previousRunCursor)).toBe(true);
    expect(streamed.map((event) => event.id)).toEqual(
      [...streamed.map((event) => event.id)].sort((left, right) => left - right),
    );
  });

  it("persists visible reasoning when a reasoning-only run fails", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [[
      { type: "reasoning_delta", text: "Unfinished reasoning" },
      { type: "error", message: "输出被截断" },
    ]];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false));
    const session = await agentHost.createSession("reasoning failure history test");

    await agentHost.run("Please reason", session.id);

    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored).toMatchObject({
      status: "failed",
      messages: [
        { role: "user", content: "Please reason" },
        {
          role: "assistant",
          content: "",
          presentation: {
            reasoning: [{ sectionIndex: 0, text: "Unfinished reasoning" }],
          },
        },
      ],
    });
  });

  it("serves file summaries for hosted CA without adding display metadata to the model history", async () => {
    const provider = new CapturingModelProvider();
    const toolCall = { id: "edit-ca", name: "edit_file", arguments: {
      file_path: join(isolatedAgentData.directory, "note.txt"), old_string: "old", new_string: "new",
    } };
    provider.eventBatches = [
      [{ type: "tool_call", toolCall }, { type: "text_done" }],
      [{ type: "text_chunk", text: "done" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withSemanticSkillMatching(false)
      .withTool({ ...new LookupTool(), name: toolCall.name, execute: async () => ({ toolCallId: "", content: "ok" }) }));
    const { id } = await agentHost.createSession("CA edit history");
    await agentHost.run("edit", id);
    for (let i = 0; i < 2; i++) {
      const response = await getSession(new Request(`http://test/api/sessions/${id}?view=core&limit=20`), { params: { id } });
      const { messages } = await response.json() as { messages: Message[] };
      expect(messages.flatMap(message => message.toolCalls?.[0]?.fileChanges ?? [])).toEqual([
        { path: toolCall.arguments.file_path, kind: "update", lineStats: { added: 1, removed: 1 } },
      ]);
    }
    const stored = await agentHost.getSessionStore().get(id);
    expect(stored?.messages.find(message => message.toolCalls)?.toolCalls).toEqual([toolCall]);
  });

  it("appends the final assistant text exactly once after a tool-call run", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "call-1", name: "lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [
        { type: "text_chunk", text: "Final " },
        { type: "text_chunk", text: "answer" },
        { type: "text_done" },
      ],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withTool(new LookupTool()));
    const session = await agentHost.createSession("assistant history test");

    await agentHost.run("Please look it up", session.id);

    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored?.messages).toEqual([
      { role: "user", content: "Please look it up" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }],
      },
      { role: "tool", content: "lookup result", toolCallId: "call-1", name: "lookup" },
      {
        role: "assistant",
        content: "Final answer",
        presentation: { completionDurationMs: expect.any(Number), runResult: expect.objectContaining({ status: "completed", runId: expect.any(String), durationMs: expect.any(Number) }) },
      },
    ]);
  });

  it("persists only public tool content while the next model request receives private content", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "private-call", name: "lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [{ type: "text_chunk", text: "Handled private observation" }, { type: "text_done" }],
    ];
    setTestBuilder(new AgentBuilder()
      .withModelProvider(provider)
      .withSemanticSkillMatching(false)
      .withTool(new PrivateObservationTool()));
    const session = await agentHost.createSession("private tool result persistence test");
    const streamedEvents: unknown[] = [];
    const stop = agentHost.subscribe(session.id, (event) => streamedEvents.push(event));

    try {
      await agentHost.run("inspect private UI", session.id);
    } finally {
      stop();
    }

    expect(JSON.stringify(provider.messages)).toContain("AX_SECRET_TREE");
    expect(JSON.stringify(streamedEvents)).not.toContain("AX_SECRET_TREE");
    const stored = await agentHost.getSessionStore().get(session.id);
    expect(JSON.stringify(stored)).not.toContain("AX_SECRET_TREE");
    expect(stored?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "tool",
        toolCallId: "private-call",
        content: "private observation available",
      }),
    ]));
  });

  it("persists failed tool identity so a later AI Hub turn can repair it", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "failed-call", name: "lookup", arguments: {} } },
        { type: "text_done" },
      ],
      [
        { type: "text_chunk", text: "Recovered" },
        { type: "text_done" },
      ],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider).withTool(new FailingLookupTool()));
    const session = await agentHost.createSession("failed tool persistence test");

    await agentHost.run("Please recover", session.id);

    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored?.messages.find((message) => message.toolCallId === "failed-call")).toEqual({
      role: "tool",
      content: "lookup failed",
      toolCallId: "failed-call",
      name: "lookup",
      isError: true,
    });
  });

  it("does not persist ephemeral skill discovery exchanges into later history", async () => {
    const provider = new CapturingModelProvider();
    provider.eventBatches = [
      [
        { type: "tool_call", toolCall: { id: "skill-call", name: "skill_discover", arguments: { query: "missing capability" } } },
        { type: "text_done" },
      ],
      [
        { type: "text_chunk", text: "No skill was needed" },
        { type: "text_done" },
      ],
    ];
    setTestBuilder(new AgentBuilder().withModelProvider(provider));
    const session = await agentHost.createSession("ephemeral skill history test");

    await agentHost.run("Answer normally", session.id);

    const stored = await agentHost.getSessionStore().get(session.id);
    expect(stored?.messages).toEqual([
      { role: "user", content: "Answer normally" },
      {
        role: "assistant",
        content: "No skill was needed",
        presentation: { completionDurationMs: expect.any(Number), runResult: expect.objectContaining({ status: "completed", runId: expect.any(String), durationMs: expect.any(Number) }) },
      },
    ]);
  });

  it("uses the session project remote tools after another project registers later", async () => {
    const provider = new CapturingModelProvider();
    setTestBuilder(new AgentBuilder().withModelProvider(provider));

    agentHost.registerRemoteTools("project-a", [kidEarthTool]);
    const session = await agentHost.createSession("project A run", "project-a");
    agentHost.registerRemoteTools("project-b", [projectBTool]);

    await agentHost.run("生成课程", session.id);

    const remoteToolDefinition = provider.options?.tools?.find((tool) => tool.name === "remote_project_action");
    const systemPrompt = provider.messages.find((message) => message.role === "system")?.content;
    expect(remoteToolDefinition?.description).toContain("create_kid_earth_course");
    expect(remoteToolDefinition?.description).not.toContain("create_project_b_course");
    expect(systemPrompt).toContain("create_kid_earth_course");
    expect(systemPrompt).not.toContain("create_project_b_course");
  });

  it("does not expose last-registered remote tools to sessions without a projectId", async () => {
    const provider = new CapturingModelProvider();
    setTestBuilder(new AgentBuilder().withModelProvider(provider));

    agentHost.registerRemoteTools("project-a", [kidEarthTool]);
    agentHost.registerRemoteTools("project-b", [projectBTool]);
    const session = await agentHost.createSession("unscoped run");

    await agentHost.run("生成课程", session.id);

    const remoteToolDefinition = provider.options?.tools?.find((tool) => tool.name === "remote_project_action");
    const systemPrompt = provider.messages.find((message) => message.role === "system")?.content;
    expect(remoteToolDefinition?.description).not.toContain("create_project_b_course");
    expect(systemPrompt).not.toContain("create_project_b_course");
  });

  it("does not mutate an already built project A tool registry after project B is registered", async () => {
    const providerA = new CapturingModelProvider();
    setTestBuilder(new AgentBuilder().withModelProvider(providerA));
    agentHost.registerRemoteTools("project-a", [kidEarthTool]);
    const sessionA = await agentHost.createSession("project A run", "project-a");
    const agentA = await agentHost.getRunPlan().withRemoteToolStore(agentHost.getRemoteToolStore(), "project-a").build();
    for await (const event of agentA.run("生成 A 课程", sessionA.id)) {
      if (event.type === "done") break;
    }
    const projectAToolBefore = providerA.options?.tools?.find((tool) => tool.name === "remote_project_action");

    const providerB = new CapturingModelProvider();
    setTestBuilder(new AgentBuilder().withModelProvider(providerB));
    agentHost.registerRemoteTools("project-b", [projectBTool]);
    const sessionB = await agentHost.createSession("project B run", "project-b");
    await agentHost.run("生成 B 课程", sessionB.id);

    for await (const event of agentA.run("再次生成 A 课程", sessionA.id)) {
      if (event.type === "done") break;
    }

    const projectAToolAfter = providerA.options?.tools?.find((tool) => tool.name === "remote_project_action");
    expect(projectAToolBefore?.description).toContain("create_kid_earth_course");
    expect(projectAToolBefore?.description).not.toContain("create_project_b_course");
    expect(projectAToolAfter?.description).toContain("create_kid_earth_course");
    expect(projectAToolAfter?.description).not.toContain("create_project_b_course");
  });

  it("rejects AGENT_ACTION_TOKEN for arbitrary remote-tool registration", async () => {
    process.env.AGENT_ACTION_TOKEN = "server-action-token";
    delete process.env.AGENT_REMOTE_TOOLS_REGISTER_TOKEN;
    delete process.env.AGENT_SDK_REGISTRATION_TOKEN;

    const response = await registerRemoteTools(new Request("http://test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer server-action-token" },
      body: JSON.stringify({ projectId: "remote-tools-test-project", tools: [kidEarthTool] }),
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });
  });

  it("accepts a dedicated remote-tool registration token from server callers for arbitrary URLs", async () => {
    process.env.AGENT_ACTION_TOKEN = "server-action-token";
    process.env.AGENT_REMOTE_TOOLS_REGISTER_TOKEN = "registration-token";

    const response = await registerRemoteTools(new Request("http://test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer registration-token" },
      body: JSON.stringify({ projectId: "remote-tools-test-project", tools: [kidEarthTool] }),
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
  });

  it("accepts normal SDK token from browser callers only for the configured project and same-origin tool URLs", async () => {
    process.env.AGENT_SDK_TOKEN = "sdk-token";
    process.env.AGENT_PROJECT_ID = "kid-earth-learning";
    process.env.AGENT_SDK_ALLOWED_ORIGIN = "https://kid.example";

    const response = await registerRemoteTools(new Request("http://agent.test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer sdk-token", origin: "https://kid.example" },
      body: JSON.stringify({
        projectId: "kid-earth-learning",
        tools: [{ ...kidEarthTool, url: "https://kid.example/api/agent-actions/create-course" }],
      }),
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
  });

  it("rejects SDK-token browser registration when project ownership is not configured", async () => {
    process.env.AGENT_SDK_TOKEN = "sdk-token";
    delete process.env.AGENT_PROJECT_ID;
    delete process.env.AGENT_SDK_ALLOWED_ORIGIN;
    delete process.env.AGENT_BROWSER_ORIGIN;

    const response = await registerRemoteTools(new Request("http://agent.test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer sdk-token", origin: "https://attacker.example" },
      body: JSON.stringify({
        projectId: "kid-earth-learning",
        tools: [{ ...kidEarthTool, url: "https://attacker.example/api/agent-actions/create-course" }],
      }),
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });
  });

  it("rejects stolen SDK tokens from same-origin attacker tools when project ownership does not match", async () => {
    process.env.AGENT_SDK_TOKEN = "sdk-token";
    process.env.AGENT_PROJECT_ID = "kid-earth-learning";
    process.env.AGENT_SDK_ALLOWED_ORIGIN = "https://kid.example";

    const response = await registerRemoteTools(new Request("http://agent.test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer sdk-token", origin: "https://attacker.example" },
      body: JSON.stringify({
        projectId: "kid-earth-learning",
        tools: [{ ...kidEarthTool, url: "https://attacker.example/api/agent-actions/create-course" }],
      }),
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });
  });

  it("allows privileged server tokens to register arbitrary project IDs and URLs", async () => {
    process.env.AGENT_REMOTE_TOOLS_REGISTER_TOKEN = "registration-token";
    process.env.AGENT_PROJECT_ID = "kid-earth-learning";
    process.env.AGENT_SDK_ALLOWED_ORIGIN = "https://kid.example";

    const response = await registerRemoteTools(new Request("http://agent.test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer registration-token", origin: "https://attacker.example" },
      body: JSON.stringify({
        projectId: "other-project",
        tools: [{ ...kidEarthTool, url: "https://attacker.example/api/agent-actions/create-course" }],
      }),
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
  });

  it("rejects stolen SDK tokens when browser origin does not match every tool URL origin", async () => {
    process.env.AGENT_SDK_TOKEN = "sdk-token";

    const response = await registerRemoteTools(new Request("http://agent.test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer sdk-token", origin: "https://attacker.example" },
      body: JSON.stringify({
        projectId: "kid-earth-learning",
        tools: [{ ...kidEarthTool, url: "https://kid.example/api/agent-actions/create-course" }],
      }),
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });
  });

  it("rejects SDK token registrations for arbitrary URLs from non-browser callers", async () => {
    process.env.AGENT_SDK_TOKEN = "sdk-token";

    const response = await registerRemoteTools(new Request("http://agent.test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer sdk-token" },
      body: JSON.stringify({ projectId: "kid-earth-learning", tools: [kidEarthTool] }),
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });
  });

  it("rejects public and broad chat tokens for remote tool registration", async () => {
    process.env.AGENT_ACTION_TOKEN = "server-action-token";
    process.env.AGENT_REMOTE_TOOLS_REGISTER_TOKEN = "registration-token";
    process.env.AGENT_TOKEN = "chat-token";
    process.env.NEXT_PUBLIC_AGENT_TOKEN = "public-token";

    for (const token of ["chat-token", "public-token"]) {
      const response = await registerRemoteTools(new Request("http://test/api/remote-tools/register", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ projectId: "remote-tools-test-project", tools: [kidEarthTool] }),
      }));

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });
    }
  });

  it("fails closed when no registration, action, or SDK token is configured", async () => {
    delete process.env.AGENT_ACTION_TOKEN;
    delete process.env.AGENT_REMOTE_TOOLS_REGISTER_TOKEN;
    delete process.env.AGENT_SDK_REGISTRATION_TOKEN;
    delete process.env.AGENT_SDK_TOKEN;
    delete process.env.AGENT_TOKEN;
    delete process.env.NEXT_PUBLIC_AGENT_TOKEN;

    const response = await registerRemoteTools(new Request("http://test/api/remote-tools/register", {
      method: "POST",
      body: JSON.stringify({ projectId: "remote-tools-test-project", tools: [kidEarthTool] }),
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "UNAUTHORIZED" });
  });

  it("returns 400 when remote tool registration receives invalid JSON", async () => {
    const response = await registerRemoteTools(new Request("http://test/api/remote-tools/register", {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: "{not-json",
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "Invalid JSON" });
  });

  it("applies the session project id when replacing the builder", async () => {
    agentHost.registerRemoteTools("kid-earth-learning", [kidEarthTool]);
    const provider = new CapturingModelProvider();
    setTestBuilder(new AgentBuilder().withModelProvider(provider));

    const session = await agentHost.createSession("set builder remote tools test", "kid-earth-learning");
    await agentHost.run("生成课程", session.id);

    const remoteToolDefinition = provider.options?.tools?.find((tool) => tool.name === "remote_project_action");
    expect(remoteToolDefinition?.description).toContain("create_kid_earth_course");
  });

  it("persists user messages with projected assistant messages after a run", async () => {
    const provider = new CapturingModelProvider();
    setTestBuilder(new AgentBuilder().withModelProvider(provider));
    const session = await agentHost.createSession("history persistence test", "kid-earth-learning");

    await agentHost.run("第一轮：创建日本课程", session.id);

    await expect(agentHost.getSessionStore().get(session.id)).resolves.toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "第一轮：创建日本课程" }),
      ]),
    });
  });
});
