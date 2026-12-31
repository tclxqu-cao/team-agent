import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { mergeProjectionMessages } from "../broker/session-projection.js";
import {
  ClaudeRuntimeAdapter,
  ClaudeSubagentTracker,
  classifyClaudePermission,
  claudeHistoryToMessages,
  claudeSdkMessageToEvents,
  requiresClaudeApproval,
} from "./claude-runtime-adapter.js";

const state = vi.hoisted(() => ({
  sessions: [] as any[],
  messages: [] as any[],
  stream: [] as any[],
  queryCalls: [] as any[],
  inputMessages: [] as any[],
  closedQueries: 0,
  interrupted: 0,
  openFiles: [] as string[],
  agentRecords: [] as any[],
  versionStdout: "claude 2.1.250",
  versionFails: false,
  triggerPermission: false,
  permissionResult: null as any,
  signal: undefined as AbortSignal | undefined,
  subagentIds: [] as string[],
  subagentMessages: {} as Record<string, any[]>,
  forkCalls: [] as any[],
  renameCalls: [] as any[],
  deleteCalls: [] as any[],
  todoMcpCalls: [] as any[],
  todoMcpErrors: {} as Record<string, string>,
  todoMcpGate: undefined as ((method: string) => Promise<void>) | undefined,
  todoMcpServers: [{ name: "agentroam-todo", status: "connected", tools: [{ name: "todo_get" }, { name: "todo_create" }] }] as any[],
}));

const temporaryDirectories: string[] = [];

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (options: any) => {
    state.queryCalls.push(options);
    if (typeof options.prompt === "string") {
      state.inputMessages.push(options.prompt);
    } else {
      void (async () => {
        for await (const message of options.prompt) state.inputMessages.push(message);
      })();
    }
    const canUseTool = options.options?.canUseTool as
      | ((tool: string, input: any, meta: any) => any)
      | undefined;
    let closed = false;
    return {
      initializationResult: async () => { state.todoMcpCalls.push({ method: "initialize", inputs: state.inputMessages.length }); await state.todoMcpGate?.("initialize"); return {}; },
      setMcpServers: async (servers: any) => { state.todoMcpCalls.push({ method: "set", servers, inputs: state.inputMessages.length }); await state.todoMcpGate?.("set"); return { added: ["agentroam-todo"], removed: [], errors: state.todoMcpErrors }; },
      mcpServerStatus: async () => { state.todoMcpCalls.push({ method: "status", inputs: state.inputMessages.length }); await state.todoMcpGate?.("status"); return state.todoMcpServers; },
      [Symbol.asyncIterator]: async function* () {
        for (const message of state.stream) {
          if (closed) return;
          yield message;
          if (canUseTool && state.triggerPermission) {
            state.triggerPermission = false;
            state.permissionResult = canUseTool("Bash", { command: "pwd" }, {
              signal: state.signal ?? new AbortController().signal,
              suggestions: [{ type: "addRules", rules: [], behavior: "allow", destination: "session" }],
              requestId: "req-1",
              title: "运行命令",
              description: "pwd",
              decisionReason: "需要执行 Bash",
            });
            // The real SDK blocks the stream until canUseTool settles, so mirror
            // that here; otherwise the run loop drains and breaks immediately.
            await state.permissionResult;
          }
        }
      },
      interrupt: async () => {
        state.interrupted += 1;
      },
      close: () => {
        closed = true;
        state.closedQueries += 1;
      },
    };
  },
  listSessions: async (params: any = {}) => {
    const limit = params.limit ?? 200;
    const offset = params.offset ?? 0;
    return state.sessions.slice(offset, offset + limit);
  },
  getSessionMessages: async () => state.messages,
  listSubagents: async () => state.subagentIds,
  getSubagentMessages: async (_sessionId: string, agentId: string) => state.subagentMessages[agentId] ?? [],
  getSessionInfo: async (sessionId: string) => state.sessions.find((session) => session.sessionId === sessionId),
  forkSession: async (sessionId: string, options: any) => {
    state.forkCalls.push({ sessionId, options });
    return { sessionId: options?.forkedId ?? "fedcba98-7654-4321-89ab-fedcba987654" };
  },
  renameSession: async (sessionId: string, title: string, options: any) => {
    state.renameCalls.push({ sessionId, title, options });
  },
  deleteSession: async (sessionId: string, options: any) => {
    state.deleteCalls.push({ sessionId, options });
  },
}));

vi.mock("../transport/native-processes.js", () => ({
  listOpenSessionFiles: async () => state.openFiles,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const stdoutFor = (args: string[]) =>
    args.includes("agents") ? JSON.stringify(state.agentRecords) : state.versionStdout;
  // node's execFile ships a promisify.custom, and the generic promisify wrapper
  // only resolves the first callback value, so provide the custom path explicitly.
  const execFileMock: any = (...args: any[]) => {
    const done = args.find((arg) => typeof arg === "function");
    if (!done) return;
    if (state.versionFails) {
      done(new Error("spawn claude ENOENT"));
      return;
    }
    done(null, stdoutFor(args[1]), "");
  };
  execFileMock[Symbol.for("nodejs.util.promisify.custom")] = async (_file: string, args: string[]) => {
    if (state.versionFails) throw new Error("spawn claude ENOENT");
    return { stdout: stdoutFor(args), stderr: "" };
  };
  return { ...actual, execFile: execFileMock };
});

function sdkSession(id: string, overrides: Record<string, unknown> = {}): any {
  return {
    sessionId: id,
    summary: `summary ${id}`,
    customTitle: undefined,
    firstPrompt: undefined,
    cwd: "/repo",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastModified: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  state.sessions = [];
  state.messages = [];
  state.stream = [];
  state.queryCalls = [];
  state.inputMessages = [];
  state.closedQueries = 0;
  state.interrupted = 0;
  state.openFiles = [];
  state.agentRecords = [];
  state.versionStdout = "claude 2.1.250";
  state.versionFails = false;
  state.triggerPermission = false;
  state.permissionResult = null;
  state.signal = undefined;
  state.subagentIds = [];
  state.subagentMessages = {};
  state.forkCalls = [];
  state.renameCalls = [];
  state.deleteCalls = [];
  state.todoMcpCalls = [];
  state.todoMcpErrors = {};
  state.todoMcpGate = undefined;
  state.todoMcpServers = [{ name: "agentroam-todo", status: "connected", tools: [{ name: "todo_get" }, { name: "todo_create" }] }];
});

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Claude history mapping", () => {
  it("maps text, tool calls, and tool results without copying system records", () => {
    const history = [
      { type: "system", message: { content: "hidden" } },
      { type: "user", message: { content: "inspect" } },
      {
        type: "assistant",
        message: { content: [
          { type: "text", text: "working" },
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/tmp/a" } },
        ] },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "contents" }] },
      },
    ] as SessionMessage[];

    expect(claudeHistoryToMessages(history)).toEqual([
      { role: "user", content: "inspect" },
      {
        role: "assistant",
        content: "working",
        toolCalls: [{ id: "tool-1", name: "Read", arguments: { file_path: "/tmp/a" } }],
      },
      { role: "tool", content: "contents", toolCallId: "tool-1" },
    ]);
  });

  it("restores thinking-only assistant entries into reasoning presentation", () => {
    const history = [
      { type: "assistant", message: { content: [] } },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "..." }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-9", content: "" }] } },
    ] as SessionMessage[];

    expect(claudeHistoryToMessages(history)).toEqual([
      {
        role: "assistant",
        content: "",
        presentation: {
          reasoning: [{ itemId: "claude:thinking", sectionIndex: 0, text: "..." }],
        },
      },
      { role: "tool", content: "", toolCallId: "tool-9" },
    ]);
  });

  it("accepts plain string content and joins multiple text blocks", () => {
    const history = [
      { type: "user", message: { content: "plain question" } },
      { type: "assistant", message: { content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] } },
    ] as SessionMessage[];

    expect(claudeHistoryToMessages(history)).toEqual([
      { role: "user", content: "plain question" },
      { role: "assistant", content: "first\nsecond" },
    ]);
  });

  it("restores base64 image blocks from user history", () => {
    const history = [{
      type: "user",
      message: {
        content: [
          { type: "text", text: "inspect" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
          },
        ],
      },
    }] as SessionMessage[];

    expect(claudeHistoryToMessages(history)).toEqual([{
      role: "user",
      content: "inspect",
      presentation: {
        attachments: [{
          type: "image",
          name: "image-1.png",
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        }],
      },
    }]);
  });

  it("keeps error tool results as tool messages", () => {
    const history = [
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "command failed", is_error: true }] },
      },
    ] as SessionMessage[];

    expect(claudeHistoryToMessages(history)).toEqual([
      { role: "tool", content: "command failed", toolCallId: "tool-1" },
    ]);
  });
});

