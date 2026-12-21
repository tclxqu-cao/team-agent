import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_TYPES, type AgentType } from "../../shared-kernel/agent-type.js";
import type { Message, ToolCall } from "../../domain/model/entities.js";
import * as fileTools from "../../domain/tool/file-tool-changes.js";
import { SessionFileChangeCache } from "./SessionFileChangeCache.js";

const examples: Record<AgentType, [string, Record<string, unknown>]> = {
  "customer-agent": ["str_replace", { file_path: "a.ts", old_string: "x", new_string: "y" }],
  codex: ["apply_patch", { changes: [{ path: "a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-x\n+y" }] }],
  "claude-code": ["Edit", { file_path: "a.ts", old_string: "x", new_string: "y" }],
  opencode: ["edit", { filePath: "a.ts", oldString: "x", newString: "y" }],
  "deepseek-harness": ["write_file", { path: "a.ts", content: "body" }],
  qoder: ["Write", { file_path: "a.ts", content: "body" }],
  zcode: ["write", { filePath: "a.ts", content: "body" }],
  workbuddy: ["replace_string_in_file", { filePath: "a.ts", oldString: "x", newString: "y" }],
  copilot: ["edit", { path: "a.ts", old_str: "x", new_str: "y" }],
  grok: ["apply_patch", { input: "*** Update File: a.ts\n@@ -1 +1 @@\n-x\n+y" }],
  agy: ["write_to_file", { TargetFile: "a.ts", CodeContent: "body" }],
};

function history(call: ToolCall, result = "ok", isError = false): Message[] {
  return [{ role: "user", content: "change it" }, { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", toolCallId: call.id, content: result, isError }];
}

describe("SessionFileChangeCache", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(AGENT_TYPES)("indexes %s at execution and reuses the summary on page reads", agent => {
    const cache = new SessionFileChangeCache();
    const compute = vi.spyOn(fileTools, "fileToolChanges");
    const [name, args] = examples[agent];
    const call = { id: "edit1", name, arguments: args };
    const observe = cache.startRun(agent);
    observe({ type: "tool_call", toolCall: call });
    expect(compute).not.toHaveBeenCalled();
    observe({ type: "tool_result", result: { toolCallId: call.id, content: "ok" } });
    expect(compute).toHaveBeenCalledOnce();
    for (let i = 0; i < 2; i++) {
      const page = history(structuredClone(call));
      const files = cache.project(agent, page)[1].toolCalls?.[0].fileChanges;
      expect(files).toMatchObject([{ path: "a.ts", kind: "update" }]);
      expect(JSON.stringify(files)).not.toMatch(/body|diff|old_string|new_string/);
      expect(page[1].toolCalls?.[0]).not.toHaveProperty("fileChanges");
    }
    expect(compute).toHaveBeenCalledOnce();
  });

  it("rebuilds uncached history and isolates reused IDs, concurrent runs and failed edits", () => {
    const cache = new SessionFileChangeCache();
    const call = { id: "1", name: "write_file", arguments: { path: "old" } };
    const other = { ...call, arguments: { path: "new" } };
    const one = cache.startRun("s");
    const two = cache.startRun("s");
    one({ type: "tool_call", toolCall: call });
    two({ type: "tool_call", toolCall: other });
    two({ type: "tool_result", result: { toolCallId: "1", content: "failed", isError: true } });
    one({ type: "tool_result", result: { toolCallId: "1", content: "ok" } });
    const page = [...history(call), ...history(other), ...history(call, "failed", true), ...history(call).slice(0, 2)];
    for (const current of [cache, new SessionFileChangeCache()]) {
      const result = current.project("s", page);
      expect(result.flatMap(m => m.toolCalls?.[0].fileChanges?.map(f => f.path) ?? [])).toEqual(["old", "new"]);
    }
    const read = history({ ...call, name: "read_file" });
    expect(cache.project("s", read)).toBe(read);
    const unknown = history({ ...call, name: "mcp_custom" });
    expect(cache.project("s", unknown)).toBe(unknown);
  });

  it("does not read write payloads to match a cached path and ignores malformed metadata", () => {
    const cache = new SessionFileChangeCache();
    const compute = vi.spyOn(fileTools, "fileToolChanges");
    const observe = cache.startRun("s");
    const payload = vi.fn(() => "large body");
    const call = { id: "w", name: "Write", arguments: { file_path: "target", get content() { return payload(); } } };
    observe({ type: "tool_call", toolCall: call });
    observe({ type: "tool_result", result: { toolCallId: "w", content: "ok" } });
    expect(cache.project("s", history(call))[1].toolCalls?.[0].fileChanges).toEqual([{ path: "target", kind: "update" }]);
    expect(payload).not.toHaveBeenCalled();
    expect(compute).toHaveBeenCalledOnce();
    const circular: Record<string, unknown> = {};
    circular.edits = [circular];
    const broken = { id: "e", name: "Edit", arguments: circular };
    observe({ type: "tool_call", toolCall: broken });
    observe({ type: "tool_result", result: { toolCallId: "e", content: "ok" } });
    const page = history(broken);
    expect(cache.project("s", page)).toBe(page);
  });

  it("limits partial patches to confirmed paths, skips lazy bodies and oversized summaries", () => {
    const cache = new SessionFileChangeCache();
    const patch = "--- a/a\n+++ b/a\t2026-01-01\n@@ -1 +1 @@\n-x\n+y\n--- b\n+++ b\n@@ -1 +1 @@\n-x\n+y";
    const call = { id: "p", name: "apply_patch", arguments: { patch } };
    const applied = history(call, "Applied patch to:\n/repo/a (1 hunk)\n\nErrors:\nFile not found: /repo/b");
    expect(cache.project("s", applied, "/repo")[1].toolCalls?.[0].fileChanges).toEqual([
      { path: "a", kind: "update", lineStats: { added: 1, removed: 1 } },
    ]);
    expect(cache.project("s", applied, "/other")).toBe(applied);
    expect(fileTools.textPatchChanges("*** Update File: b/literal.ts")[0].path).toBe("b/literal.ts");
    const lazy = history(call);
    lazy[2].toolResultRef = { turnId: "t", itemId: "p", revision: "v", byteSize: 500 };
    expect(cache.project("s", lazy)).toBe(lazy);
    const large = history({ id: "x", name: "write", arguments: { path: "x".repeat(66000) } });
    expect(cache.project("s", large)).toBe(large);
  });
});
