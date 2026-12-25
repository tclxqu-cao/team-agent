import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import { anchorInlineQuestionMessages, questionEventToolCallId } from "./question-anchor";

const msg = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, role: "assistant", content: id, timestamp: 1, ...extra,
});

const question = (id: string, toolCallId?: string, answered = false): ChatMessage =>
  msg(`question:${id}`, { askUser: { questionId: id, question: id, toolCallId, answered } });

describe("anchorInlineQuestionMessages", () => {
  it("moves a trailing pending question card right after its owning tool call message", () => {
    const owner = msg("a1", { toolCalls: [{ id: "call-1", name: "ask_user", arguments: {} }] });
    const q = question("q1", "call-1");
    const later = msg("a2", { toolCalls: [{ id: "call-2", name: "bash", arguments: {} }] });
    const userLater = msg("u2", { role: "user", content: "later" });
    const input = [owner, later, userLater, q];
    const out = anchorInlineQuestionMessages(input);
    expect(out).toEqual([owner, q, later, userLater]);
  });

  it("anchors multiple questions from one call in order even when appended at the end", () => {
    const owner = msg("a1", { toolCalls: [{ id: "call-1", name: "ask_user", arguments: {} }] });
    const q1 = question("q1", "call-1");
    const q2 = question("q2", "call-1");
    const tail = msg("tail", { content: "interim text" });
    expect(anchorInlineQuestionMessages([owner, tail, q2, q1].map(x => x))).toHaveLength(4);
    expect(anchorInlineQuestionMessages([owner, tail, q1, q2])).toEqual([owner, q1, q2, tail]);
  });

  it("returns original reference when already anchored or anchor is not on this page", () => {
    const owner = msg("a1", { toolCalls: [{ id: "call-1", name: "ask_user", arguments: {} }] });
    const q = question("q1", "call-1");
    const tail = msg("tail");
    const input = [owner, q, tail];
    expect(anchorInlineQuestionMessages(input)).toBe(input);
    const unknownOwner = question("q2", "other-page-call");
    const input2 = [owner, tail, unknownOwner];
    expect(anchorInlineQuestionMessages(input2)).toBe(input2);
  });

  it("derives callId from harness questionId encoding when toolCallId is not present", () => {
    expect(questionEventToolCallId({ type: "ask_user", questionId: "harness:WyJzZXNzLWRzaCIsInF1ZXN0aW9uIiwiY2FsbC1xdWVzdGlvbi0xIiwicTEiXQ" })).toBe("call-question-1");
    expect(questionEventToolCallId({ type: "ask_user", questionId: "zcode-pending-question:abc" })).toBeUndefined();
  });
});
