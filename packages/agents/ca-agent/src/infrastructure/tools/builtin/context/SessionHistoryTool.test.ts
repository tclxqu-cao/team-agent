import { describe, expect, it, vi } from "vitest";
import type { Message } from "@agent/core";
import { SessionHistoryTool } from "./SessionHistoryTool.js";

const ctx = { sessionId: "current", workingDirectory: "/tmp" };
function fixture() {
  const messages: Message[] = [
    { role: "system", content: "internal" },
    { role: "user", content: "AI 日报" },
    { role: "assistant", content: "", toolCalls: [{ id: "a", name: "write_file", arguments: { text: "internal" } }] },
    { role: "tool", toolCallId: "a", content: "File written: report.ts" },
    { role: "assistant", content: "已完成草稿" },
    { role: "user", name: "__interrupt__", content: "internal" },
    { role: "user", name: "__compaction_checkpoint__", content: "internal" },
    { role: "user", content: "长期 Bot" },
    { role: "assistant", content: "x".repeat(7200) + "the end" },
  ];
  const store = { get: vi.fn(async () => ({ messages })), addMessage: vi.fn() };
  return { store, tool: new SessionHistoryTool(store) };
}

describe("SessionHistoryTool", () => {
  it("only accepts the session from the current run and never writes a new message", async () => {
    const { tool, store } = fixture();
    for (const invalid of [{}, { question: 0 }, { query: " " }, { question: 1, sessionId: "other" }]) {
      expect((await tool.execute(invalid, ctx)).isError).toBe(true);
    }
    expect(store.get).not.toHaveBeenCalled();
    const result = await tool.execute({ question: 1 }, ctx);
    expect(store.get).toHaveBeenCalledWith("current");
    expect(store.addMessage).not.toHaveBeenCalled();
    expect(result.content).toBe("Session history [Q1]");
    expect(result.modelContent).toContain("AI 日报");
    expect(result.modelContent).toContain("已完成草稿");
    expect(result.modelContent).toContain("report.ts");
    expect(result.modelContent).not.toMatch(/internal|长期 Bot/);
  });

  it("supports bounded lookup, search by reply or file, and continuing a long reply", async () => {
    const { tool } = fixture();
    for (const query of ["草稿", "REPORT.ts", "ai"]) {
      expect((await tool.execute({ query }, ctx)).modelContent).toContain("[Q1] AI 日报");
    }
    expect((await tool.execute({ query: "internal" }, ctx)).modelContent).toBeUndefined();
    const first = await tool.execute({ question: 2 }, ctx);
    expect(first.modelContent?.length).toBe(6000);
    expect(first.content).toContain("Next offset: 6000");
    expect((await tool.execute({ question: 2, offset: 6000 }, ctx)).modelContent).toContain("the end");
  });
});
