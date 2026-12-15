import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import {
  coalesceAdjacentToolCallMessages,
  groupAdjacentToolCallEntries,
  type ChatToolCall,
} from "./tool-call-groups";

function toolCall(id: string, name: string): ChatToolCall {
  return { id, name, arguments: {} };
}

function toolMessage(id: string, call: ChatToolCall): ChatMessage {
  return {
    id,
    role: "assistant",
    content: "",
    toolCalls: [call],
    timestamp: Number(id.replace(/\D/g, "")) || 0,
  };
}

describe("tool call grouping", () => {
  it("retains latest reasoning metadata for summary headers when requested", () => {
    const messages = [toolMessage("one", toolCall("one", "shell")),
      { id: "reason", role: "assistant" as const, content: "", timestamp: 1,
        presentation: { reasoning: [{ sectionIndex: 0, text: "Latest summary" }] } },
      toolMessage("two", toolCall("two", "Read"))];
    expect(coalesceAdjacentToolCallMessages(messages, { preserveReasoning: true })).toEqual(messages);
  });
  it("coalesces adjacent tool-only assistant messages", () => {
    const messages = [
      toolMessage("message-1", toolCall("call-1", "shell")),
      toolMessage("message-2", toolCall("call-2", "bash")),
    ];

    const result = coalesceAdjacentToolCallMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("message-1");
    expect(result[0].timestamp).toBe(2);
    expect(result[0].toolCalls?.map((call) => call.id)).toEqual(["call-1", "call-2"]);
  });

  it("coalesces trace-scoped tool carriers", () => {
    const messages = [
      {
        ...toolMessage("message-1", toolCall("call-1", "shell")),
        presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 0 } },
      },
      {
        ...toolMessage("message-2", toolCall("call-2", "bash")),
        presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 0 } },
      },
    ];

    expect(coalesceAdjacentToolCallMessages(messages)[0].toolCalls?.map((call) => call.id))
      .toEqual(["call-1", "call-2"]);
  });

  it("appends pure tool messages to a preceding assistant message that already has content and tools", () => {
    const first: ChatMessage = {
      ...toolMessage("message-1", toolCall("call-1", "shell")),
      content: "先检查当前实现。",
    };
    const messages = [
      first,
      toolMessage("message-2", toolCall("call-2", "bash")),
      toolMessage("message-3", toolCall("call-3", "shell")),
    ];

    const result = coalesceAdjacentToolCallMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0].content).toBe("先检查当前实现。");
    expect(result[0].toolCalls?.map((call) => call.id)).toEqual(["call-1", "call-2", "call-3"]);
  });

  it("does not coalesce across visible conversation content", () => {
    const textMessage: ChatMessage = {
      id: "message-text",
      role: "assistant",
      content: "先检查一下。",
      timestamp: 2,
    };
    const userMessage: ChatMessage = {
      id: "message-user",
      role: "user",
      content: "继续",
      timestamp: 4,
    };
    const messages = [
      toolMessage("message-1", toolCall("call-1", "shell")),
      textMessage,
      toolMessage("message-3", toolCall("call-3", "shell")),
      userMessage,
      toolMessage("message-5", toolCall("call-5", "shell")),
    ];

    expect(coalesceAdjacentToolCallMessages(messages)).toEqual(messages);
  });

  it("groups only consecutive calls with the same human-readable action", () => {
    const entries = [
      { toolCall: toolCall("call-1", "shell") },
      { toolCall: toolCall("call-2", "Bash") },
      { toolCall: toolCall("call-3", "Read") },
      { toolCall: toolCall("call-4", "read_file") },
      { toolCall: toolCall("call-5", "shell") },
    ];

    const groups = groupAdjacentToolCallEntries(entries);

    expect(groups.map((group) => ({
      action: group.action,
      ids: group.items.map((entry) => entry.toolCall.id),
    }))).toEqual([
      { action: "运行了命令", ids: ["call-1", "call-2"] },
      { action: "读取了文件", ids: ["call-3", "call-4"] },
      { action: "运行了命令", ids: ["call-5"] },
    ]);
  });

  it("keeps unknown tools as separate rows", () => {
    const entries = [
      { toolCall: toolCall("call-1", "custom_tool") },
      { toolCall: toolCall("call-2", "custom_tool") },
    ];

    const groups = groupAdjacentToolCallEntries(entries);

    expect(groups).toHaveLength(2);
    expect(groups.every((group) => group.action === null && group.items.length === 1)).toBe(true);
  });

  it("hides reasoning-only rows but retains timing and interactive boundaries", () => {
    const hidden: ChatMessage = { id: "thought", role: "assistant", content: "", timestamp: 2,
      presentation: { reasoning: [{ sectionIndex: 0, text: "hidden thought" }] } };
    const result = coalesceAdjacentToolCallMessages([
      toolMessage("one", toolCall("one", "shell")), hidden,
      toolMessage("two", toolCall("two", "shell")),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].toolCalls).toHaveLength(2);
    const timed = { ...hidden, presentation: { ...hidden.presentation, completionDurationMs: 50 } };
    expect(coalesceAdjacentToolCallMessages([timed])).toEqual([timed]);
    const question = { ...hidden, askUser: { question: "继续吗？", options: [] } };
    expect(coalesceAdjacentToolCallMessages([question])).toEqual([question]);
  });

  it("never joins tools from different native turns or segments", () => {
    const scoped = (id: string, turnId: string, segmentIndex: number) => ({
      ...toolMessage(id, toolCall(id, "shell")),
      presentation: { executionTrace: { turnId, segmentIndex } },
    });
    const messages = [scoped("one", "t1", 0), scoped("two", "t1", 1), scoped("three", "t2", 0)];
    expect(coalesceAdjacentToolCallMessages(messages)).toEqual(messages);
  });
});
