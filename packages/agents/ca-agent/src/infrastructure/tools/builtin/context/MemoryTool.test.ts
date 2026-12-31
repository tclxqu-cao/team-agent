import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getDatabase, type ToolContext } from "@agent/core";
import { SQLiteMemoryStore } from "@agent/memory-providers";
import { MemoryForgetTool, MemorySaveTool, MemorySearchTool } from "./MemoryTool.js";

const AGENT_ID = "agent-reviewer";
const REPO = "/tmp/repo-a";
const OTHER_REPO = "/tmp/repo-b";

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return { workingDirectory: REPO, sessionId: "session-1", ...overrides };
}

async function withTools<T>(
  run: (tools: {
    store: SQLiteMemoryStore;
    save: MemorySaveTool;
    search: MemorySearchTool;
    forget: MemoryForgetTool;
    /** Same store, but built for a run without an agent identity. */
    saveWithoutAgent: MemorySaveTool;
  }) => Promise<T>,
): Promise<T> {
  const base = mkdtempSync(join(tmpdir(), "customer-agent-memory-tool-"));
  const store = new SQLiteMemoryStore(base);
  const options = { agentId: AGENT_ID };
  try {
    return await run({
      store,
      save: new MemorySaveTool(store, options),
      search: new MemorySearchTool(store, options),
      forget: new MemoryForgetTool(store, options),
      saveWithoutAgent: new MemorySaveTool(store),
    });
  } finally {
    getDatabase(base).close();
    rmSync(base, { recursive: true, force: true });
  }
}

describe("memory_save", () => {
  it("writes to the project scope keyed by the working directory", async () => {
    await withTools(async ({ store, save }) => {
      const result = await save.execute(
        { name: "build-and-test", description: "构建方式", type: "project", content: "运行 bun run build" },
        context(),
      );
      expect(result.isError).toBeUndefined();
      expect(result.content).toContain("project");

      const saved = await store.get("build-and-test", { scopes: [{ scope: "project", scopeId: resolve(REPO) }] });
      expect(saved?.content).toBe("运行 bun run build");
      expect(saved?.scope).toBe("project");
    });
  });

  it("writes to global when asked, so every project sees it", async () => {
    await withTools(async ({ store, save }) => {
      await save.execute(
        { name: "reply-language", description: "语言偏好", type: "user", content: "用中文回答", scope: "global" },
        context(),
      );

      const saved = await store.get("reply-language", { scopes: [{ scope: "global", scopeId: "" }] });
      expect(saved?.content).toBe("用中文回答");
    });
  });

  it("writes to the agent scope when an agent id is known", async () => {
    await withTools(async ({ store, save }) => {
      await save.execute(
        { name: "role", description: "角色", type: "feedback", content: "先给结论", scope: "agent" },
        context(),
      );

      const saved = await store.get("role", { scopes: [{ scope: "agent", scopeId: AGENT_ID }] });
      expect(saved).not.toBeNull();
    });
  });

  it("refuses the agent scope when the run has no agent id", async () => {
    await withTools(async ({ saveWithoutAgent }) => {
      const result = await saveWithoutAgent.execute(
        { name: "role", description: "角色", type: "feedback", content: "先给结论", scope: "agent" },
        context(),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("agent scope");
    });
  });

  it("updates an existing memory instead of duplicating it", async () => {
    await withTools(async ({ store, save }) => {
      const params = { name: "build-and-test", description: "构建方式", type: "project", content: "v1" };
      await save.execute(params, context());
      const updated = await save.execute({ ...params, content: "v2" }, context());

      expect(updated.content).toContain("Updated");
      expect(await store.list()).toHaveLength(1);
    });
  });

  it("rejects an invalid name", async () => {
    await withTools(async ({ save }) => {
      const result = await save.execute(
        { name: "Bad Name!", description: "x", type: "project", content: "y" },
        context(),
      );
      expect(result.isError).toBe(true);
    });
  });

  it("rejects a missing type", async () => {
    await withTools(async ({ save }) => {
      const result = await save.execute({ name: "note", description: "x", content: "y" }, context());
      expect(result.isError).toBe(true);
    });
  });
});

describe("memory_search", () => {
  it("reads across session, agent, project and global scopes", async () => {
    await withTools(async ({ store, search }) => {
      await store.set({ name: "g", description: "全局", type: "user", content: "关键词 全局", scope: "global" });
      await store.set({ name: "p", description: "项目", type: "project", content: "关键词 项目", scope: "project", scopeId: resolve(REPO) });
      await store.set({ name: "a", description: "角色", type: "feedback", content: "关键词 角色", scope: "agent", scopeId: AGENT_ID });
      await store.set({ name: "s", description: "会话", type: "reference", content: "关键词 会话", scope: "session", scopeId: "session-1" });

      const result = await search.execute({ query: "关键词" }, context());
      expect(result.isError).toBeUndefined();
      expect(result.metadata?.count).toBe(4);
      expect(result.content).toContain("[global]");
      expect(result.content).toContain("[project]");
      expect(result.content).toContain("[agent]");
      expect(result.content).toContain("[session]");
    });
  });

  it("does not read another project's memories", async () => {
    await withTools(async ({ store, search }) => {
      await store.set({
        name: "other", description: "另一个项目", type: "project",
        content: "关键词 只在另一个项目", scope: "project", scopeId: resolve(OTHER_REPO),
      });

      const result = await search.execute({ query: "关键词" }, context());
      expect(result.content).toBe("No matching memories.");
    });
  });

  it("does not read another session's scratch notes", async () => {
    await withTools(async ({ store, search }) => {
      await store.set({
        name: "scratch", description: "别的会话", type: "reference",
        content: "关键词 别的会话", scope: "session", scopeId: "session-2",
      });

      const result = await search.execute({ query: "关键词" }, context());
      expect(result.content).toBe("No matching memories.");
    });
  });

  it("honours the type filter and the limit", async () => {
    await withTools(async ({ store, search }) => {
      await store.set({ name: "u", description: "", type: "user", content: "关键词" });
      await store.set({ name: "f", description: "", type: "feedback", content: "关键词" });

      const filtered = await search.execute({ query: "关键词", type: "feedback" }, context());
      expect(filtered.metadata?.count).toBe(1);
      expect(filtered.content).toContain("[global] f");

      const limited = await search.execute({ query: "关键词", limit: 1 }, context());
      expect(limited.metadata?.count).toBe(1);
    });
  });

  it("rejects an empty query", async () => {
    await withTools(async ({ search }) => {
      const result = await search.execute({ query: "" }, context());
      expect(result.isError).toBe(true);
    });
  });
});

describe("memory_forget", () => {
  it("deletes the narrowest matching memory and reports its scope", async () => {
    await withTools(async ({ store, forget }) => {
      const shared = { name: "note", description: "同一描述", type: "project" as const, content: "同一内容" };
      await store.set({ ...shared, scope: "global" });
      await store.set({ ...shared, scope: "project", scopeId: resolve(REPO) });

      const result = await forget.execute({ name: "note" }, context());
      expect(result.isError).toBeUndefined();
      expect(result.content).toContain("project");

      expect(await store.get("note", { scopes: [{ scope: "project", scopeId: resolve(REPO) }] })).toBeNull();
      expect(await store.get("note", { scopes: [{ scope: "global", scopeId: "" }] })).not.toBeNull();
    });
  });

  it("reports an error when the memory does not exist", async () => {
    await withTools(async ({ forget }) => {
      const result = await forget.execute({ name: "missing" }, context());
      expect(result.isError).toBe(true);
    });
  });
});
