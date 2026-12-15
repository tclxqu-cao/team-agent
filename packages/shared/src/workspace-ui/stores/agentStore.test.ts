import { beforeEach, describe, expect, it } from "vitest";
import { messageActionPolicy } from "../lib/messages/message-actions";
import {
  findLatestContextUsage,
  createAgentStore,
  reduceNativeSubagentActivities,
  resolveVisibleSessionMessages,
  useAgentStore,
  type ContextUsageSnapshot,
} from "./agentStore";

describe("independent desktop pane stores", () => {
  it("keeps simultaneous streams, run completion and selected history separate", () => {
    const left = createAgentStore(), right = createAgentStore();
    left.getState().setSessionId("left"); right.getState().setSessionId("right");
    left.getState().setRunningSession("left"); right.getState().setRunningSession("right");
    left.getState().setSessionModelProfile("left", "model-a"); right.getState().setSessionModelProfile("right", "model-b");
    left.getState().appendText("left output", "left"); right.getState().appendText("right output", "right");
    left.getState().setRunningSession(null);
    expect(left.getState().messages.map(message => message.content)).toEqual(["left output"]);
    expect(right.getState().messages.map(message => message.content)).toEqual(["right output"]);
    expect(right.getState().runningSessionId).toBe("right");
    left.getState().setSessionId("replacement");
    expect(left.getState().messages).toEqual([]);
    expect(left.getState().getMessagesForSession("left")[0].content).toBe("left output");
    expect(right.getState().sessionId).toBe("right");
    expect(right.getState().getMessagesForSession("left")).toEqual([]);
    expect(left.getState().modelProfileBySession).toEqual({ left: "model-a" });
    expect(right.getState().modelProfileBySession).toEqual({ right: "model-b" });
  });
});

function createUsage(requestIndex: number): ContextUsageSnapshot {
  return {
    requestIndex,
    providerId: "mock",
    modelId: "mock-model",
    maxTokens: 100_000,
    totalTokens: requestIndex * 100,
    ratio: requestIndex / 1000,
    estimationMode: "heuristic",
    segments: [{ category: "systemBase", tokens: requestIndex * 100 }],
  };
}

