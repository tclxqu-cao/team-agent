import { describe, expect, it } from "vitest";
import { AcpSessionProjection } from "./acp-session-projection.js";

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
