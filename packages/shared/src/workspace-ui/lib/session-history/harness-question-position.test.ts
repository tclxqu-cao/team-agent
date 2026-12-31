import { describe, expect, it } from "vitest";
import { paginateSessionHistory } from "@agent/core";
import { decodeHarnessHistory } from "../../../../../agents/native-runtime/src/agent-runtime/deepseek-harness/deepseek-harness-codec";
import { harnessAskEvent } from "../../../../../agents/native-runtime/src/agent-runtime/deepseek-harness/deepseek-harness-interaction-codec";
import type { AgentEvent } from "@agent/core";
const askId = (event: AgentEvent) => event.type === "ask_user" ? event.questionId : "";
import { restoreSessionHistoryPage } from "./session-history";
import { groupSessionExecutionMessages } from "../session-execution/session-execution-trace";

const ref = { sessionId: "sess-dsh", kind: "question" as const, requestId: "call-question-1", itemId: "q1" };

function harnessRecordsWithAskOnlyMessage() {
  return [
    { seq: 1, event: { seq: 1, type: "turn/start", data: { turn: 1 } } },
    { seq: 2, event: { seq: 2, type: "user/message", data: { role: "user", content: "帮我改一下构建脚本" } } },
    { seq: 3, event: { seq: 3, type: "assistant/message", data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "text", text: "我先确认一个问题。" }] } } } },
    { seq: 4, event: { seq: 4, type: "tool/call", data: { turn: 1, step: 1, callId: "call-question-1", name: "ask_user_question", arguments: { questions: [{ question: "用 bun 还是 npm？" }] } } } },
    { seq: 5, event: { seq: 5, type: "assistant/message", data: { turn: 1, step: 2, message: { role: "assistant", content: [{ type: "text", text: "同时我先看一下目录结构。" }] } } } },
    { seq: 6, event: { seq: 6, type: "tool/call", data: { turn: 1, step: 2, callId: "call-bash", name: "bash", arguments: { command: "ls" } } } },
  ];
}

describe("DeepSeek Harness question card placement in timeline", () => {
  it("places a pending ask_user card right after its originating tool call message instead of the tail", () => {
    const { messages, events } = decodeHarnessHistory(harnessRecordsWithAskOnlyMessage());
    const askEvent = harnessAskEvent(ref, { id: "q1", question: "用 bun 还是 npm？", options: [{ label: "bun", description: "" }] });
    expect(askEvent).toMatchObject({ type: "ask_user", toolCallId: "call-question-1" });

    const detail = { id: "sess-dsh", agentType: "deepseek-harness" as const, ...paginateSessionHistory(messages, [...events, askEvent], { limit: 50 }, { includePendingQuestions: true }) };
    const restored = restoreSessionHistoryPage(detail);

    const cardIndex = restored.findIndex(m => m.askUser?.questionId === askId(askEvent));
    expect(cardIndex).toBeGreaterThan(0);
    // Preceded by the assistant text that owns toolCall call-question-1, NOT at the very end.
    expect(cardIndex).toBe(2);
    expect(restored[1].content).toContain("我先确认一个问题。");
    expect(restored[2].askUser?.question).toContain("用 bun 还是 npm？");
    expect(restored[2].askUser?.toolCallId).toBe("call-question-1");
    expect(restored[restored.length - 1].askUser).toBeUndefined();

    // groupSessionExecutionMessages keeps the inline question as a standalone visible timeline item.
    const grouped = groupSessionExecutionMessages(restored, false);
    expect(grouped[2]?.askUser?.questionId).toBe(askId(askEvent));
  });

  it("anchors correctly when the ask_user tool call row itself had no visible text and is dropped", () => {
    const records = harnessRecordsWithAskOnlyMessage();
    // Assistant message at seq 3 has no visible text; tool/call still attaches to it, and then later steps follow.
    records[2].event.data.message.content = [];
    const { messages, events } = decodeHarnessHistory(records);
    const askEvent = harnessAskEvent(ref, { id: "q1", question: "确认包管理器？" });
    const detail = { id: "sess-dsh", agentType: "deepseek-harness" as const, ...paginateSessionHistory(messages, [...events, askEvent], { limit: 50 }, { includePendingQuestions: true }) };
    const restored = restoreSessionHistoryPage(detail);

    const cardIndex = restored.findIndex(m => m.askUser?.questionId === askId(askEvent));
    expect(cardIndex).toBe(1);
    expect(restored[0].role).toBe("user");
    expect(restored[1].askUser?.question).toBe("确认包管理器？");
    expect(restored[2].content).toContain("同时我先看一下目录结构。");
  });

  it("falls back to the tail when the originating tool call is outside the current page", () => {
    const { messages, events } = decodeHarnessHistory(harnessRecordsWithAskOnlyMessage());
    const offPage = harnessAskEvent({ ...ref, requestId: "call-on-another-page" }, { id: "q1", question: "其它页的问题？" });
    const detail = { id: "sess-dsh", agentType: "deepseek-harness" as const, ...paginateSessionHistory(messages, [...events, offPage], { limit: 50 }, { includePendingQuestions: true }) };
    const restored = restoreSessionHistoryPage(detail);
    expect(restored[restored.length - 1].askUser?.questionId).toBe(askId(offPage));
  });

  it("does not attach a toolCallId to non-question approval events", () => {
    const approval = harnessAskEvent({ sessionId: "sess-dsh", kind: "approval", requestId: "evt-1", itemId: "approval" }, { id: "approval", question: "允许？" });
    expect("toolCallId" in approval).toBe(false);
  });
});