describe("Claude SDK event mapping", () => {
  it("maps public progress and Claude thinking into separate reasoning events", () => {
    expect(claudeSdkMessageToEvents({
      type: "system", subtype: "thinking_tokens", estimated_tokens: 1234,
    } as SDKMessage, false)).toEqual([{
      type: "runtime_progress",
      progressId: "claude:thinking",
      phase: "thinking",
      label: "正在思考",
      current: 1234,
      detail: "1,234 tokens",
    }]);
    expect(claudeSdkMessageToEvents({
      type: "tool_progress", tool_use_id: "tool-1", tool_name: "Bash", elapsed_time_seconds: 2.4,
    } as SDKMessage, false)).toEqual([expect.objectContaining({
      type: "runtime_progress",
      progressId: "claude:tool:tool-1",
      phase: "tool",
      toolCallId: "tool-1",
      elapsedSeconds: 2.4,
    })]);
    expect(claudeSdkMessageToEvents({
      type: "system", subtype: "api_retry", attempt: 2, max_retries: 4,
    } as SDKMessage, false)).toEqual([expect.objectContaining({
      type: "runtime_progress", phase: "retry", current: 2, total: 4,
    })]);
    expect(claudeSdkMessageToEvents({
      type: "system", subtype: "informational", content: "正在读取项目",
    } as SDKMessage, false)).toEqual([expect.objectContaining({
      type: "runtime_progress", phase: "status", label: "正在读取项目",
    })]);

    const completedThinking = {
      type: "assistant", message: { content: [{ type: "thinking", thinking: "private reasoning" }] },
    } as SDKMessage;
    expect(claudeSdkMessageToEvents(completedThinking, false)).toEqual([{
      type: "reasoning_summary_delta",
      itemId: "claude:thinking",
      sectionIndex: 0,
      delta: "private reasoning",
    }]);
    expect(claudeSdkMessageToEvents(completedThinking, false, true)).toEqual([]);
    expect(claudeSdkMessageToEvents({
      type: "stream_event",
      event: { type: "content_block_delta", index: 2, delta: { type: "thinking_delta", thinking: "private delta" } },
    } as SDKMessage, false)).toEqual([{
      type: "reasoning_summary_delta",
      itemId: "claude:thinking",
      sectionIndex: 2,
      delta: "private delta",
    }]);
    expect(claudeSdkMessageToEvents({
      type: "stream_event",
      event: { type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "hidden" } },
    } as SDKMessage, false)).toEqual([]);
  });

  it("maps partial text and completed tool blocks to agent events", () => {
    const partial = {
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
    } as SDKMessage;
    const assistant = {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "pwd" } }] },
    } as SDKMessage;

    expect(claudeSdkMessageToEvents(partial, false)).toEqual([{ type: "text_chunk", text: "hello" }]);
    expect(claudeSdkMessageToEvents(assistant, true)).toEqual([
      { type: "tool_call", toolCall: { id: "t1", name: "Bash", arguments: { command: "pwd" } } },
    ]);
  });

  it("ignores non-text stream deltas", () => {
    const delta = {
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{}" } },
    } as SDKMessage;

    expect(claudeSdkMessageToEvents(delta, false)).toEqual([]);
  });

  it("emits assistant text only when nothing has streamed yet", () => {
    const assistant = {
      type: "assistant",
      message: { content: [{ type: "text", text: "final answer" }] },
    } as SDKMessage;

    expect(claudeSdkMessageToEvents(assistant, false)).toEqual([{ type: "text_chunk", text: "final answer" }]);
    expect(claudeSdkMessageToEvents(assistant, true)).toEqual([]);
  });

  it("maps user tool results and preserves error flags", () => {
    const user = {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "boom", is_error: true }] },
    } as SDKMessage;

    expect(claudeSdkMessageToEvents(user, false)).toEqual([
      { type: "tool_result", result: { toolCallId: "t2", content: "boom", isError: true } },
    ]);
  });

  it("returns nothing for result, system, and non-array user content", () => {
    expect(claudeSdkMessageToEvents({ type: "result", subtype: "success" } as SDKMessage, false)).toEqual([]);
    expect(claudeSdkMessageToEvents({ type: "system", subtype: "init" } as SDKMessage, false)).toEqual([]);
    expect(claudeSdkMessageToEvents({ type: "user", message: { content: "plain" } } as SDKMessage, false)).toEqual([]);
  });

  it("keeps child frames out of the parent timeline", () => {
    expect(claudeSdkMessageToEvents({
      type: "stream_event",
      parent_tool_use_id: "agent-tool",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "child output" } },
    } as SDKMessage, false)).toEqual([]);
    expect(claudeSdkMessageToEvents({
      type: "assistant",
      parent_tool_use_id: "agent-tool",
      message: { content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "public" }] },
    } as SDKMessage, false)).toEqual([]);
  });
});

describe("ClaudeSubagentTracker", () => {
  it("projects public child text, tool calls, results, and progress without thinking", () => {
    const tracker = new ClaudeSubagentTracker();
    const events = [
      ...tracker.consume({
        type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "agent-tool",
        task_type: "local_agent", subagent_type: "Explore", description: "Inspect files", is_backgrounded: true,
      } as SDKMessage),
      ...tracker.consume({
        type: "assistant", parent_tool_use_id: "agent-tool", message: { content: [
          { type: "thinking", thinking: "private reasoning" },
          { type: "text", text: "Reading source" },
          { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "a.ts" } },
        ] },
      } as SDKMessage),
      ...tracker.consume({
        type: "user", parent_tool_use_id: "agent-tool", message: { content: [
          { type: "tool_result", tool_use_id: "read-1", content: "source", is_error: false },
        ] },
      } as SDKMessage),
      ...tracker.consume({
        type: "system", subtype: "task_progress", task_id: "task-1", description: "Inspect files",
        subagent_type: "Explore", summary: "Found entry point", last_tool_name: "Read",
        usage: { total_tokens: 10, tool_uses: 1, duration_ms: 2400 },
      } as SDKMessage),
    ];

    const lastEvent = events.at(-1);
    const activity = lastEvent?.type === "native_subagent_update" ? lastEvent.activity : null;
    expect(activity).toMatchObject({
      parentToolCallId: "agent-tool",
      status: "running",
      summary: "Found entry point",
      lastToolName: "Read",
      elapsedSeconds: 2,
      toolUses: 1,
    });
    expect(activity?.messages).toEqual([
      { role: "assistant", content: "Reading source", toolCalls: [{ id: "read-1", name: "Read", arguments: { file_path: "a.ts" } }] },
      { role: "tool", content: "source", toolCallId: "read-1" },
    ]);
    expect(JSON.stringify(events)).not.toContain("private reasoning");
    expect(tracker.hasActiveBackgroundTasks()).toBe(true);
  });

  it("isolates concurrent parents and ignores ambient tasks", () => {
    const tracker = new ClaudeSubagentTracker();
    expect(tracker.consume({
      type: "system", subtype: "task_started", task_id: "ambient", tool_use_id: "hidden",
      task_type: "local_agent", description: "watch", is_backgrounded: true, ambient: true,
    } as SDKMessage)).toEqual([]);
    tracker.consume({
      type: "system", subtype: "task_started", task_id: "one", tool_use_id: "parent-one",
      task_type: "local_agent", description: "one", is_backgrounded: true,
    } as SDKMessage);
    tracker.consume({
      type: "system", subtype: "task_started", task_id: "two", tool_use_id: "parent-two",
      task_type: "local_agent", description: "two", is_backgrounded: true,
    } as SDKMessage);

    const [update] = tracker.consume({
      type: "assistant", parent_tool_use_id: "parent-two", message: { content: [{ type: "text", text: "second" }] },
    } as SDKMessage);
    expect(update.type === "native_subagent_update" && update.activity.parentToolCallId).toBe("parent-two");
  });
});

