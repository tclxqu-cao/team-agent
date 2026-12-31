import { describe, expect, it } from "vitest";
import { AcpSessionProjection } from "./acp-session-projection.js";

it("preserves supplied message IDs and updates the matching native row", () => {
  const projection = new AcpSessionProjection();
  const chunk = (messageId: string, text: string) => projection.update({
    sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text },
  });
  expect(chunk("first", "same")).toEqual([{ type: "text_chunk", text: "same", nativeMessageId: "first", nativeTextOffset: 0 }]);
  projection.update({ sessionUpdate: "user_message_chunk", messageId: "input", content: { type: "text", text: "continue" } });
  chunk("second", "same");
  expect(chunk("first", " plus")).toEqual([{ type: "text_chunk", text: " plus", nativeMessageId: "first", nativeTextOffset: 4 }]);
  expect(projection.messages.map(row => [row.presentation?.nativeMessageId, row.content])).toEqual([
    ["first", "same plus"], ["input", "continue"], ["second", "same"],
  ]);
});

describe("ACP file changes", () => {
  it.each(["completed", "failed"])("only indexes confirmed diff blocks on %s", status => {
    const projection = new AcpSessionProjection();
    const toolCallId = "edit";
    projection.update({ sessionUpdate: "tool_call", title: "更新文档", kind: "edit", toolCallId });
    projection.update({ sessionUpdate: "tool_call_update", toolCallId, content: [
      { type: "diff", path: "/repo/doc", oldText: "old", newText: "new" },
      { type: "diff", path: "/repo/add", oldText: null, newText: "a\nb" },
    ] });
    const call = projection.messages[0].toolCalls![0];
    expect(call.fileChanges).toBeUndefined();
    projection.update({ sessionUpdate: "tool_call_update", toolCallId, status });
    expect(call.fileChanges).toEqual(status === "failed" ? undefined : [
      { path: "/repo/doc", kind: "update", lineStats: { added: 1, removed: 1 } },
      { path: "/repo/add", kind: "add", lineStats: { added: 2, removed: 0 } },
    ]);
  });
});