describe("agentStore session message cache", () => {
  beforeEach(() => {
    useAgentStore.setState({
      messages: [],
      messagesBySession: {},
      historyWindowsBySession: {},
      contextUsageBySession: {},
      runtimeProgressBySession: {},
      nativeSubagentsBySession: {},
      currentText: "",
      runningSessionId: null,
      sessionId: null,
      todos: [],
      cronTasks: [],
    });
  });

  it("keeps each history cursor paired with its cached messages across session switches", () => {
    const store = useAgentStore.getState();
    const first = [{ id: "first", role: "user" as const, content: "first", timestamp: 1 }];
    const second = [{ id: "second", role: "user" as const, content: "second", timestamp: 2 }];
    store.setSessionId("first-session");
    store.setMessages(first, "first-session", { kind: "latest", olderCursor: "before-first" });
    store.setSessionId("second-session");
    store.setMessages(second, "second-session", { kind: "latest", olderCursor: null });
    store.setSessionId("first-session");

    expect(store.getMessagesForSession("first-session")).toEqual(first);
    expect(store.getSessionHistoryWindow("first-session")?.olderCursor).toBe("before-first");
    expect(store.getSessionHistoryWindow("second-session")?.olderCursor).toBeNull();
    store.setMessages([...first, { ...first[0], id: "live", content: "live" }], "first-session");
    expect(store.getSessionHistoryWindow("first-session")?.olderCursor).toBe("before-first");
    store.clearMessages("first-session");
    expect(store.getMessagesForSession("first-session")).toEqual([]);
    expect(store.getSessionHistoryWindow("first-session")).toBeUndefined();
    expect(store.getSessionHistoryWindow("second-session")?.olderCursor).toBeNull();
  });

  it("hides the previous session while a newly selected session takes over the store", () => {
    const previous = [{ id: "old", role: "assistant" as const, content: "old history", timestamp: 1 }];
    const next = [{ id: "new", role: "user" as const, content: "new question", timestamp: 2 }];

    expect(resolveVisibleSessionMessages(previous, { new: next }, "old", "new")).toEqual(next);
    expect(resolveVisibleSessionMessages(previous, {}, "old", "empty")).toEqual([]);
    expect(resolveVisibleSessionMessages(previous, { old: previous }, "old", null)).toEqual([]);
    expect(resolveVisibleSessionMessages(previous, { old: previous }, "old", "old")).toBe(previous);
    expect(resolveVisibleSessionMessages(previous, { old: previous }, "old", undefined)).toBe(previous);
  });

  it("renders one row per message identity before switching to a new session", () => {
    const old = { id: "replayed", role: "assistant" as const, content: "old output", timestamp: 1 };
    const question = { id: "question", role: "user" as const, content: "continue", timestamp: 2 };
    const latest = { ...old, content: "latest output", timestamp: 3 };
    const previous = [old, question, latest];
    const cache = { old: previous };

    expect(resolveVisibleSessionMessages(previous, cache, "old", "old")).toEqual([question, latest]);
    expect(resolveVisibleSessionMessages([], cache, "other", "old")).toEqual([question, latest]);
    expect(resolveVisibleSessionMessages(previous, cache, "old", undefined)).toEqual([question, latest]);
    expect(resolveVisibleSessionMessages(previous, cache, "old", null)).toEqual([]);
    expect(previous).toEqual([old, question, latest]);
  });

  it("keeps live run results with their session across navigation without inventing an assistant", () => {
    const store = useAgentStore.getState();
    store.setSessionId("visible");
    store.addMessage({ id: "visible-user", role: "user", content: "visible", timestamp: 1 }, "visible");
    store.addMessage({ id: "background-user", role: "user", content: "background", timestamp: 1 }, "background");
    const failed = { status: "failed" as const, reason: "quota_exceeded" as const, durationMs: 1_000, runId: "r1" };
    store.applyRunResult({ type: "error", result: failed }, "background");
    expect(useAgentStore.getState().messages[0].presentation?.runResult).toBeUndefined();
    expect(store.getMessagesForSession("background")).toHaveLength(1);
    store.setSessionId("background");
    expect(useAgentStore.getState().messages[0].presentation?.runResult).toEqual(failed);
    store.applyRunResult({ type: "done", result: { ...failed, status: "completed", reason: "completed" } }, "background");
    expect(useAgentStore.getState().messages[0].presentation?.runResult).toEqual(failed);
  });

  it("does not use reported token usage as a context snapshot", () => {
    expect(findLatestContextUsage([{ type: "done", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }])).toBeUndefined();
  });

  it("keeps background session text out of the visible message list", () => {
    useAgentStore.getState().setSessionId("visible");
    useAgentStore.getState().appendText("background text", "background");

    expect(useAgentStore.getState().messages).toEqual([]);
    expect(useAgentStore.getState().getMessagesForSession("background")).toMatchObject([
      { role: "assistant", content: "background text" },
    ]);
  });

  it("keeps streaming one reply when a pending goal sits at the end of the queue", () => {
    const store = useAgentStore.getState();
    store.setSessionId("visible");
    store.appendText("first ", "visible");
    store.addMessage({ id: "goal", role: "user", content: "next", isGoal: true, isQueued: true, timestamp: 1 }, "visible");
    store.appendText("second", "visible");
    expect(store.getMessagesForSession("visible").map(message => message.content)).toEqual(["first second", "next"]);
  });

  it("keeps an explicit new session empty when the store identity is also empty", () => {
    const previous = [{ id: "old", role: "assistant" as const, content: "old history", timestamp: 1 }];
    const cache = { old: previous };
    for (const selected of [null, "", "   "]) {
      for (const storeSession of [null, "", "   ", "old"]) {
        expect(resolveVisibleSessionMessages(previous, cache, storeSession, selected)).toEqual([]);
      }
    }
    expect(cache.old).toBe(previous);
    expect(resolveVisibleSessionMessages(previous, cache, "old", undefined)).toBe(previous);
    expect(resolveVisibleSessionMessages(previous, cache, "old", "old")).toBe(previous);
  });

  it("preserves a running session and its output while the workspace welcome is visible", () => {
    const store = useAgentStore.getState();
    store.setSessionId("running");
    store.setRunningSession("running");
    store.appendText("before navigation", "running");
    store.setSessionId("");
    store.appendText(" and background output", "running");

    expect(useAgentStore.getState().runningSessionId).toBe("running");
    expect(useAgentStore.getState().messages).toEqual([]);
    expect(store.getMessagesForSession("running")[0].content).toBe("before navigation and background output");
    store.setSessionId("running");
    expect(useAgentStore.getState().messages).toEqual(store.getMessagesForSession("running"));
  });

  it("does not copy the previous history when a newly selected session receives text", () => {
    const store = useAgentStore.getState();
    store.setSessionId("old");
    store.addMessage({ id: "old-question", role: "user", content: "push to Gitee", timestamp: 1 });
    store.appendText("old answer", "old");
    const oldMessages = store.getMessagesForSession("old");

    store.setSessionId("new");
    store.appendText("new answer", "new");

    expect(useAgentStore.getState().messages).toMatchObject([
      { role: "assistant", content: "new answer" },
    ]);
    expect(store.getMessagesForSession("new")).toEqual(useAgentStore.getState().messages);
    expect(store.getMessagesForSession("old")).toEqual(oldMessages);
  });

  it("selects cached history atomically and preserves it when selecting the same session", () => {
    const store = useAgentStore.getState();
    store.setSessionId("old");
    store.appendText("old answer");
    store.addMessage({ id: "new-question", role: "user", content: "new question", timestamp: 2 }, "new");
    store.setSessionId("new");
    expect(useAgentStore.getState().currentText).toBe("");
    expect(useAgentStore.getState().messages).toEqual(store.getMessagesForSession("new"));
    store.appendText("streaming");
    store.setSessionId("new");
    expect(useAgentStore.getState().currentText).toBe("streaming");
    store.setSessionId("");
    expect(useAgentStore.getState().messages).toEqual([]);
    expect(store.getMessagesForSession("old")[0].content).toBe("old answer");
  });

  it.each(["visible", "background"])("keeps tool execution and final output outside cards in %s sessions", (sid) => {
    const store = useAgentStore.getState();
    store.setSessionId("visible");
    store.addMessage({
      id: "question", role: "assistant", content: "", timestamp: 1,
      askUser: { questionId: "q1", question: "选择配置", answered: true },
    }, sid);
    store.addMessage({
      id: "command", role: "assistant", content: "", timestamp: 2,
      toolCalls: [{ id: "tc1", name: "bash", arguments: {} }],
    }, sid);
    store.updateToolResult("tc1", "分镜已生成", false, sid);
    store.addMessage({
      id: "workbench", role: "assistant", content: "", timestamp: 3,
      widget: { widgetId: "w1", widgetType: "storyboard_workbench", data: { status: "generating" } },
    }, sid);
    store.appendText("分镜完成，", sid);
    store.appendText("视频尚未生成。", sid);

    const messages = store.getMessagesForSession(sid);
    expect(messages).toHaveLength(4);
    expect(messages[0].toolCalls).toBeUndefined();
    expect(messages[1].toolCalls?.[0].result).toBe("分镜已生成");
    expect(messages[2].content).toBe("");
    expect(messages[3]).toMatchObject({ role: "assistant", content: "分镜完成，视频尚未生成。" });
    expect(messages[3].widget).toBeUndefined();
    expect(messageActionPolicy(messages, 3, true).showCompletion).toBe(false);
    expect(messageActionPolicy(messages, 3, false).showCompletion).toBe(true);
    expect(useAgentStore.getState().messages).toEqual(sid === "visible" ? messages : []);
    store.updateMessage(messages[3].id, (message) => ({
      ...message, presentation: { completionDurationMs: 90000 },
    }), sid);
    expect(store.getMessagesForSession(sid)[3].presentation?.completionDurationMs).toBe(90000);
    if (sid === "visible") {
      expect(useAgentStore.getState().messages[3].presentation?.completionDurationMs).toBe(90000);
    }
  });

  it("keeps commands after a widget in their own visible message", () => {
    const store = useAgentStore.getState();
    store.setSessionId("visible");
    store.addMessage({
      id: "workbench", role: "assistant", content: "", timestamp: 1,
      widget: { widgetId: "w1", widgetType: "storyboard_workbench", data: {} },
    });
    store.addMessage({
      id: "command", role: "assistant", content: "", timestamp: 2,
      toolCalls: [{ id: "tc1", name: "bash", arguments: {} }],
    });
    expect(useAgentStore.getState().messages).toHaveLength(2);
    expect(useAgentStore.getState().messages[0].toolCalls).toBeUndefined();
    expect(useAgentStore.getState().messages[1].widget).toBeUndefined();
  });

  it("updates visible messages when the event belongs to the current session", () => {
    useAgentStore.getState().setSessionId("visible");
    useAgentStore.getState().appendText("hello", "visible");

    expect(useAgentStore.getState().messages).toMatchObject([
      { role: "assistant", content: "hello" },
    ]);
    expect(useAgentStore.getState().getMessagesForSession("visible")).toMatchObject([
      { role: "assistant", content: "hello" },
    ]);
  });

  it("updates a background session cache without replacing the visible messages", () => {
    const visible = [{
      id: "visible-message",
      role: "assistant" as const,
      content: "keep me visible",
      timestamp: 1,
    }];
    const background = [{
      id: "background-message",
      role: "assistant" as const,
      content: "completed in background",
      timestamp: 2,
    }];
    const store = useAgentStore.getState();
    store.setSessionId("visible");
    store.setMessages(visible, "visible");
    useAgentStore.setState({ currentText: "visible stream" });

    useAgentStore.getState().setMessages(background, "background");

    expect(useAgentStore.getState().messages).toEqual(visible);
    expect(useAgentStore.getState().currentText).toBe("visible stream");
    expect(useAgentStore.getState().getMessagesForSession("background")).toEqual(background);
  });

  it("merges assistant tool calls into the prior assistant text in a background session", () => {
    const store = useAgentStore.getState();
    store.setSessionId("visible");
    store.appendText("I will read a file", "background");
    store.addMessage({
      id: "tool-call-message",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "tc1", name: "read_file", arguments: { path: "a.ts" } }],
      timestamp: 1,
    }, "background");
    store.updateToolResult("tc1", "file content", false, "background");

    const background = useAgentStore.getState().getMessagesForSession("background");
    expect(background).toHaveLength(1);
    expect(background[0]).toMatchObject({ role: "assistant", content: "I will read a file" });
    expect(background[0].toolCalls?.[0]).toMatchObject({ id: "tc1", result: "file content", isError: false });
    expect(useAgentStore.getState().messages).toEqual([]);
  });

  it("keeps the latest context usage isolated by session", () => {
    const store = useAgentStore.getState();
    store.setContextUsage(createUsage(1), "session-a");
    store.setContextUsage(createUsage(2), "session-b");
    store.setContextUsage(createUsage(3), "session-a");

    expect(useAgentStore.getState().getContextUsageForSession("session-a")?.requestIndex).toBe(3);
    expect(useAgentStore.getState().getContextUsageForSession("session-b")?.requestIndex).toBe(2);
  });

  it("clears context usage only for the target session", () => {
    const store = useAgentStore.getState();
    store.setContextUsage(createUsage(1), "session-a");
    store.setContextUsage(createUsage(2), "session-b");
    store.clearMessages("session-a");

    expect(useAgentStore.getState().getContextUsageForSession("session-a")).toBeUndefined();
    expect(useAgentStore.getState().getContextUsageForSession("session-b")?.requestIndex).toBe(2);
  });

  it("restores the latest persisted context usage event", () => {
    expect(findLatestContextUsage([
      { type: "context_usage", usage: createUsage(1) },
      { type: "text_chunk" },
      { type: "context_usage", usage: createUsage(2) },
    ])?.requestIndex).toBe(2);
    expect(findLatestContextUsage([{ type: "text_chunk" }])).toBeUndefined();
  });

  it("replaces session-scoped runtime progress and clears only the target session", () => {
    const store = useAgentStore.getState();
    store.applyRuntimeProgress({ progressId: "thinking", phase: "thinking", label: "Starting" }, "session-a");
    store.applyRuntimeProgress({ progressId: "thinking", phase: "thinking", label: "Reasoning" }, "session-a");
    store.applyRuntimeProgress({ progressId: "tool", phase: "tool", label: "Running" }, "session-b");

    expect(useAgentStore.getState().runtimeProgressBySession["session-a"]).toEqual([
      { progressId: "thinking", phase: "thinking", label: "Reasoning" },
    ]);
    store.clearRuntimeProgress("session-a");
    expect(useAgentStore.getState().runtimeProgressBySession["session-a"]).toBeUndefined();
    expect(useAgentStore.getState().runtimeProgressBySession["session-b"]).toHaveLength(1);
  });

  it("merges reasoning deltas into one stable assistant message", () => {
    const store = useAgentStore.getState();
    store.setSessionId("session-a");
    store.applyReasoningSummary({
      type: "reasoning_summary_delta",
      itemId: "reasoning-1",
      sectionIndex: 0,
      delta: "Inspect ",
    }, "session-a");
    store.applyReasoningSummary({
      type: "reasoning_summary_delta",
      itemId: "reasoning-1",
      sectionIndex: 0,
      delta: "files",
    }, "session-a");

    expect(useAgentStore.getState().messages).toHaveLength(1);
    expect(useAgentStore.getState().messages[0].presentation?.reasoning).toEqual([
      { itemId: "reasoning-1", sectionIndex: 0, text: "Inspect files" },
    ]);
  });

  it("keeps Codex live tools inside one turn-scoped execution trace", () => {
    const store = useAgentStore.getState();
    store.setSessionId("runtime:codex:test");
    store.addMessage({ id: "user-1", role: "user", content: "run", timestamp: 1 }, "runtime:codex:test");
    store.applyCodexExecutionEvent("turn-1", {
      type: "tool_call",
      turnId: "turn-1",
      toolCall: { id: "call-1", name: "shell", arguments: { command: "pwd" } },
    }, "runtime:codex:test");
    store.applyCodexExecutionEvent("turn-1", {
      type: "tool_result",
      turnId: "turn-1",
      result: { toolCallId: "call-1", content: "/repo" },
    }, "runtime:codex:test");

    expect(useAgentStore.getState().messages).toHaveLength(2);
    expect(useAgentStore.getState().messages[1]).toMatchObject({
      executionTrace: {
        turnId: "turn-1",
        liveMessages: [expect.objectContaining({
          toolCalls: [expect.objectContaining({ id: "call-1", result: "/repo" })],
        })],
      },
    });
  });

  it("replaces native subagent activity by session and parent tool call", () => {
    const store = useAgentStore.getState();
    const running = {
      taskId: "task-1",
      parentToolCallId: "agent-tool",
      description: "Inspect",
      status: "running" as const,
      messages: [],
    };
    store.applyNativeSubagentActivity(running, "session-a");
    store.applyNativeSubagentActivity({
      ...running,
      status: "completed",
      summary: "Done",
      messages: [{ role: "assistant", content: "Done" }],
    }, "session-a");
    store.applyNativeSubagentActivity({
      ...running,
      taskId: "task-2",
      parentToolCallId: "agent-other",
    }, "session-b");

    expect(useAgentStore.getState().nativeSubagentsBySession["session-a"]["agent-tool"])
      .toMatchObject({ status: "completed", summary: "Done" });
    expect(useAgentStore.getState().nativeSubagentsBySession["session-b"]["agent-other"]?.taskId)
      .toBe("task-2");
  });

  it("reduces replayed native activity to the latest replacement", () => {
    const base = {
      taskId: "task-1",
      parentToolCallId: "agent-tool",
      description: "Inspect",
      status: "running" as const,
      messages: [],
    };
    expect(reduceNativeSubagentActivities([
      { type: "native_subagent_update", activity: base },
      { type: "text_chunk" },
      { type: "native_subagent_update", activity: { ...base, status: "completed", summary: "Done" } },
    ])).toEqual([{ ...base, status: "completed", summary: "Done" }]);
  });
});