describe("ClaudeRuntimeAdapter", () => {
  it("finds only a direct project transcript for a UUID session", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-watch-root-"));
    temporaryDirectories.push(root);
    const sessionId = "123e4567-e89b-42d3-a456-426614174000";
    const project = join(root, "-repo");
    await mkdir(join(project, "subagents"), { recursive: true });
    await writeFile(join(project, "subagents", `${sessionId}.jsonl`), "{}\n");
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });

    await expect(adapter.getSessionWatchPath(sessionId)).resolves.toBeNull();
    const transcript = join(project, `${sessionId}.jsonl`);
    await writeFile(transcript, "{}\n");
    await expect(adapter.getSessionWatchPath(sessionId)).resolves.toBe(transcript);
    await expect(adapter.getSessionWatchPath("../unsafe")).resolves.toBeNull();
  });

  it("recovers public subagent history beside a visible Agent tool call", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-subagent-history-"));
    temporaryDirectories.push(root);
    const sessionId = "123e4567-e89b-42d3-a456-426614174001";
    const project = join(root, "-repo");
    const subagents = join(project, sessionId, "subagents");
    await mkdir(subagents, { recursive: true });
    await writeFile(join(project, `${sessionId}.jsonl`), "{}\n");
    await writeFile(join(subagents, "agent-child-1.meta.json"), JSON.stringify({
      agentType: "Explore",
      description: "Trace the runtime",
      toolUseId: "agent-tool",
      spawnDepth: 1,
    }));
    await writeFile(join(subagents, "agent-malformed.meta.json"), "not json");
    state.sessions = [sdkSession(sessionId)];
    state.messages = [{
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "agent-tool", name: "Agent", input: { prompt: "trace" } }] },
    }];
    state.subagentIds = ["child-1", "malformed", "missing"];
    state.subagentMessages = {
      "child-1": [
        { type: "assistant", message: { content: [{ type: "thinking", thinking: "secret" }] } },
        { type: "assistant", message: { content: [
          { type: "text", text: "Found the cause" },
          { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "runtime.ts" } },
        ] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read-1", content: "source" }] } },
      ],
    };
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });

    const detail = await adapter.getSession(sessionId);

    expect(detail.events).toEqual([{
      type: "native_subagent_update",
      activity: expect.objectContaining({
        taskId: "child-1",
        parentToolCallId: "agent-tool",
        agentName: "Explore",
        description: "Trace the runtime",
        status: "completed",
        summary: "Found the cause",
      }),
    }]);
    expect(JSON.stringify(detail.events)).not.toContain("secret");
    expect(detail.events[0]).toMatchObject({
      activity: { messages: [
        { role: "assistant", content: "Found the cause", toolCalls: [{ id: "read-1", name: "Read" }] },
        { role: "tool", content: "source", toolCallId: "read-1" },
      ] },
    });
  });

  it("refreshes a child's paged history when only its transcript changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-subagent-refresh-"));
    temporaryDirectories.push(root);
    const sessionId = "123e4567-e89b-42d3-a456-426614174002";
    const project = join(root, "-repo");
    const subagents = join(project, sessionId, "subagents");
    await mkdir(subagents, { recursive: true });
    const parent = { type: "assistant", message: { content: [{
      type: "tool_use", id: "agent-tool", name: "Agent", input: { prompt: "trace" },
    }] } };
    await writeFile(join(project, `${sessionId}.jsonl`), `${JSON.stringify(parent)}\n`);
    await writeFile(join(subagents, "agent-child.meta.json"), JSON.stringify({
      agentType: "Explore", description: "Trace the runtime", toolUseId: "agent-tool",
    }));
    const childPath = join(subagents, "agent-child.jsonl");
    await writeFile(childPath, "{}\n");
    state.sessions = [sdkSession(sessionId)];
    state.subagentIds = ["child"];
    state.subagentMessages.child = [{ type: "assistant", message: { content: [{ type: "text", text: "Checking files" }] } }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });

    const initial = await adapter.getSessionPaged(sessionId, { limit: 50 });
    expect(JSON.stringify(initial.events)).toContain("Checking files");
    state.subagentMessages.child.push({ type: "assistant", message: { content: [{ type: "text", text: "Found the missing activity" }] } });
    await appendFile(childPath, "{}\n");

    const refreshed = await adapter.getSessionPaged(sessionId, { limit: 50 });
    expect(JSON.stringify(refreshed.events)).toContain("Found the missing activity");
    expect(refreshed.messages).toEqual(initial.messages);
    expect(refreshed.history?.revision).toBe(initial.history?.revision);
    expect((await adapter.getSessionPaged(sessionId, { limit: 50 })).events).toEqual(refreshed.events);
  });

  it("reports health with the CLI version and degrades when the CLI is missing", async () => {
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await expect(adapter.health()).resolves.toEqual({
      agentType: "claude-code",
      available: true,
      label: "Claude Code",
      version: "claude 2.1.250",
      capabilities: { promptFileAttachments: true },
    });

    state.versionFails = true;
    const unhealthy = await adapter.health();
    expect(unhealthy.available).toBe(false);
    expect(unhealthy.error).toContain("ENOENT");
  });

  it("marks sessions held by other processes as externally owned and read-only", async () => {
    state.sessions = [sdkSession("cc-1"), sdkSession("cc-2")];
    state.openFiles = ["/root/proj/cc-1.jsonl"];
    state.agentRecords = [{ sessionId: "cc-2", state: "working", status: "active" }];

    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const sessions = await adapter.discoverSessions();

    expect(sessions.find((session) => session.nativeSessionId === "cc-1")?.occupancy).toBe("owned-externally");
    expect(sessions.find((session) => session.nativeSessionId === "cc-1")?.canResume).toBe(false);
    expect(sessions.find((session) => session.nativeSessionId === "cc-2")?.occupancy).toBe("owned-externally");
    expect(sessions.every((session) => session.canDelete === true)).toBe(true);
  });

  it("leaves finished agent records and untouched sessions available", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.agentRecords = [{ sessionId: "cc-1", state: "done", status: "completed" }];

    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const [session] = await adapter.discoverSessions();

    expect(session.occupancy).toBe("available");
    expect(session.canResume).toBe(true);
    expect(session.status).toBe("idle");
  });

  it("pages through the native session index", async () => {
    state.sessions = Array.from({ length: 250 }, (_, index) => sdkSession(`cc-${index}`));

    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const sessions = await adapter.discoverSessions();

    expect(sessions).toHaveLength(250);

    const target = state.sessions[220];
    const detail = await adapter.getSession(target.sessionId);
    expect(detail.nativeSessionId).toBe("cc-220");
  });

  it("prefers custom titles and falls back through summary to first prompt", async () => {
    state.sessions = [
      sdkSession("cc-1", { customTitle: "重构会话服务" }),
      sdkSession("cc-2", { customTitle: undefined, summary: undefined, firstPrompt: "帮我看一下这个报错" }),
      sdkSession("cc-3", { customTitle: undefined, summary: undefined, firstPrompt: undefined }),
    ];

    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const titles = (await adapter.discoverSessions()).map((session) => session.title).sort();

    expect(titles).toEqual(["Claude Code session", "帮我看一下这个报错", "重构会话服务"]);
  });

  it("recovers a missing SDK cwd from the native transcript without failing on malformed JSONL", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-session-cwd-"));
    temporaryDirectories.push(root);
    const project = join(root, "-repo");
    await mkdir(project, { recursive: true });
    const recoveredId = "123e4567-e89b-42d3-a456-426614174010";
    const malformedId = "123e4567-e89b-42d3-a456-426614174011";
    await writeFile(
      join(project, `${recoveredId}.jsonl`),
      `${JSON.stringify({ type: "user", payload: "x".repeat(300 * 1024), cwd: "/repo/from-transcript" })}\n`,
    );
    await writeFile(join(project, `${malformedId}.jsonl`), "{not-json}\n");
    state.sessions = [
      sdkSession(recoveredId, { cwd: "" }),
      sdkSession(malformedId, { cwd: "" }),
    ];

    const sessions = await new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root }).discoverSessions();

    expect(sessions.find((session) => session.nativeSessionId === recoveredId)?.cwd)
      .toBe("/repo/from-transcript");
    expect(sessions.find((session) => session.nativeSessionId === malformedId)?.cwd).toBe("");
  });

  it("keeps newly created drafts visible before the native index catches up", async () => {
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const created = await adapter.create({ title: "新会话", cwd: "/repo" });

    expect(created.agentType).toBe("claude-code");
    expect(created.canDelete).toBe(true);
    expect(created.id).not.toBe(created.nativeSessionId);

    const detail = await adapter.getSession(created.nativeSessionId);
    expect(detail.title).toBe("新会话");
    expect((await adapter.discoverSessions()).map((session) => session.nativeSessionId))
      .toContain(created.nativeSessionId);
  });

  it("restores a persisted draft with the same native session id", async () => {
    const original = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const created = await original.create({ title: "持久草稿", cwd: "/repo" });
    const restored = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    restored.restoreDraft(created);
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];

    await expect(restored.getSession(created.nativeSessionId)).resolves.toMatchObject({
      id: created.id,
      title: "持久草稿",
      cwd: "/repo",
    });
    await drain(restored.run(created.nativeSessionId, "start after restart"));
    expect(state.queryCalls[0].options).toMatchObject({ sessionId: created.nativeSessionId, cwd: "/repo" });
  });

  it("throws SESSION_NOT_FOUND for unknown native sessions", async () => {
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await expect(adapter.getSession("missing")).rejects.toMatchObject({
      name: "RuntimeSessionError",
      code: "SESSION_NOT_FOUND",
    });
  });

  it("resumes an existing session and seeds a draft with an explicit session id", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await drain(adapter.run("cc-1", "continue"));
    expect(state.queryCalls[0].options).toMatchObject({ resume: "cc-1", cwd: "/repo" });
    expect(state.queryCalls[0].options).not.toHaveProperty("sessionId");

    const created = await adapter.create({ title: "fresh", cwd: "/repo" });
    await drain(adapter.run(created.nativeSessionId, "start"));
    expect(state.queryCalls[1].options).toMatchObject({ sessionId: created.nativeSessionId });
    expect(state.queryCalls[1].options).not.toHaveProperty("resume");
  });

  it.each([false, true])("connects and discovers scoped Todo tools before prompting (draft=%s)", async draft => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const id = draft ? (await adapter.create({ title: "Todo", cwd: "/repo" })).nativeSessionId : "cc-1";
    const todoMcp = { command: "C:\\Program Files\\Node\\node.exe", args: ["C:\\Agent Roam\\todo.mjs"], env: { AGENTROAM_TODO_DESCRIPTOR: "C:\\Scoped Data\\todo.json" } };
    await drain(adapter.run(id, "Create a personal Todo", undefined, undefined, undefined, { todoMcp }));
    expect(state.queryCalls[0].options.mcpServers).toEqual({ "agentroam-todo": todoMcp });
    expect(state.todoMcpCalls.map(call => [call.method, call.inputs])).toEqual([["initialize", 0], ["set", 0], ["status", 0]]);
    expect(state.inputMessages).toHaveLength(1);
  });

  it("keeps the user prompt unsent and emits an error when the Todo server cannot connect", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.todoMcpErrors = { "agentroam-todo": "Could not spawn scoped MCP" };
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const events = await drain(adapter.run("cc-1", "Never send", undefined, undefined, undefined, {
      todoMcp: { command: "node", args: ["todo.mjs"], env: {} },
    }));
    expect(events).toContainEqual(expect.objectContaining({ type: "error", code: "NATIVE_PROTOCOL_ERROR", message: expect.stringContaining("Could not spawn scoped MCP") }));
    expect(state.inputMessages).toEqual([]);
    expect(state.closedQueries).toBe(1);
  });

  it("retains a new draft's scoped Todo MCP and applies an explicit replacement on its next run", async () => {
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const todoMcp = { command: "node", args: ["todo.mjs"], env: { AGENTROAM_TODO_DESCRIPTOR: "/scoped/first.json" } };
    const session = await adapter.create({ title: "Scoped draft", cwd: "/repo", todoMcp });
    await drain(adapter.run(session.nativeSessionId, "first"));
    expect(state.queryCalls[0].options.mcpServers).toEqual({ "agentroam-todo": todoMcp });
    state.sessions = [sdkSession(session.nativeSessionId)];
    const replacement = { ...todoMcp, env: { AGENTROAM_TODO_DESCRIPTOR: "/scoped/second.json" } };
    await drain(adapter.run(session.nativeSessionId, "next", undefined, undefined, undefined, { todoMcp: replacement }));
    expect(state.queryCalls[1].options.mcpServers).toEqual({ "agentroam-todo": replacement });
  });

  it.each(["initialize", "set", "status"])("does not send the prompt after Stop during Todo MCP %s", async phase => {
    state.sessions = [sdkSession("cc-1")];
    let release = () => {};
    state.todoMcpGate = method => method === phase ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve();
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const completed = drain(adapter.run("cc-1", "Never send", undefined, undefined, undefined, {
      todoMcp: { command: "node", args: ["todo.mjs"], env: {} },
    }));
    await vi.waitFor(() => expect(state.todoMcpCalls.some(call => call.method === phase)).toBe(true));
    await adapter.abort("cc-1");
    release();
    expect(await completed).toEqual([{ type: "turn_aborted" }]);
    expect(state.inputMessages).toEqual([]);
  });

  it.each([
    { servers: [{ name: "agentroam-todo", status: "failed", tools: [{ name: "todo_get" }] }] },
    { servers: [{ name: "agentroam-todo", status: "connected", tools: [] }] },
    { servers: [] },
  ])("refuses a missing or unavailable native Todo tool discovery: %j", async ({ servers }) => {
    state.sessions = [sdkSession("cc-1")];
    state.todoMcpServers = servers;
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const events = await drain(adapter.run("cc-1", "Never send", undefined, undefined, undefined, {
      todoMcp: { command: "node", args: ["todo.mjs"], env: {} },
    }));
    expect(events.some(event => event.type === "error")).toBe(true);
    expect(state.inputMessages).toEqual([]);
  });

  it("uses Claude Code native goal input and enables SDK skills", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await drain(adapter.run("cc-1", "ignored", undefined, undefined, undefined, {
      goal: { id: "goal-1", objective: "finish the migration" },
    }));

    expect(state.queryCalls[0].options.skills).toBe("all");
    expect(state.inputMessages[0]).toMatchObject({
      type: "user",
      message: { content: "/goal finish the migration" },
    });
    const restored = claudeHistoryToMessages([
      state.inputMessages[0],
      { type: "user", message: { content: "finish the migration" } },
    ]);
    expect(restored.map(row => [row.content, row.presentation?.isGoal])).toEqual([
      ["finish the migration", true], ["finish the migration", undefined],
    ]);
  });

  it("refuses to run a session that another client owns", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.openFiles = ["/root/proj/cc-1.jsonl"];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await expect(drain(adapter.run("cc-1", "hello"))).rejects.toMatchObject({
      name: "RuntimeSessionError",
      code: "SESSION_OCCUPIED",
    });
    expect(state.queryCalls).toHaveLength(0);
  });

  it("refuses concurrent runs of the same session", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const first = adapter.run("cc-1", "first")[Symbol.asyncIterator]();
    await first.next();

    await expect(drain(adapter.run("cc-1", "second"))).rejects.toMatchObject({
      name: "RuntimeSessionError",
      code: "SESSION_ALREADY_RUNNING",
    });

    await first.return?.();
  });

  it("reads the SDK suggestion after result without emitting it as output or another user turn", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "assistant", uuid: "a1", message: { content: [{ type: "text", text: "done" }] } },
      { type: "result", subtype: "success", is_error: false, result: "done" },
      { type: "prompt_suggestion", session_id: "cc-2", suggestion: "wrong session" },
      { type: "prompt_suggestion", session_id: "cc-1", suggestion: "  再跑下测试  " },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const events = await drain(adapter.run("cc-1", "hi"));
    expect(state.queryCalls[0].options.promptSuggestions).toBe(true);
    expect(events).toEqual([
      { type: "text_chunk", text: "done", nativeMessageId: "a1", nativeTextOffset: 0 },
      { type: "done", finalText: "done", forkPoint: { messageId: "a1" } },
    ]);
    await expect(adapter.requestComposerPrediction("cc-1", "a1")).resolves.toBe("再跑下测试");
    await expect(adapter.requestComposerPrediction("cc-1", "a2")).resolves.toBeNull();
    expect(state.inputMessages).toHaveLength(1);
    expect(state.closedQueries).toBe(1);
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "new" }];
    await drain(adapter.run("cc-1", "next"));
    await expect(adapter.requestComposerPrediction("cc-1", "a1")).resolves.toBeNull();
  });

  it("streams text deltas and finishes with the result text", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hel" } } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } },
      { type: "result", subtype: "success", is_error: false, result: "" },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const events = await drain(adapter.run("cc-1", "hi"));

    expect(events).toEqual([
      { type: "text_chunk", text: "hel" },
      { type: "text_chunk", text: "lo" },
      { type: "done", finalText: "hello" },
    ]);
  });

  it("reports per-turn main-loop usage including caches, not cumulative model totals", async () => {
    state.sessions = [sdkSession("cc-1")];
    const result = {
      type: "result", subtype: "success", is_error: false, result: "done",
      usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 30, cache_creation_input_tokens: 8 },
      duration_ms: 1234,
      modelUsage: { sonnet: { inputTokens: 9000, outputTokens: 8000 } }, total_cost_usd: 42,
    };
    state.stream = [result, result];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const events = await drain(adapter.run("cc-1", "first"));
    expect(events.filter((event) => event.type === "done" || event.type === "error")).toEqual([{
      type: "done", finalText: "done", durationMs: 1234,
      usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55, cacheReadTokens: 30, cacheWriteTokens: 8, source: "runtime", coverage: "partial" },
    }]);
    state.stream = [{ ...result, usage: undefined, duration_ms: undefined }];
    expect((await drain(adapter.run("cc-1", "second"))).at(-1)).toEqual({ type: "done", finalText: "done" });
  });

  it.each([
    undefined, {}, { input_tokens: 4 }, { output_tokens: 2 },
    { input_tokens: -1, output_tokens: 2 }, { input_tokens: NaN, output_tokens: 2 },
    { input_tokens: 4, output_tokens: Infinity }, { input_tokens: "4", output_tokens: 2 },
    { input_tokens: 1.5, output_tokens: 2 },
    { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: -1 },
    { input_tokens: 4, output_tokens: 2, cache_creation_input_tokens: NaN },
    { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 2 },
  ])("omits absent or invalid result usage without estimating zeros (%j)", async (usage) => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done", usage }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const events = await drain(adapter.run("cc-1", "hi"));
    expect(events.at(-1)).toEqual({ type: "done", finalText: "done" });
  });

  it.each(["success", "error_during_execution"])("retains explicit zero usage on %s results", async (subtype) => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{
      type: "result", subtype, is_error: subtype !== "success", result: "text", errors: ["boom"],
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, duration_ms: 0,
    }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    expect((await drain(adapter.run("cc-1", "hi"))).at(-1)).toEqual({
      ...(subtype === "success" ? { type: "done", finalText: "text" } : { type: "error", message: "text" }),
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, source: "runtime", coverage: "partial" }, durationMs: 0,
    });
  });

  it.each([-1, NaN, Infinity, "12"])("omits invalid result duration %s while retaining error usage", async (duration_ms) => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"], usage: { input_tokens: 4, output_tokens: 2 }, duration_ms }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    expect((await drain(adapter.run("cc-1", "hi"))).at(-1)).toEqual({
      type: "error", message: "boom", usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6, source: "runtime", coverage: "partial" },
    });
  });

  it("ignores other-session and child results instead of using their usage", async () => {
    state.sessions = [sdkSession("cc-1")];
    const base = { type: "result", subtype: "success", is_error: false, result: "stale", usage: { input_tokens: 100, output_tokens: 200 } };
    state.stream = [{ ...base, session_id: "other" }, { ...base, parent_tool_use_id: "child" }, { ...base, result: "current", usage: undefined }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    expect(await drain(adapter.run("cc-1", "hi"))).toEqual([{ type: "done", finalText: "current" }]);
  });

  it("does not reuse an earlier result after the main loop starts another turn", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "agent-tool", task_type: "local_agent", description: "Inspect", is_backgrounded: true },
      { type: "result", subtype: "success", is_error: false, result: "old", usage: { input_tokens: 3, output_tokens: 2 } },
      { type: "assistant", message: { content: [{ type: "text", text: "new turn" }] } },
      { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", output_file: "/tmp/task", summary: "finished" },
      { type: "result", subtype: "success", is_error: false, result: "new" },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const terminal = (await drain(adapter.run("cc-1", "hi"))).filter((event) => event.type === "done" || event.type === "error");
    expect(terminal).toEqual([{ type: "done", finalText: "new" }]);
  });

  it("keeps available main-loop usage on abort while a background task is outstanding", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "agent-tool", task_type: "local_agent", description: "Inspect", is_backgrounded: true },
      { type: "result", subtype: "success", is_error: false, result: "launched", usage: { input_tokens: 3, output_tokens: 2 }, duration_ms: 120 },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const events = [];
    for await (const event of adapter.run("cc-1", "delegate")) {
      events.push(event);
      if (event.type === "context_usage") await adapter.abort("cc-1");
    }
    expect(events.filter((event) => event.type === "done" || event.type === "error" || event.type === "turn_aborted")).toEqual([{
      type: "turn_aborted", durationMs: 120,
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, source: "runtime", coverage: "partial" },
    }]);
  });

  it("streams Claude thinking before text without duplicating completed blocks", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "inspect" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "answer" } } },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "inspect" }, { type: "text", text: "answer" }] } },
      { type: "result", subtype: "success", is_error: false, result: "" },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const events = await drain(adapter.run("cc-1", "hi"));

    expect(events).toEqual([
      { type: "reasoning_summary_delta", itemId: "claude:thinking", sectionIndex: 0, delta: "inspect" },
      { type: "text_chunk", text: "answer" },
      { type: "done", finalText: "answer" },
    ]);
  });

  it("waits for a background subagent notification before emitting the main done event", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      {
        type: "assistant", parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "agent-tool", name: "Agent", input: { prompt: "inspect" } }] },
      },
      {
        type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "agent-tool",
        task_type: "local_agent", subagent_type: "Explore", description: "Inspect", is_backgrounded: true,
      },
      { type: "result", subtype: "success", is_error: false, result: "launched" },
      {
        type: "assistant", parent_tool_use_id: "agent-tool",
        message: { content: [{ type: "text", text: "Child finished" }] },
      },
      {
        type: "system", subtype: "task_updated", task_id: "task-1",
        patch: { status: "completed" },
      },
      {
        type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "agent-tool",
        status: "completed", output_file: "/tmp/task", summary: "Child finished",
        usage: { total_tokens: 12, tool_uses: 2, duration_ms: 3200 },
      },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const events = await drain(adapter.run("cc-1", "delegate"));

    expect(state.queryCalls[0].options).toMatchObject({
      includePartialMessages: true,
      forwardSubagentText: true,
      agentProgressSummaries: true,
    });
    expect(events.map((event) => event.type)).toEqual([
      "tool_call",
      "native_subagent_update",
      "native_subagent_update",
      "native_subagent_update",
      "native_subagent_update",
      "done",
    ]);
    expect(events.at(-2)).toMatchObject({
      activity: { status: "completed", summary: "Child finished", toolUses: 2 },
    });
    expect(events.at(-1)).toEqual({ type: "done", finalText: "launched" });
  });

  it("reports a protocol error when the SDK ends with a background subagent still active", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{
      type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "agent-tool",
      task_type: "local_agent", description: "Inspect", is_backgrounded: true,
    }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const events = await drain(adapter.run("cc-1", "delegate"));

    expect(events).toEqual([
      expect.objectContaining({ activity: expect.objectContaining({ status: "running" }) }),
      expect.objectContaining({ activity: expect.objectContaining({ status: "stopped" }) }),
      expect.objectContaining({ type: "error", code: "NATIVE_PROTOCOL_ERROR" }),
    ]);
  });

  it("sends ordered base64 image blocks with the initial user message", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const webp = Buffer.from("RIFF0000WEBP", "ascii");

    await drain(adapter.run("cc-1", "inspect both", [
      `data:image/png;base64,${png.toString("base64")}`,
      `data:image/webp;base64,${webp.toString("base64")}`,
    ]));

    await vi.waitFor(() => expect(state.inputMessages).toHaveLength(1));
    expect(state.inputMessages[0]).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "inspect both" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/webp", data: webp.toString("base64") },
          },
        ],
      },
      parent_tool_use_id: null,
    });
  });

  it("rejects unsupported image data before opening an SDK query", async () => {
    state.sessions = [sdkSession("cc-1")];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await expect(drain(adapter.run("cc-1", "inspect", ["data:image/avif;base64,AAAA"])))
      .rejects.toMatchObject({ code: "NATIVE_PROTOCOL_ERROR" });
    expect(state.queryCalls).toHaveLength(0);
  });

  it("injects steering input into the active streaming query with now priority", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "assistant", message: { content: [{ type: "text", text: "working" }] } },
      { type: "result", subtype: "success", is_error: false, result: "done" },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const iterator = adapter.run("cc-1", "initial")[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { type: "text_chunk", text: "working" },
    });
    await expect(adapter.steer("cc-1", "focus on tests")).resolves.toBe(true);
    await expect(adapter.steer("cc-1", "inspect image", undefined, ["data:image/png;base64,iVBORw0KGgoB"])).resolves.toBe(true);
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { type: "done", finalText: "done" },
    });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });

    await vi.waitFor(() => expect(state.inputMessages).toHaveLength(3));
    expect(state.inputMessages).toEqual([
      {
        type: "user",
        message: { role: "user", content: "initial" },
        parent_tool_use_id: null,
      },
      {
        type: "user",
        message: { role: "user", content: "focus on tests" },
        uuid: expect.any(String),
        parent_tool_use_id: null,
        priority: "now",
      },
      {
        type: "user", parent_tool_use_id: null, priority: "now",
        uuid: expect.any(String),
        message: { role: "user", content: [
          { type: "text", text: "inspect image" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoB" } },
        ] },
      },
    ]);
    await expect(adapter.steer("cc-1", "too late")).resolves.toBe(false);
  });

  it("surfaces SDK failures as error events", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"] }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const events = await drain(adapter.run("cc-1", "hi"));

    expect(events).toEqual([{ type: "error", message: "boom" }]);
  });

  it("rejects a session id that does not match the SDK init message", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "system", subtype: "init", session_id: "cc-other" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const events = await drain(adapter.run("cc-1", "hi"));

    expect(events[0]).toMatchObject({ type: "error", code: "NATIVE_PROTOCOL_ERROR" });
    expect(events[0]).toMatchObject({ message: expect.stringContaining("cc-other") });
  });

  it("uses Claude bypass permissions without installing a callback in full access mode", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    state.triggerPermission = true;
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await drain(adapter.run("cc-1", "run without approval", undefined, undefined, undefined, {
      permissionMode: "full-access",
    }));

    expect(state.queryCalls[0].options).toMatchObject({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
    expect(state.queryCalls[0].options).not.toHaveProperty("canUseTool");
    expect(state.permissionResult).toBeNull();
  });

  it("keeps shell, network, and unknown Claude tools behind approval in auto mode", () => {
    const cwd = "/repo";
    expect(requiresClaudeApproval("auto-approval", classifyClaudePermission("Bash", { command: "pwd" }, cwd))).toBe(true);
    expect(requiresClaudeApproval("auto-approval", classifyClaudePermission("WebFetch", { url: "https://example.test" }, cwd))).toBe(true);
    expect(requiresClaudeApproval("auto-approval", classifyClaudePermission("UnrecognizedTool", {}, cwd))).toBe(true);
    expect(requiresClaudeApproval("auto-approval", classifyClaudePermission("Read", { file_path: "README.md" }, cwd))).toBe(false);
    expect(requiresClaudeApproval("auto-approval", classifyClaudePermission("Write", { file_path: "src/new.ts" }, cwd))).toBe(false);
  });

  it("routes an auto-approved Claude shell request through the persisted approval path", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "assistant", message: { content: [{ type: "text", text: "running" }] } },
      { type: "result", subtype: "success", is_error: false, result: "ok" },
    ];
    state.triggerPermission = true;
    state.signal = new AbortController().signal;
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const events: any[] = [];

    for await (const event of adapter.run("cc-1", "run pwd", undefined, undefined, undefined, {
      permissionMode: "auto-approval",
    })) {
      events.push(event);
      if (event.type === "ask_user") {
        await adapter.answerQuestion(event.questionId, { answer: "允许一次" });
      }
    }

    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "ask_user", questionId: "claude:cc-1:req-1" }),
    ]));
    await expect(state.permissionResult).resolves.toMatchObject({ behavior: "allow" });
  });

  it("routes permission prompts through the ask-user contract and resolves allow", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "assistant", message: { content: [{ type: "text", text: "running" }] } },
      { type: "result", subtype: "success", is_error: false, result: "ok" },
    ];
    state.triggerPermission = true;
    state.signal = new AbortController().signal;
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const events: any[] = [];
    let answered = false;
    for await (const event of adapter.run("cc-1", "run pwd", undefined, undefined, undefined, {
      permissionMode: "request-approval",
    })) {
      events.push(event);
      if (event.type === "ask_user" && !answered) {
        answered = true;
        await adapter.answerQuestion(event.questionId, { answer: "允许一次" });
      }
    }

    const question = events.find((event) => event.type === "ask_user");
    expect(question).toMatchObject({ questionId: "claude:cc-1:req-1", question: "运行命令" });
    expect(question.options.map((option: any) => option.label))
      .toEqual(["允许一次", "本会话允许", "拒绝", "取消"]);
    await expect(state.permissionResult).resolves.toMatchObject({
      behavior: "allow",
      updatedInput: { command: "pwd" },
    });
    expect(await adapter.answerQuestion("claude:cc-1:req-1", { answer: "允许一次" })).toBe(false);
  });

  it("denies and interrupts on cancel, and records session-wide permissions", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "assistant", message: { content: [{ type: "text", text: "running" }] } },
      { type: "result", subtype: "success", is_error: false, result: "ok" },
    ];
    state.triggerPermission = true;
    state.signal = new AbortController().signal;
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    for await (const event of adapter.run("cc-1", "run pwd", undefined, undefined, undefined, {
      permissionMode: "request-approval",
    })) {
      if (event.type === "ask_user") await adapter.answerQuestion(event.questionId, { answer: "取消" });
    }
    await expect(state.permissionResult).resolves.toMatchObject({ behavior: "deny", interrupt: true });

    state.triggerPermission = true;
    state.stream = [
      { type: "assistant", message: { content: [{ type: "text", text: "running again" }] } },
      { type: "result", subtype: "success", is_error: false, result: "ok" },
    ];
    for await (const event of adapter.run("cc-1", "again", undefined, undefined, undefined, {
      permissionMode: "request-approval",
    })) {
      if (event.type === "ask_user") await adapter.answerQuestion(event.questionId, { answer: "本会话允许" });
    }
    const allowed = await state.permissionResult;
    expect(allowed.behavior).toBe("allow");
    expect(allowed.updatedPermissions).toHaveLength(1);
  });

  it("aborts an active query and stays silent when nothing is running", async () => {
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    await expect(adapter.abort("nothing")).resolves.toBeUndefined();
    expect(state.interrupted).toBe(0);

    state.sessions = [sdkSession("cc-1")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "ok" }];
    const iterator = adapter.run("cc-1", "hi")[Symbol.asyncIterator]();
    await iterator.next();
    await adapter.abort("cc-1");

    expect(state.interrupted).toBe(1);
    await iterator.return?.();
  });

  it("closes active queries and rejects pending permissions on dispose", async () => {
    state.sessions = [sdkSession("cc-1")];
    state.stream = [
      { type: "assistant", message: { content: [{ type: "text", text: "running" }] } },
      { type: "result", subtype: "success", is_error: false, result: "ok" },
    ];
    state.triggerPermission = true;
    state.signal = new AbortController().signal;
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    for await (const event of adapter.run("cc-1", "hi", undefined, undefined, undefined, {
      permissionMode: "request-approval",
    })) {
      if (event.type === "ask_user") {
        await adapter.dispose();
        break;
      }
    }

    await expect(state.permissionResult).resolves.toMatchObject({
      behavior: "deny",
      message: "Customer Agent is shutting down",
      interrupt: true,
    });
    expect(state.closedQueries).toBeGreaterThan(0);
  });
});

