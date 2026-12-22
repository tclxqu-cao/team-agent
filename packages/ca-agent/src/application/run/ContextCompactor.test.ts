import { describe, expect, it } from "vitest";
import { ContextCompactor, restoreCompactionHistory } from "./ContextCompactor.js";
import type { IModelProvider, Message, StreamEvent } from "@agent/core";

function createMockModel(summary = "handoff summary"): IModelProvider {
  return {
    providerId: "mock",
    modelId: "mock-model",
    streamChat: async function* (): AsyncIterable<StreamEvent> {
      yield { type: "text_chunk", text: summary };
      yield { type: "text_done" };
    },
    countTokens: async (messages: Message[]) =>
      messages.reduce((sum, message) => sum + Math.ceil(message.content.length / 4), 0),
    supportsModel: () => true,
  };
}

describe("ContextCompactor", () => {
  it("keeps history when summarization returns no text", async () => {
    const messages: Message[] = [{ role: "system", content: "rules" }, { role: "user", content: "earlier" }, { role: "user", content: "latest" }];
    expect((await new ContextCompactor(createMockModel("")).compact(messages, 1, 8192)).messages).toEqual(messages);
  });

  it("bounds the summarizer request and preserves the current instruction with short history", async () => {
    const model = createMockModel();
    model.streamChat = async function* (messages, options) {
      expect(messages[1].content.length).toBeLessThan(7000);
      expect(options?.maxTokens).toBe(1024);
      yield { type: "text_chunk", text: "Earlier progress" };
      yield { type: "text_done" };
    };
    const messages: Message[] = [{ role: "system", content: "rules" },
      ...Array.from({ length: 5 }, () => ({ role: "user" as const, content: "中文".repeat(4000) })),
      { role: "user", content: "latest instruction" }];
    const result = await new ContextCompactor(model).compact(messages, 1, 8192);
    expect(result.removedMessages).toBe(5);
    expect(result.messages.at(-1)?.content).toBe("latest instruction");
  });
  it("compacts a session into recent user messages plus a handoff summary", async () => {
    const compactor = new ContextCompactor(createMockModel());
    const result = await compactor.compactForHandoff([
      { role: "user", content: "first request" },
      { role: "assistant", content: "first response" },
      { role: "tool", content: "large tool output", name: "read_file" },
      { role: "user", content: "latest instruction" },
    ]);

    expect(result.summary).toBe("handoff summary");
    expect(result.replacementMessages).toHaveLength(3);
    expect(result.replacementMessages[0]).toMatchObject({ role: "user", content: "first request" });
    expect(result.replacementMessages[1]).toMatchObject({ role: "user", content: "latest instruction" });
    expect(result.replacementMessages[2].content).toContain("This is a summary of the conversation so far");
    expect(result.replacementMessages[2].content).toContain("handoff summary");
    expect(result.replacementMessages.some((message) => message.role === "tool")).toBe(false);
  });
});

