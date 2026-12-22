import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import { formatCompletionDuration, messageActionPolicy, validCompletionDurationMs } from "./message-actions";

function message(
  id: string,
  role: ChatMessage["role"],
  content: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return { id, role, content, timestamp: 1, ...extra };
}

describe("messageActionPolicy", () => {
  it("gives user messages copy only", () => {
    expect(messageActionPolicy([message("u1", "user", "hello")], 0, false)).toEqual({
      showCopy: true,
      showCompletion: false,
      compact: false,
    });
  });

  it("keeps intermediate assistant text actionless and compact", () => {
    const messages = [
      message("u1", "user", "inspect"),
      message("a1", "assistant", "I am checking the files."),
      message("t1", "assistant", "", {
        toolCalls: [{ id: "call-1", name: "read_file", arguments: {} }],
      }),
      message("a2", "assistant", "Done."),
    ];

    expect(messageActionPolicy(messages, 1, false)).toEqual({
      showCopy: false,
      showCompletion: false,
      compact: true,
    });
  });

  it("gives a completed final assistant response completion actions and copy", () => {
    const messages = [
      message("u1", "user", "first"),
      message("a1", "assistant", "First answer."),
      message("u2", "user", "second"),
    ];

    expect(messageActionPolicy(messages, 1, true)).toEqual({
      showCopy: true,
      showCompletion: true,
      compact: false,
    });
  });

  it.each(["⟲ 已切换引擎 → opencode", "zcode → opencode"])("keeps copy on the answer before %s", content => {
    const messages = [
      message("u1", "user", "first"),
      message("a1", "assistant", "Previous answer."),
      message("switch", "assistant", content, { name: "__thread_switch__" }),
    ];
    expect(messageActionPolicy(messages, 1, false).showCopy).toBe(true);
    expect(messageActionPolicy(messages, 2, false).showCopy).toBe(false);
    messages.push(message("u2", "user", "second"), message("a2", "assistant", "Streaming..."));
    expect(messageActionPolicy(messages, 1, true)).toEqual({ showCopy: true, showCompletion: true, compact: false });
    expect(messageActionPolicy(messages, 2, true).showCopy).toBe(false);
    expect(messageActionPolicy(messages, 4, true).showCopy).toBe(false);
  });

  it("waits for the active turn to complete before exposing final actions", () => {
    const messages = [
      message("u1", "user", "inspect"),
      message("a1", "assistant", "Final text is still streaming."),
    ];

    expect(messageActionPolicy(messages, 1, true)).toEqual({
      showCopy: false,
      showCompletion: false,
      compact: true,
    });
    expect(messageActionPolicy(messages, 1, false)).toEqual({
      showCopy: true,
      showCompletion: true,
      compact: false,
    });
  });

  it("does not treat a text and tool message as the final response", () => {
    const messages = [
      message("u1", "user", "inspect"),
      message("a1", "assistant", "I will run this now.", {
        toolCalls: [{ id: "call-1", name: "exec", arguments: {} }],
      }),
    ];

    expect(messageActionPolicy(messages, 1, false)).toEqual({
      showCopy: false,
      showCompletion: false,
      compact: true,
    });
  });

  it("does not let a steered message complete the active assistant turn", () => {
    const messages = [
      message("u1", "user", "inspect"),
      message("a1", "assistant", "Still working."),
      message("u2", "user", "also check tests", { isSteered: true }),
    ];

    expect(messageActionPolicy(messages, 1, true).showCopy).toBe(false);
  });
});

describe("completion duration", () => {
  it("formats authoritative milliseconds as rounded whole seconds", () => {
    expect(formatCompletionDuration(0)).toBe("0 秒");
    expect(formatCompletionDuration(499)).toBe("0 秒");
    expect(formatCompletionDuration(34_499)).toBe("34 秒");
    expect(formatCompletionDuration(34_500)).toBe("35 秒");
    expect(formatCompletionDuration(65_000)).toBe("65 秒");
  });

  it("rejects missing, negative, and non-finite durations", () => {
    expect(validCompletionDurationMs(undefined)).toBeUndefined();
    expect(validCompletionDurationMs(-1)).toBeUndefined();
    expect(validCompletionDurationMs(Number.NaN)).toBeUndefined();
    expect(validCompletionDurationMs(Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});