async function drain(iterable: AsyncIterable<any>): Promise<any[]> {
  const events: any[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe("Claude model & reasoning-effort overrides", () => {
  it("forwards per-run model and effort into the SDK query options", async () => {
    state.sessions = [sdkSession("cc-model")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await drain(adapter.run("cc-model", "hello", undefined, undefined, undefined, {
      model: { id: "claude-opus-4-6" },
      reasoningEffort: "high",
    }));

    expect(state.queryCalls[0].options.model).toBe("claude-opus-4-6");
    expect(state.queryCalls[0].options.effort).toBe("high");
  });

  it("omits model and effort when the run carries none", async () => {
    state.sessions = [sdkSession("cc-model")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "done" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await drain(adapter.run("cc-model", "hello"));

    expect(state.queryCalls[0].options.model).toBeUndefined();
    expect(state.queryCalls[0].options.effort).toBeUndefined();
  });

  it("exposes the stable model aliases for the picker", async () => {
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    const models = await adapter.listModels();
    expect(models.map((model) => model.id)).toEqual(["sonnet", "opus", "haiku"]);
    expect(models.find((model) => model.id === "opus")?.reasoningEfforts).toContain("max");
  });
});

describe("Claude session management", () => {
  it("forks a session through the SDK fork API with a copy title", async () => {
    state.sessions = [sdkSession("cc-fork")];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const forked = await adapter.fork!("cc-fork");

    expect(state.forkCalls).toHaveLength(1);
    expect(state.forkCalls[0].sessionId).toBe("cc-fork");
    expect(state.forkCalls[0].options.dir).toBe("/repo");
    expect(state.forkCalls[0].options.title).toBe("summary cc-fork（副本）");
    expect(forked.nativeSessionId).toBe("fedcba98-7654-4321-89ab-fedcba987654");
    expect(forked.title).toBe("summary cc-fork（副本）");
    expect(forked.cwd).toBe("/repo");
    expect(forked.canResume).toBe(true);
    expect(forked.canDelete).toBe(true);
  });

  it("forks inclusively through the selected assistant UUID and rejects stale points", async () => {
    state.sessions = [sdkSession("cc-fork")];
    state.messages = [
      { type: "user", uuid: "u1", message: { content: "q1" } },
      { type: "assistant", uuid: "a1", message: { content: "a1" } },
      { type: "user", uuid: "u2", message: { content: "q2" } },
      { type: "assistant", uuid: "a2", message: { content: "a2" } },
    ] as SessionMessage[];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    await adapter.fork("cc-fork", { messageId: "a1" });
    expect(state.forkCalls[0].options.upToMessageId).toBe("a1");
    await expect(adapter.fork("cc-fork", { messageId: "missing" })).rejects.toThrow();
    expect(state.forkCalls).toHaveLength(1);
  });

  it("deletes a session through the SDK delete API", async () => {
    state.sessions = [sdkSession("cc-del")];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await adapter.delete!("cc-del");

    expect(state.deleteCalls).toHaveLength(1);
    expect(state.deleteCalls[0].sessionId).toBe("cc-del");
    expect(state.deleteCalls[0].options.dir).toBe("/repo");
  });

  it("renames a session through the SDK rename API", async () => {
    state.sessions = [sdkSession("cc-rename")];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    await adapter.renameSession!("cc-rename", "  新标题  ");

    expect(state.renameCalls).toHaveLength(1);
    expect(state.renameCalls[0].title).toBe("新标题");
    expect(state.renameCalls[0].options.dir).toBe("/repo");
  });

  it("marks discovered sessions as deletable", async () => {
    state.sessions = [sdkSession("cc-list")];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });

    const sessions = await adapter.discoverSessions();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].canDelete).toBe(true);
  });

  it("refuses to delete a session that is currently running", async () => {
    state.sessions = [sdkSession("cc-run")];
    state.stream = [{ type: "result", subtype: "success", is_error: false, result: "ok" }];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: "/tmp/claude-projects" });
    // `run` is typed as AsyncIterable (the adapter contract), so drive it through
    // the async iterator protocol rather than generator-only `.next()`.
    const running = adapter.run("cc-run", "hi")[Symbol.asyncIterator]();
    await running.next();

    await expect(adapter.delete!("cc-run")).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
    expect(state.deleteCalls).toHaveLength(0);
    await running.return?.(undefined);
  });
});