describe("auto compaction recovery", () => {
  const user = (content: string): Message => ({ role: "user", content });
  const checkpoint = (summary: string, recentMessages: unknown = []): Message => ({
    ...user(JSON.stringify({ summary, recentMessages })), name: "__compaction_checkpoint__",
  });
  const broken = '<dots_function_call>:\n<invoke name="bash">';
  const rows: Message[] = [user("最初要两个 Bot"), { role: "assistant", content: "查证中" }, user("进度？")];

  it.each([broken, '<｜DSML｜function_calls>', '{"name":"shell","arguments":{}}', '{"tool_calls":[]}', "  "])(
    "ignores invalid output in both compaction paths and on resume (%s)", async output => {
      const compactor = new ContextCompactor(createMockModel(output));
      expect((await compactor.compact(rows, 1)).removedMessages).toBe(0);
      expect((await compactor.compactForHandoff(rows)).replacementMessages).toEqual(rows);
      expect(restoreCompactionHistory([...rows, checkpoint(output)], 8192)).toEqual(rows);
    });

  it.each(["error", "throw", "cut", "tool"])("discards partial text on %s", async reason => {
    const model = createMockModel();
    model.streamChat = async function* () {
      yield { type: "text_chunk", text: "partial" };
      if (reason === "cut") return;
      if (reason === "throw") throw new Error("offline");
      if (reason === "tool") yield { type: "tool_call", toolCall: { id: "a", name: "bash", arguments: {} } };
      else yield { type: "error", message: "overflow" };
      yield { type: "text_done" };
    };
    expect((await new ContextCompactor(model).compact(rows, 1)).messages).toEqual(rows);
  });

  it("replays from the last valid checkpoint, leaving the stored rows unchanged", () => {
    const history = [...rows, checkpoint("上次进度", [rows[2]]), user("后来补充"), checkpoint(broken),
      checkpoint("malformed", [null]), { ...checkpoint(""), content: "{" }, user("当前问题")];
    const restored = restoreCompactionHistory(history, 8192);
    expect(restored[0].content).toContain("上次进度");
    expect(restored[0].content).toContain("[Q1] User: \"最初要两个 Bot\"");
    expect(restored.slice(2)).toEqual([rows[2], user("后来补充"), user("当前问题")]);
    expect(history).toHaveLength(9);
  });

  it("rebuilds original references on repeated compaction, even when a summary misses key facts", async () => {
    const model = createMockModel("已开始");
    const compactor = new ContextCompactor(model);
    const raw: Message[] = [
      user("AI 日报和优惠监控"),
      { role: "assistant", content: "", toolCalls: ["write_file", "str_replace", "apply_patch", "write_file", "read_file"]
        .map((name, i) => ({ id: String(i), name, arguments: { content: "private body" } })) },
      { role: "tool", toolCallId: "0", content: "File written: a.ts" },
      { role: "tool", toolCallId: "1", content: "Replaced in b.ts (1 line → 2 lines)" },
      { role: "tool", toolCallId: "2", content: "Applied patch to:\nc.ts (2 hunks)" },
      { role: "tool", toolCallId: "3", content: "File written: failed.ts", isError: true },
      { role: "tool", toolCallId: "4", content: "File written: read-only.ts" },
      { role: "assistant", content: "还没发布" }, user("要长期 Bot"),
    ];
    const first = await compactor.compact(raw, 1, 100000);
    expect(first.sourceOrdinals).toEqual([1]);
    expect(first.summary).toContain("a.ts\nb.ts\nc.ts");
    expect(first.summary).not.toMatch(/private body|failed.ts|read-only.ts|AI 日报/);
    const next = user("请继续");
    const session = [...raw, checkpoint(first.summary, raw.slice(-1)), next];
    const second = await compactor.compact(restoreCompactionHistory(session, 100000), 1, 100000, session);
    expect(second.sourceOrdinals).toEqual([1, 2]);
    expect(second.messages[0].content).toContain("[Q1] User: \"AI 日报和优惠监控\"");
    expect(second.messages[0].content).toContain("[Q2] User: \"要长期 Bot\"");
    expect(second.messages[0].content).toContain("还没发布");
    expect(second.messages[0].content).not.toContain("请继续");
    expect(second.messages.at(-1)).toEqual(next);
  });

  it("keeps both ends of oversized transcripts and preserves the tool batch at the boundary", async () => {
    const model = createMockModel();
    let transcript = "";
    model.streamChat = async function* (messages) {
      transcript = messages[1].content;
      yield { type: "text_chunk", text: "已开始" };
      yield { type: "text_done" };
    };
    const batch: Message[] = [{ role: "assistant", content: "", toolCalls: [{ id: "b", name: "test", arguments: {} }] },
      { role: "tool", toolCallId: "b", content: "result" }];
    const result = await new ContextCompactor(model).compact([rows[0], ...Array(15).fill(user("中".repeat(2000))),
      user("最近修正"), ...batch], 1, 8192);
    expect(transcript).toContain("最初要两个 Bot");
    expect(transcript).toContain("最近修正");
    expect(result.sourceOrdinals).toEqual([1, 11, 12, 13, 14, 15, 16, 17]);
    expect(result.messages.slice(-2)).toEqual(batch);
  });
});
