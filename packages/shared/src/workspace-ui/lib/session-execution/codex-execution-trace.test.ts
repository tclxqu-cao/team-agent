import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import {
  applyCodexLiveExecutionEvent,
  applyCodexExecutionToolResult,
  codexExecutionItemCount,
  codexExecutionSegmentMessages,
  groupCodexExecutionTrace,
  isCodexExecutionCarrier,
  mergeCodexExecutionMessages,
  reconcileCodexExecutionSegments,
  reconcileCodexUnphasedMessages,
} from "./codex-execution-trace";

function message(value: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role">): ChatMessage {
  return { content: "", timestamp: 1, ...value };
}

describe("Codex execution trace projection", () => {
  it.each([false, true])("keeps restored inline work before resumed live progress (checkpoint in history: %s)", (restoredCheckpoint) => {
    const input = message({ id: "input", role: "user", presentation: { executionTrace: { turnId: "t", segmentIndex: 0 } } });
    const early = message({ id: "codex-trace:t:agent:first", role: "assistant", content: "First",
      presentation: { agentMessagePhase: "commentary", nativeMessageId: "codex-trace:t:agent:first" } });
    const tool = message({ id: "tool", role: "assistant", toolCalls: [{ id: "call", name: "shell", arguments: {} }] });
    const checkpoint = message({ id: "marker", role: "assistant", isCompactionSummary: true });
    const history = [input, early, tool, ...(restoredCheckpoint ? [checkpoint] : [])];
    const resumed = restoredCheckpoint ? history : applyCodexLiveExecutionEvent(history, "t", {
      type: "compaction_completed", itemId: "checkpoint", label: "Compacted",
    });
    const result = applyCodexLiveExecutionEvent(resumed, "t", {
      type: "text_chunk", itemId: "second", messagePhase: "commentary", text: "Later",
    });
    const visible = result.flatMap(row => row.executionTrace?.liveMessages ?? [row]);
    expect(visible.map(row => row.isCompactionSummary ? "checkpoint" : row.content || row.id))
      .toEqual(["input", "First", "tool", "checkpoint", "Later"]);
  });

  it.each([false, true])("resumes a restored follow-up by native segment without a steering flag (previous trace: %s)", (withPrevious) => {
    const input = (segmentIndex: number) => message({ id: "user-" + segmentIndex, role: "user",
      presentation: { executionTrace: { turnId: "t", segmentIndex } } });
    const previous = applyCodexLiveExecutionEvent([input(0)], "t", {
      type: "tool_call", toolCall: { id: "old", name: "shell", arguments: {} },
    });
    const saved = message({ id: "saved", role: "assistant", content: "Follow-up", presentation: { agentMessagePhase: "commentary" } });
    const history = [...(withPrevious ? previous : []), input(1), saved];
    const resumed = applyCodexLiveExecutionEvent(history, "t", {
      type: "text_chunk", itemId: "new", messagePhase: "commentary", text: "Later",
    });
    expect(resumed.slice(0, -1)).toEqual(history);
    expect(resumed.at(-1)?.executionTrace).toMatchObject({ segmentIndex: 1, liveMessages: [{ content: "Later" }] });
    if (withPrevious) {
      const late = applyCodexLiveExecutionEvent(resumed, "t", {
        type: "tool_result", result: { toolCallId: "old", content: "Done" },
      });
      expect(late[1].executionTrace?.liveMessages?.[0].toolCalls?.[0].result).toBe("Done");
      expect(late.at(-1)).toBe(resumed.at(-1));
    }
  });

  it("keeps resumed tools before a saved final answer and queued input", () => {
    const input = message({ id: "input", role: "user", presentation: { executionTrace: { turnId: "t" } } });
    const final = message({ id: "final", role: "assistant", content: "Done",
      presentation: { agentMessagePhase: "final_answer", reasoning: [{ sectionIndex: 0, text: "Checked" }] } });
    const queued = message({ id: "next", role: "user", isQueued: true });
    const result = applyCodexLiveExecutionEvent([input, final, queued], "t", {
      type: "tool_call", toolCall: { id: "call", name: "shell", arguments: {} },
    });
    expect(result.map(row => row.id)).toEqual(["input", "codex-execution-trace:t", "final", "next"]);
  });

  it("retires only the unfinished final item when the same turn resumes after steering", () => {
    const input = message({ id: "input", role: "user", isSteered: true });
    const persisted = message({ id: "codex-trace:t:agent:saved", role: "assistant", content: "saved",
      presentation: { nativeMessageId: "codex-trace:t:agent:saved", agentMessagePhase: "final_answer" } });
    const other = message({ id: "codex-trace:other:agent:a", role: "assistant", content: "other",
      presentation: { agentMessagePhase: "final_answer" } });
    const draft = message({ id: "codex-trace:t:agent:a", role: "assistant", content: "unfinished",
      presentation: { agentMessagePhase: "final_answer" } });
    const current = [other, persisted, input, draft];
    const progress = { type: "text_chunk", itemId: "b", messagePhase: "commentary", text: "working" } as const;
    const history = applyCodexLiveExecutionEvent(current, "t", progress, 2, { segmentIndex: 0, userId: input.id });
    expect(history).toContain(draft);
    const next = applyCodexLiveExecutionEvent(current, "t", progress);
    expect(next.map(row => row.id)).toEqual([other.id, persisted.id, input.id, "codex-execution-trace:t"]);
    expect(next.at(-1)?.executionTrace?.liveMessages?.[0].content).toBe("working");
    const tool = applyCodexLiveExecutionEvent(current, "t", {
      type: "tool_call", toolCall: { id: "exec", name: "exec", arguments: {} },
    });
    expect(tool).not.toContain(draft);
    expect(tool).toContain(persisted);
  });

  it("streams the replacement final by item id and leaves a restored final intact on replay", () => {
    let rows = [message({ id: "user", role: "user" })];
    for (const [itemId, text] of [["first", "discard"], ["second", "new"], ["second", " answer"]]) {
      rows = applyCodexLiveExecutionEvent(rows, "t", { type: "text_chunk", itemId, text, messagePhase: "final_answer" });
    }
    expect(rows.map(row => row.content)).toEqual(["", "new answer"]);
    const saved = { ...rows[1], presentation: { ...rows[1].presentation, nativeMessageId: rows[1].id } };
    expect(applyCodexLiveExecutionEvent([rows[0], saved], "t", {
      type: "text_chunk", itemId: "second", text: "new", messagePhase: "final_answer",
    })).toEqual([rows[0], saved]);
  });

  it("redistributes a resumed stream across native input segments and routes later replay by item identity", () => {
    const user = (id: string, segmentIndex: number) => message({
      id, role: "user", presentation: { executionTrace: { turnId: "turn-1", segmentIndex } },
    });
    const commentary = (id: string, content: string, segmentIndex: number) => message({
      id: `codex-trace:turn-1:agent:${id}`, role: "assistant", content,
      presentation: { agentMessagePhase: "commentary", executionTrace: { turnId: "turn-1", segmentIndex } },
    });
    const history = [commentary("original-reply", "Original progress", 0), message({
      id: "history-tool", role: "assistant",
      presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 0 } },
      toolCalls: [{ id: "old-tool", name: "exec", arguments: {} }],
    }), commentary("follow-up-reply", "Follow-up progress", 1)];
    let current = groupCodexExecutionTrace([user("original", 0), user("follow-up", 1)], "rev");
    for (const [itemId, text] of [["original-reply", "Original progress"], ["follow-up-reply", "Follow-up progress"]]) {
      current = applyCodexLiveExecutionEvent(current, "turn-1", {
        type: "text_chunk", text, itemId, messagePhase: "commentary",
      });
    }

    const reconciled = reconcileCodexExecutionSegments(current, history);
    expect(reconciled[1].executionTrace?.liveMessages?.map(entry => entry.content)).toEqual(["Original progress"]);
    expect(reconciled[3].executionTrace?.liveMessages?.map(entry => entry.content)).toEqual(["Follow-up progress"]);
    expect(reconcileCodexExecutionSegments(reconciled, history)).toEqual(reconciled);

    const continued = applyCodexLiveExecutionEvent(reconciled, "turn-1", {
      type: "tool_call", toolCall: { id: "old-tool", name: "exec", arguments: {} },
    });
    const completed = applyCodexLiveExecutionEvent(continued, "turn-1", {
      type: "tool_result", result: { toolCallId: "old-tool", content: "done" },
    });
    expect(completed[1].executionTrace?.liveMessages?.flatMap(entry => entry.toolCalls ?? []))
      .toEqual([expect.objectContaining({ id: "old-tool", result: "done" })]);
    expect(completed[3].executionTrace?.liveMessages?.flatMap(entry => entry.toolCalls ?? [])).toEqual([]);
    expect(mergeCodexExecutionMessages(history.slice(0, 2), completed[1].executionTrace?.liveMessages ?? [])
      .filter(entry => entry.content === "Original progress")).toHaveLength(1);
  });

  it("keeps unphased text before the following tool without waiting for history", () => {
    const id = "codex-trace:turn-1:agent:msg-first";
    const current = [message({ id: "user", role: "user", timestamp: 1 }),
      message({ id, role: "assistant", content: "Checking files", timestamp: 2 })];
    const next = applyCodexLiveExecutionEvent(current, "turn-1", {
      type: "tool_call", turnId: "turn-1", toolCall: { id: "tool-1", name: "exec", arguments: {} },
    }, 3);
    expect(next.map(entry => entry.id)).toEqual(["user", "codex-execution-trace:turn-1"]);
    const live = next[1].executionTrace!.liveMessages!;
    expect(live.map(entry => entry.id)).toEqual([id, "codex-live-tool:tool-1"]);
    expect(mergeCodexExecutionMessages(live, live)).toHaveLength(2);
  });

  it("places late-classified commentary before tools that arrived later", () => {
    const id = "codex-trace:turn-1:agent:msg-first";
    const withTool = applyCodexLiveExecutionEvent([message({ id: "user", role: "user" })], "turn-1", {
      type: "tool_call", turnId: "turn-1", toolCall: { id: "tool-1", name: "exec", arguments: {} },
    }, 3);
    const commentary = message({ id, role: "assistant", content: "Checking files", timestamp: 2 });
    const result = reconcileCodexUnphasedMessages([...withTool, commentary], [{
      ...commentary, presentation: { agentMessagePhase: "commentary", executionTrace: { turnId: "turn-1" } },
    }]);
    expect(result[1].executionTrace!.liveMessages!.map(entry => entry.id)).toEqual([id, "codex-live-tool:tool-1"]);
  });

  it("promotes an unphased streamed item into its authoritative commentary trace without duplicating it", () => {
    const id = "codex-trace:turn-1:agent:msg-real";
    const current = [message({ id: "user", role: "user" }), message({ id, role: "assistant", content: "Checking files" })];
    const history = [message({ id, role: "assistant", content: "Checking files", presentation: {
      agentMessagePhase: "commentary", executionTrace: { turnId: "turn-1", segmentIndex: 0 },
    } })];
    const reconciled = reconcileCodexUnphasedMessages(current, history);
    expect(reconciled.some(entry => entry.id === id)).toBe(false);
    const live = reconciled.flatMap(entry => entry.executionTrace?.liveMessages ?? []);
    expect(live.map(entry => entry.id)).toEqual([id]);
    expect(mergeCodexExecutionMessages(history, live).filter(entry => entry.content === "Checking files")).toHaveLength(1);
    expect(reconcileCodexUnphasedMessages(reconciled, history)).toEqual(reconciled);
  });

  it.each([true, false])("keeps late-classified commentary before a same-turn follow-up (existing trace: %s)", (existingTrace) => {
    const commentary = message({
      id: "codex-trace:turn-1:agent:before-follow-up",
      role: "assistant",
      content: "Checking the original request",
      timestamp: 2,
    });
    const current = [
      message({ id: "original", role: "user", presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 0 } } }),
      ...(existingTrace ? [message({ id: "trace-0", role: "assistant", executionTrace: { turnId: "turn-1", revision: "rev", segmentIndex: 0 } })] : []),
      commentary,
      message({ id: "follow-up", role: "user", isSteered: true, presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 1 } } }),
      message({ id: "trace-1", role: "assistant", executionTrace: { turnId: "turn-1", revision: "rev", segmentIndex: 1 } }),
    ];
    const history = [{ ...commentary, presentation: {
      agentMessagePhase: "commentary" as const,
      executionTrace: { turnId: "turn-1", segmentIndex: 0 },
    } }];

    const reconciled = reconcileCodexUnphasedMessages(current, history);

    expect(reconciled.map(entry => entry.id)).toEqual([
      "original", existingTrace ? "trace-0" : "codex-execution-trace:turn-1", "follow-up", "trace-1",
    ]);
    expect(reconciled[1].executionTrace?.liveMessages?.map(entry => entry.id)).toEqual([commentary.id]);
    expect(reconciled[3].executionTrace?.liveMessages ?? []).toEqual([]);
    expect(reconcileCodexUnphasedMessages(reconciled, history)).toEqual(reconciled);
  });

  it("does not append a promoted snapshot to the same item already in the live trace", () => {
    const id = "codex-trace:turn-1:agent:msg-real";
    const history = [message({ id, role: "assistant", content: "Checking files", presentation: {
      agentMessagePhase: "commentary", executionTrace: { turnId: "turn-1", segmentIndex: 0 },
    } })];
    for (const content of ["Checking", "Checking files now"]) {
      const current = applyCodexLiveExecutionEvent([message({ id: "user", role: "user" })], "turn-1", {
        type: "text_chunk", text: "Checking files", itemId: "msg-real", messagePhase: "commentary",
      });
      const reconciled = reconcileCodexUnphasedMessages([
        ...current, message({ id, role: "assistant", content }),
      ], history);
      const live = reconciled.flatMap(entry => entry.executionTrace?.liveMessages ?? []);
      expect(live).toHaveLength(1);
      expect(live[0].content).toBe(content.length > 14 ? content : "Checking files");
    }
  });

  it("inserts one stable disclosure after a trace-bearing user message", () => {
    const projected = groupCodexExecutionTrace([
      message({
        id: "user-1",
        role: "user",
        content: "run",
        presentation: { executionTrace: { turnId: "turn-1" } },
      }),
      message({ id: "answer-1", role: "assistant", content: "done" }),
    ], "rev-1");

    expect(projected.map((entry) => [entry.id, entry.content])).toEqual([
      ["user-1", "run"],
      ["codex-execution-trace:turn-1", ""],
      ["answer-1", "done"],
    ]);
    expect(projected[1].executionTrace).toEqual({
      turnId: "turn-1",
      revision: "rev-1",
      segmentIndex: 0,
    });
    expect(groupCodexExecutionTrace(projected, "rev-1")).toEqual(projected);
  });

  it("leaves non-Codex messages unchanged", () => {
    const messages = [message({ id: "user-1", role: "user", content: "plain" })];
    expect(groupCodexExecutionTrace(messages, "rev-1")).toEqual(messages);
  });

  it("counts reasoning sections and tools and applies one lazy result", () => {
    const messages = [message({
      id: "trace-1",
      role: "assistant",
      presentation: {
        reasoning: [
          { itemId: "reasoning-1", sectionIndex: 0, text: "inspect" },
          { itemId: "reasoning-1", sectionIndex: 1, text: "decide" },
        ],
      },
      toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" } }],
    })];

    expect(isCodexExecutionCarrier(messages[0])).toBe(true);
    expect(codexExecutionItemCount(messages)).toBe(3);
    expect(applyCodexExecutionToolResult(messages, "call-1", "/repo")[0].toolCalls?.[0])
      .toMatchObject({ result: "/repo" });
  });

  it("treats commentary text as one execution item", () => {
    const commentary = message({
      id: "commentary-1",
      role: "assistant",
      content: "正在检查文件",
      presentation: { agentMessagePhase: "commentary" },
    });

    expect(isCodexExecutionCarrier(commentary)).toBe(true);
    expect(codexExecutionItemCount([commentary])).toBe(1);
  });

  it("merges streamed commentary chunks by stable native item ID", () => {
    const initial = [message({ id: "user-1", role: "user", content: "run" })];
    const first = applyCodexLiveExecutionEvent(initial, "turn-1", {
      type: "text_chunk",
      text: "正在检查",
      turnId: "turn-1",
      itemId: "commentary-1",
      messagePhase: "commentary",
    }, 2);
    const second = applyCodexLiveExecutionEvent(first, "turn-1", {
      type: "text_chunk",
      text: "文件",
      turnId: "turn-1",
      itemId: "commentary-1",
      messagePhase: "commentary",
    }, 3);

    expect(second[1].executionTrace?.liveMessages).toEqual([expect.objectContaining({
      id: "codex-trace:turn-1:agent:commentary-1",
      content: "正在检查文件",
      presentation: { agentMessagePhase: "commentary" },
    })]);
  });

  it("projects a live call and result into the owning turn without a top-level tool row", () => {
    const initial = [
      message({ id: "user-1", role: "user", content: "run" }),
      message({ id: "answer-1", role: "assistant", content: "starting" }),
    ];
    const withCall = applyCodexLiveExecutionEvent(initial, "turn-1", {
      type: "tool_call",
      turnId: "turn-1",
      toolCall: { id: "call-1", name: "shell", arguments: { command: "pwd" } },
    }, 2);
    const withResult = applyCodexLiveExecutionEvent(withCall, "turn-1", {
      type: "tool_result",
      turnId: "turn-1",
      result: { toolCallId: "call-1", content: "/repo" },
    }, 3);

    expect(withResult.map((entry) => entry.id)).toEqual([
      "user-1",
      "codex-execution-trace:turn-1",
      "answer-1",
    ]);
    expect(withResult[1].executionTrace).toMatchObject({
      turnId: "turn-1",
      revision: "live:turn-1",
      liveMessages: [expect.objectContaining({
        toolCalls: [expect.objectContaining({ id: "call-1", result: "/repo" })],
      })],
    });
  });

  it.each([
    { via: "queue steering", input: { isSteered: true } },
    { via: "a direct send into the active desktop turn", input: { awaitingHistory: true } },
  ])("splits live execution after $via and keeps late results with their calls", ({ input }) => {
    const initial = [message({ id: "user-1", role: "user", content: "run" })];
    const withFirstCall = applyCodexLiveExecutionEvent(initial, "turn-1", {
      type: "tool_call",
      turnId: "turn-1",
      toolCall: { id: "call-1", name: "shell", arguments: { command: "pwd" } },
    }, 2);
    const withSteer = [
      ...withFirstCall,
      message({ id: "user-2", role: "user", content: "also inspect tests", ...input }),
    ];
    const withSecondCall = applyCodexLiveExecutionEvent(withSteer, "turn-1", {
      type: "tool_call",
      turnId: "turn-1",
      toolCall: { id: "call-2", name: "shell", arguments: { command: "bun test" } },
    }, 3);
    const withLateFirstResult = applyCodexLiveExecutionEvent(withSecondCall, "turn-1", {
      type: "tool_result",
      turnId: "turn-1",
      result: { toolCallId: "call-1", content: "/repo" },
    }, 4);

    expect(withLateFirstResult.map((entry) => entry.id)).toEqual([
      "user-1",
      "codex-execution-trace:turn-1",
      "user-2",
      "codex-execution-trace:turn-1:1",
    ]);
    expect(withLateFirstResult.filter((entry) => entry.executionTrace).map((entry) => (
      entry.executionTrace?.segmentIndex
    ))).toEqual([0, 1]);
    expect(withLateFirstResult[1].executionTrace?.liveMessages?.[0].toolCalls?.[0])
      .toMatchObject({ id: "call-1", result: "/repo" });
    const secondCall = withLateFirstResult[3].executionTrace?.liveMessages?.[0].toolCalls?.[0];
    expect(secondCall).toMatchObject({ id: "call-2" });
    expect(secondCall).not.toHaveProperty("result");
  });

  it("keeps late events on a completed turn while a new input is awaiting confirmation", () => {
    const current = [
      ...groupCodexExecutionTrace([message({
        id: "first", role: "user", presentation: { executionTrace: { turnId: "old" } },
      })], "rev"),
      message({ id: "answer", role: "assistant", presentation: { forkPoint: { turnId: "old" } } }),
      message({ id: "new", role: "user", awaitingHistory: true }),
    ];
    const late = applyCodexLiveExecutionEvent(current, "old", {
      type: "text_chunk", text: "late", itemId: "old-msg", messagePhase: "commentary",
    });
    expect(late.map(row => row.id)).toEqual(current.map(row => row.id));
    expect(late[1].executionTrace?.liveMessages?.[0].content).toBe("late");
    const next = applyCodexLiveExecutionEvent(late, "new", {
      type: "text_chunk", text: "new", itemId: "new-msg", messagePhase: "commentary",
    });
    expect(next.at(-1)?.executionTrace).toMatchObject({ turnId: "new", segmentIndex: 0 });
  });

  it("projects one stable execution trace for each same-turn user segment", () => {
    const projected = groupCodexExecutionTrace([
      message({
        id: "user-1",
        role: "user",
        content: "run",
        presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 0 } },
      }),
      message({
        id: "user-2",
        role: "user",
        content: "also inspect tests",
        presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 1 } },
      }),
      message({ id: "answer-1", role: "assistant", content: "done" }),
    ], "rev-1");

    expect(projected.map((entry) => entry.id)).toEqual([
      "user-1",
      "codex-execution-trace:turn-1",
      "user-2",
      "codex-execution-trace:turn-1:1",
      "answer-1",
    ]);
    expect(projected.filter((entry) => entry.executionTrace).map((entry) => entry.executionTrace))
      .toEqual([
        { turnId: "turn-1", revision: "rev-1", segmentIndex: 0 },
        { turnId: "turn-1", revision: "rev-1", segmentIndex: 1 },
      ]);
  });

  it("selects persisted execution carriers by segment while preserving legacy traces", () => {
    const segmented = [
      message({
        id: "tool-1",
        role: "assistant",
        presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 0 } },
        toolCalls: [{ id: "call-1", name: "shell", arguments: {} }],
      }),
      message({
        id: "tool-2",
        role: "assistant",
        presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 1 } },
        toolCalls: [{ id: "call-2", name: "shell", arguments: {} }],
      }),
    ];
    const legacy = [message({
      id: "legacy-tool",
      role: "assistant",
      toolCalls: [{ id: "legacy-call", name: "shell", arguments: {} }],
    })];

    expect(codexExecutionSegmentMessages(segmented, 0).map((entry) => entry.id)).toEqual(["tool-1"]);
    expect(codexExecutionSegmentMessages(segmented, 1).map((entry) => entry.id)).toEqual(["tool-2"]);
    expect(codexExecutionSegmentMessages(legacy, 0)).toEqual(legacy);
    expect(codexExecutionSegmentMessages(legacy, 1)).toEqual([]);
  });

  it("merges repeated live items with a trace snapshot by stable item IDs", () => {
    const history = [message({
      id: "history-reasoning",
      role: "assistant",
      presentation: { reasoning: [{ itemId: "reasoning-1", sectionIndex: 0, text: "Inspect" }] },
    }), message({
      id: "history-tool",
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" } }],
    })];
    const live = [message({
      id: "live-reasoning",
      role: "assistant",
      presentation: { reasoning: [{ itemId: "reasoning-1", sectionIndex: 0, text: "Inspect files" }] },
    }), message({
      id: "live-tool",
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" }, result: "/repo" }],
    })];

    const merged = mergeCodexExecutionMessages(history, live);
    expect(codexExecutionItemCount(merged)).toBe(2);
    expect(merged[0].presentation?.reasoning?.[0].text).toBe("Inspect files");
    expect(merged[1].toolCalls?.[0].result).toBe("/repo");
  });

  it("keeps live commentary before a later tool when the first snapshot only contains the tool", () => {
    const history = [message({
      id: "history-tool",
      role: "assistant",
      toolCalls: [{
        id: "call-1",
        name: "shell",
        arguments: { command: "pwd" },
        resultRef: { turnId: "turn-1", itemId: "call-1", revision: "rev-1", byteSize: 4 },
      }],
    })];
    const live = [message({
      id: "codex-trace:turn-1:agent:commentary-1",
      role: "assistant",
      content: "先检查目录",
      presentation: { agentMessagePhase: "commentary" },
    }), message({
      id: "live-tool",
      role: "assistant",
      toolCalls: [{
        id: "call-1",
        name: "shell",
        arguments: { command: "pwd" },
        result: "/repo",
      }],
    })];

    const merged = mergeCodexExecutionMessages(history, live);

    expect(merged.map((entry) => entry.id)).toEqual([
      "codex-trace:turn-1:agent:commentary-1",
      "history-tool",
    ]);
    expect(merged.flatMap((entry) => entry.toolCalls ?? [])).toEqual([
      expect.objectContaining({ id: "call-1", result: "/repo" }),
    ]);
  });

  it("satisfies persisted and live ordering constraints around shared native items", () => {
    const history = [message({
      id: "history-reasoning",
      role: "assistant",
      presentation: { reasoning: [{ itemId: "reasoning-1", sectionIndex: 0, text: "Inspect" }] },
    }), message({
      id: "history-tool",
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" } }],
    })];
    const live = [message({
      id: "live-commentary",
      role: "assistant",
      content: "开始执行",
      presentation: { agentMessagePhase: "commentary" },
    }), message({
      id: "live-tool",
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" } }],
    })];

    const merged = mergeCodexExecutionMessages(history, live);

    expect(merged.map((entry) => entry.id)).toEqual([
      "history-reasoning",
      "live-commentary",
      "history-tool",
    ]);
  });

  it("collapses a duplicate tool inside one snapshot while preserving the first position", () => {
    const history = [message({
      id: "history-tool-call",
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" } }],
    }), message({
      id: "history-commentary",
      role: "assistant",
      content: "等待结果",
      presentation: { agentMessagePhase: "commentary" },
    }), message({
      id: "history-tool-result",
      role: "assistant",
      toolCalls: [{
        id: "call-1",
        name: "shell",
        arguments: { command: "pwd" },
        result: "/repo",
      }],
    })];

    const merged = mergeCodexExecutionMessages(history, []);

    expect(merged.map((entry) => entry.id)).toEqual([
      "history-tool-call",
      "history-commentary",
    ]);
    expect(merged[0].toolCalls).toEqual([
      expect.objectContaining({ id: "call-1", result: "/repo" }),
    ]);
  });

  it("collapses duplicate execution identities inside one carrier", () => {
    const history = [message({
      id: "combined-carrier",
      role: "assistant",
      presentation: { reasoning: [
        { itemId: "reasoning-1", sectionIndex: 0, text: "Inspect" },
        { itemId: "reasoning-1", sectionIndex: 0, text: "Inspect files" },
      ] },
      toolCalls: [
        { id: "call-1", name: "shell", arguments: { command: "pwd" } },
        { id: "call-1", name: "shell", arguments: { command: "pwd" }, result: "/repo" },
      ],
    })];

    const merged = mergeCodexExecutionMessages(history, []);

    expect(merged).toHaveLength(1);
    expect(merged[0].presentation?.reasoning).toEqual([
      expect.objectContaining({ itemId: "reasoning-1", sectionIndex: 0, text: "Inspect files" }),
    ]);
    expect(merged[0].toolCalls).toEqual([
      expect.objectContaining({ id: "call-1", result: "/repo" }),
    ]);
  });

  it("preserves identical commands when their native tool IDs differ", () => {
    const history = [message({
      id: "tool-1",
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" } }],
    }), message({
      id: "tool-2",
      role: "assistant",
      toolCalls: [{ id: "call-2", name: "shell", arguments: { command: "pwd" } }],
    })];

    expect(mergeCodexExecutionMessages(history, []).flatMap((entry) => entry.toolCalls ?? []))
      .toHaveLength(2);
  });

  it("coalesces live commentary with a loaded snapshot by stable message ID", () => {
    const id = "codex-trace:turn-1:agent:commentary-1";
    const history = [message({
      id,
      role: "assistant",
      content: "正在检查",
      presentation: { agentMessagePhase: "commentary" },
    })];
    const live = [message({
      id,
      role: "assistant",
      content: "正在检查文件",
      presentation: { agentMessagePhase: "commentary" },
    })];

    expect(mergeCodexExecutionMessages(history, live)).toEqual([
      expect.objectContaining({ id, content: "正在检查文件" }),
    ]);
  });

  it("coalesces fallback live commentary with its loaded native item", () => {
    const history = [message({
      id: "codex-trace:turn-1:agent:commentary-1",
      role: "assistant",
      content: "正在检查实际 PID 和健康状态",
      presentation: { agentMessagePhase: "commentary" },
    })];
    const live = [message({
      id: "codex-live-commentary:turn-1",
      role: "assistant",
      content: "正在检查实际 PID 和健康状态；如果仍是旧进程，会立即重启",
      presentation: { agentMessagePhase: "commentary" },
    })];

    expect(mergeCodexExecutionMessages(history, live)).toEqual([
      expect.objectContaining({
        id: "codex-trace:turn-1:agent:commentary-1",
        content: "正在检查实际 PID 和健康状态；如果仍是旧进程，会立即重启",
      }),
    ]);
  });

  it("merges persisted execution with a replay of the same native events", () => {
    const progress = message({ id: "codex-trace:turn-1:agent:progress", role: "assistant",
      content: "正在检查工作区", presentation: { agentMessagePhase: "commentary" } });
    const history = [progress, message({ id: "persisted-tool", role: "assistant", toolCalls: [{
      id: "native-command", name: "shell", arguments: { command: "pwd" },
      resultRef: { turnId: "turn-1", itemId: "native-command", revision: "rev-1", byteSize: 4 },
    }] })];
    const replay = [{ ...progress, content: "正在检查" }, message({ id: "streamed-tool", role: "assistant",
      toolCalls: [{ id: "native-command", name: "shell", arguments: { command: "pwd" }, result: "/repo" }] }),
      { ...progress, id: "codex-trace:turn-1:agent:another-progress" }];
    const result = mergeCodexExecutionMessages(history, replay);
    expect(result.filter(row => row.id === progress.id)).toHaveLength(1);
    expect(result.filter(row => row.content === progress.content)).toHaveLength(2);
    expect(result.flatMap(row => row.toolCalls ?? [])).toEqual([expect.objectContaining({ id: "native-command", result: "/repo" })]);
  });

  it("keeps independent commentary with native item IDs even when text overlaps", () => {
    const history = [message({
      id: "codex-trace:turn-1:agent:commentary-1",
      role: "assistant",
      content: "正在检查",
      presentation: { agentMessagePhase: "commentary" },
    })];
    const live = [message({
      id: "codex-trace:turn-1:agent:commentary-2",
      role: "assistant",
      content: "正在检查下一项",
      presentation: { agentMessagePhase: "commentary" },
    })];

    expect(mergeCodexExecutionMessages(history, live)).toHaveLength(2);
  });

  it("keeps live messages when a core revision replaces the trace locator", () => {
    const liveMessages = [message({
      id: "live-tool",
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "shell", arguments: {} }],
    })];
    const projected = groupCodexExecutionTrace([
      message({
        id: "user-1",
        role: "user",
        presentation: { executionTrace: { turnId: "turn-1" } },
      }),
      message({
        id: "codex-execution-trace:turn-1",
        role: "assistant",
        executionTrace: { turnId: "turn-1", revision: "live:turn-1", liveMessages },
      }),
    ], "rev-2");

    expect(projected[1].executionTrace).toEqual({
      turnId: "turn-1",
      revision: "rev-2",
      segmentIndex: 0,
      liveMessages,
    });
  });
});
