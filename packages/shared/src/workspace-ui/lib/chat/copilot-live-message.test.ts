import { describe, expect, it } from "vitest";
import { paginateSessionHistory } from "@agent/core";
import type { ChatMessage } from "../../stores/agentStore";
import { applyNativeLiveMessage } from "./native-live-message";
import { mergeRefreshedSessionHistory, restoreSessionHistoryPage } from "../session-history/session-history";

describe("Copilot live and native history identity", () => {
  it("uses the same message identity for any runtime and applies late chunks at their saved position", () => {
    const history = restoreSessionHistoryPage({ agentType: "opencode", messages: [
      { role: "user", content: "start", historyId: "page-u1", presentation: { nativeMessageId: "u1" } },
      { role: "assistant", content: "same", historyId: "page-a1", presentation: { nativeMessageId: "a1", nativeParentMessageId: "u1" } },
      { role: "user", content: "hint", historyId: "page-u2", presentation: { nativeMessageId: "u2" } },
      { role: "assistant", content: "same", historyId: "page-a2", presentation: { nativeMessageId: "a2", nativeParentMessageId: "u2" } },
    ] });
    const append = { type: "text_chunk", text: " plus", nativeMessageId: "a1", nativeParentMessageId: "u1", nativeTextOffset: 4 } as const;
    let rows = applyNativeLiveMessage(history, append)!;
    rows = applyNativeLiveMessage(rows, append)!;
    rows = applyNativeLiveMessage(rows, { type: "text_chunk", text: "same", nativeMessageId: "a3", nativeParentMessageId: "u1", nativeTextOffset: 0 })!;
    expect(rows.map(row => [row.presentation?.nativeMessageId, row.content])).toEqual([
      ["u1", "start"], ["a1", "same plus"], ["a3", "same"], ["u2", "hint"], ["a2", "same"],
    ]);
    const refreshed = mergeRefreshedSessionHistory(rows, history);
    expect(refreshed.map(row => [row.presentation?.nativeMessageId, row.content])).toEqual([
      ["u1", "start"], ["a1", "same plus"], ["a3", "same"], ["u2", "hint"], ["a2", "same"],
    ]);
  });

  it("keeps reasoning, markdown and tools in their own native parts across refreshes", () => {
    let messages: ChatMessage[] = [{ id: "turn:user", role: "user", content: "Earth", timestamp: 1 }];
    messages = applyNativeLiveMessage(messages, { type: "reasoning_summary_delta", turnId: "turn", itemId: "thought", sectionIndex: 0, delta: "Check" }, 2)!;
    messages = applyNativeLiveMessage(messages, { type: "text_chunk", turnId: "turn", itemId: "text", text: "Checking assets" }, 3)!;
    messages = applyNativeLiveMessage(messages, { type: "tool_call", turnId: "turn", toolCall: { id: "cdn", name: "bash", arguments: {} } }, 4)!;
    messages = applyNativeLiveMessage(messages, { type: "reasoning_summary_delta", turnId: "turn", itemId: "thought", sectionIndex: 0, delta: " assets" }, 5)!;
    expect(messages.map(message => message.id)).toEqual(["turn:user", "turn:thought", "turn:text", "turn:cdn:call"]);
    expect(messages[1].content).toBe("");
    expect(messages[1].presentation?.reasoning?.[0].text).toBe("Check assets");
    const page = paginateSessionHistory(messages.map(message => ({
      ...message, role: message.role as "user" | "assistant", historyId: message.id,
    })), [], { limit: 50 });
    const refreshed = restoreSessionHistoryPage({ agentType: "copilot", ...page });
    messages = mergeRefreshedSessionHistory(messages, refreshed);
    messages = applyNativeLiveMessage(messages, { type: "tool_call", turnId: "turn", toolCall: { id: "cdn", name: "bash", arguments: { command: "curl" } } }, 6)!;
    expect(messages).toHaveLength(4);
    expect(new Set(messages.map(message => message.id)).size).toBe(4);
    expect(messages[3].toolCalls?.[0].arguments).toEqual({ command: "curl" });
  });

  it("retains repeated text when the native part IDs are different", () => {
    const first = applyNativeLiveMessage([], { type: "text_chunk", turnId: "turn", itemId: "one", text: "Checking" }, 1)!;
    const messages = applyNativeLiveMessage(first, { type: "text_chunk", turnId: "turn", itemId: "two", text: "Checking" }, 2)!;
    expect(messages.map(message => message.id)).toEqual(["turn:one", "turn:two"]);
  });

  it("restores pending and consumed steering without losing its display state", () => {
    const messages = restoreSessionHistoryPage({ agentType: "copilot", messages: [
      { role: "user", content: "pending", historyId: "copilot-steering:one", name: "__native_steering_pending" },
      { role: "user", content: "consumed", historyId: "source-two", name: "__native_steered:run" },
    ] });
    expect(messages.map(message => [message.id, message.isSteered])).toEqual([["copilot-steering:one", true], ["source-two", true]]);
  });
});