describe("Claude native history paging", () => {
  const SESSION_ID = "123e4567-e89b-42d3-a456-426614174000";

  async function createTranscript(lines: string[]): Promise<{ root: string; path: string }> {
    const root = await mkdtemp(join(tmpdir(), "claude-pager-"));
    temporaryDirectories.push(root);
    const projectDir = join(root, "-repo");
    await mkdir(projectDir, { recursive: true });
    const path = join(projectDir, `${SESSION_ID}.jsonl`);
    await writeFile(path, lines.join("\n") + "\n");
    return { root, path };
  }

  function transcriptLines(): string[] {
    return [
      JSON.stringify({ type: "user", message: { content: "first question" } }),
      JSON.stringify({ type: "assistant", message: { content: [
        { type: "text", text: "first answer" },
        { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/tmp/a" } },
      ] } }),
      JSON.stringify({ type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "tool-1", content: "contents" },
      ] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "second answer" }] } }),
      JSON.stringify({ type: "user", message: { content: "second question" } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "second answer2" }] } }),
      JSON.stringify({ type: "user", message: { content: "meta noise" }, isMeta: true }),
      JSON.stringify({ type: "user", message: { content: "sidechain noise" }, isSidechain: true }),
      JSON.stringify({ type: "system", message: { content: "hidden" } }),
    ];
  }

  it.each(["guide", "start"])("retains the run input for a latest page starting at a Claude steer (%s)", async guide => {
    const { root, path } = await createTranscript(transcriptLines());
    state.sessions = [sdkSession(SESSION_ID)];
    state.stream = [
      { type: "assistant", message: { content: [{ type: "text", text: "early" }] } },
      { type: "result", subtype: "success", is_error: false, result: "later" },
    ];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });
    const iterator = adapter.run(SESSION_ID, "start")[Symbol.asyncIterator]();
    await iterator.next();
    const queueId = "523e4567-e89b-42d3-a456-426614174001";
    expect(await adapter.steer(SESSION_ID, guide, queueId)).toBe(true);
    await vi.waitFor(() => expect(state.inputMessages).toHaveLength(2));
    expect(state.inputMessages[1].uuid).toBe(queueId);
    const rows = [state.inputMessages[0], { type: "assistant", message: { content: "early" } },
      state.inputMessages[1], { type: "assistant", message: { content: "later" } }];
    state.messages = rows;
    await appendFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    await iterator.return?.(undefined);
    const reopened = new ClaudeRuntimeAdapter({ sessionRoot: root, steeringIds: () => [queueId] });
    for (const detail of [await adapter.getSessionPaged(SESSION_ID, { limit: 1 }), await adapter.getSession(SESSION_ID),
      await reopened.getSessionPaged(SESSION_ID, { limit: 1 })]) {
      expect(detail.messages.map(m => m.content)).toEqual(["start", "early", guide, "later"]);
      expect(detail.messages[2].name).toMatch(/^__native_steered:/);
      const merged = mergeProjectionMessages(detail.messages, {
        runId: "run", agentType: "claude-code", input: "start", sessionId: "session", nativeSessionId: SESSION_ID,
        createdAt: 0, nextSequence: 2, permissionMode: "auto-approval", controller: "web", status: "active", goalId: null, terminalAt: null,
      }, ["early", "later"].map((text, i) => ({ runId: "run", sequence: i + 1, event: { type: "text_chunk", text } })));
      expect(merged).toEqual(detail.messages);
    }
    const older = await adapter.getSessionPaged(SESSION_ID, { before: "history.v1.5", limit: 1 });
    expect(older.messages.map(m => m.content)).toEqual(["second question", "second answer2"]);
  });

  it("serves the latest window with history ids and metadata", async () => {
    const { root } = await createTranscript(transcriptLines());
    state.sessions = [sdkSession(SESSION_ID)];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });

    const page = await adapter.getSessionPaged!(SESSION_ID, { limit: 2 });

    expect(page.messages.map((message) => `${message.role}:${message.content}`)).toEqual([
      "user:second question",
      "assistant:second answer2",
    ]);
    expect(page.messages.every((message) => typeof message.historyId === "string" && message.historyId)).toBe(true);
    expect(page.history).toMatchObject({
      totalItems: 5,
      hasMore: true,
      nextCursor: "history.v1.3",
      olderCursor: "history.v1.3",
      newerCursor: null,
      kind: "latest",
      delivery: "legacy-full",
    });
    expect(page.history?.revision).toBeTruthy();
  });

  it("serves older pages by cursor and keeps tool results beside their carrier", async () => {
    const { root } = await createTranscript(transcriptLines());
    state.sessions = [sdkSession(SESSION_ID)];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });

    const latest = await adapter.getSessionPaged!(SESSION_ID, { limit: 2 });
    const older = await adapter.getSessionPaged!(SESSION_ID, { before: latest.history!.nextCursor! });

    expect(older.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    const toolResult = older.messages.find((message) => message.role === "tool");
    expect(toolResult?.toolCallId).toBe("tool-1");
    expect(older.history).toMatchObject({ totalItems: 5, hasMore: false, nextCursor: null, kind: "latest" });
    expect(older.history?.revision).toBe(latest.history?.revision);
  });

  it("builds a query index over the same ordinal space", async () => {
    const { root } = await createTranscript(transcriptLines());
    state.sessions = [sdkSession(SESSION_ID)];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });

    const [page, index] = await Promise.all([
      adapter.getSessionPaged!(SESSION_ID, { limit: 2 }),
      adapter.getQueryIndex!(SESSION_ID),
    ]);

    expect(index?.totalQueries).toBe(2);
    expect(index?.entries.map((entry) => entry.preview)).toEqual(["first question", "second question"]);
    expect(index?.revision).toBe(page.history?.revision);
    expect(index?.entries[0].pageToken.startsWith("history-anchor.v1.")).toBe(true);
  });

  it("picks up appended transcript lines without a full rebuild", async () => {
    const { root, path } = await createTranscript(transcriptLines());
    state.sessions = [sdkSession(SESSION_ID)];
    const adapter = new ClaudeRuntimeAdapter({ occupancyTtlMs: 0, sessionRoot: root });

    const first = await adapter.getSessionPaged!(SESSION_ID, { limit: 2 });
    expect(first.history?.totalItems).toBe(5);

    const { appendFile } = await import("node:fs/promises");
    await appendFile(path, [
      JSON.stringify({ type: "user", message: { content: "third question" } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "third answer" }] } }),
    ].join("\n") + "\n");

    const second = await adapter.getSessionPaged!(SESSION_ID, { limit: 2 });
    expect(second.history?.totalItems).toBe(7);
    expect(second.messages.map((message) => `${message.role}:${message.content}`)).toEqual([
      "user:third question",
      "assistant:third answer",
    ]);
  });
});
