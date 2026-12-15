import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getDatabase } from "../sqlite/SQLiteDatabase.js";
import { SQLiteMemoryStore } from "./SQLiteMemoryStore.js";

function tempBase(): string {
  return mkdtempSync(join(tmpdir(), "customer-agent-memory-store-"));
}

async function withStore<T>(run: (store: SQLiteMemoryStore, base: string) => Promise<T>): Promise<T> {
  const base = tempBase();
  try {
    return await run(new SQLiteMemoryStore(base), base);
  } finally {
    getDatabase(base).close();
    rmSync(base, { recursive: true, force: true });
  }
}

describe("SQLiteMemoryStore scoping", () => {
  it("keeps the same name separate across scopes", async () => {
    await withStore(async (store) => {
      await store.set({ name: "style", description: "global", type: "user", content: "用中文回答", scope: "global" });
      await store.set({ name: "style", description: "project", type: "project", content: "用英文回答", scope: "project", scopeId: "/repo-a" });

      expect((await store.get("style", { scopes: [{ scope: "global", scopeId: "" }] }))?.content).toBe("用中文回答");
      expect((await store.get("style", { scopes: [{ scope: "project", scopeId: "/repo-a" }] }))?.content).toBe("用英文回答");
      expect(await store.list()).toHaveLength(2);
    });
  });

  it("does not leak project memories into another project", async () => {
    await withStore(async (store) => {
      await store.set({ name: "convention", description: "a", type: "project", content: "A 项目约定", scope: "project", scopeId: "/repo-a" });

      const otherProject = await store.search("约定", { scopes: [{ scope: "project", scopeId: "/repo-b" }] });
      expect(otherProject).toHaveLength(0);

      const sameProject = await store.search("约定", { scopes: [{ scope: "project", scopeId: "/repo-a" }] });
      expect(sameProject).toHaveLength(1);
    });
  });

  it("treats an empty scope list as no access instead of unrestricted access", async () => {
    await withStore(async (store) => {
      await store.set({ name: "secret", description: "a", type: "project", content: "内容", scope: "global" });
      expect(await store.list({ scopes: [] })).toHaveLength(0);
      expect(await store.search("内容", { scopes: [] })).toHaveLength(0);
    });
  });

  it("defaults an unscoped write to global and normalises a global scopeId to empty", async () => {
    await withStore(async (store) => {
      await store.set({ name: "note", description: "a", type: "user", content: "b", scopeId: "/ignored" });
      const [saved] = await store.list();
      expect(saved.scope).toBe("global");
      expect(saved.scopeId).toBe("");
      expect(saved.tags).toEqual([]);
    });
  });

  it("updates in place and preserves the original created timestamp", async () => {
    await withStore(async (store) => {
      await store.set({
        name: "note", description: "first", type: "user", content: "v1",
        created: "2026-01-01T00:00:00.000Z",
      });
      await store.set({ name: "note", description: "second", type: "user", content: "v2" });

      const saved = await store.get("note");
      expect(saved?.content).toBe("v2");
      expect(saved?.description).toBe("second");
      expect(saved?.created).toBe("2026-01-01T00:00:00.000Z");
      expect(await store.list()).toHaveLength(1);
    });
  });

  it("deletes only inside the requested scope", async () => {
    await withStore(async (store) => {
      await store.set({ name: "note", description: "g", type: "user", content: "global", scope: "global" });
      await store.set({ name: "note", description: "p", type: "project", content: "project", scope: "project", scopeId: "/repo" });

      await store.delete("note", { scopes: [{ scope: "global", scopeId: "" }] });

      expect(await store.get("note", { scopes: [{ scope: "global", scopeId: "" }] })).toBeNull();
      expect(await store.get("note", { scopes: [{ scope: "project", scopeId: "/repo" }] })).not.toBeNull();
    });
  });

  it("filters by memory type", async () => {
    await withStore(async (store) => {
      await store.set({ name: "a", description: "", type: "user", content: "x" });
      await store.set({ name: "b", description: "", type: "feedback", content: "x" });

      const onlyFeedback = await store.list({ types: ["feedback"] });
      expect(onlyFeedback.map((entry) => entry.name)).toEqual(["b"]);
    });
  });
});

describe("SQLiteMemoryStore search", () => {
  it("recalls Chinese content from a short keyword", async () => {
    await withStore(async (store) => {
      await store.set({
        name: "commit-rule",
        description: "提交规范",
        type: "project",
        content: "提交前必须运行测试，禁止直接在 main 分支提交。",
      });

      const results = await store.search("测试");
      expect(results).toHaveLength(1);
      expect(results[0].snippet).toContain("测试");
    });
  });

  it("recalls a memory whose only match is in the body", async () => {
    await withStore(async (store) => {
      await store.set({
        name: "unrelated-name",
        description: "看起来无关",
        type: "project",
        content: "这个仓库使用 Bun 作为包管理器。",
      });

      const results = await store.search("Bun");
      expect(results).toHaveLength(1);
    });
  });

  it("prefers the narrower scope on equal scores", async () => {
    await withStore(async (store) => {
      const shared = { name: "same", description: "同一描述", type: "project" as const, content: "同一内容" };
      await store.set({ ...shared, scope: "global" });
      await store.set({ ...shared, scope: "project", scopeId: "/repo" });

      const results = await store.search("同一内容", {
        scopes: [
          { scope: "project", scopeId: "/repo" },
          { scope: "global", scopeId: "" },
        ],
      });
      expect(results[0].entry.scope).toBe("project");
    });
  });

  it("returns nothing for an empty query", async () => {
    await withStore(async (store) => {
      await store.set({ name: "note", description: "a", type: "user", content: "内容" });
      expect(await store.search("   ")).toHaveLength(0);
    });
  });
});

describe("SQLiteMemoryStore context generation", () => {
  it("stays inside the token budget", async () => {
    await withStore(async (store) => {
      for (let index = 0; index < 6; index += 1) {
        await store.set({
          name: `rule-${index}`,
          description: "测试规则",
          type: "project",
          content: `测试规则 ${index} `.repeat(40),
        });
      }

      const context = await store.generateContext("测试规则", 200);
      expect(context.length).toBeLessThanOrEqual(200 * 4);
      expect(context).toContain("测试规则");
    });
  });

  it("returns an empty string when nothing matches", async () => {
    await withStore(async (store) => {
      await store.set({ name: "note", description: "a", type: "user", content: "内容" });
      expect(await store.generateContext("kubernetes")).toBe("");
    });
  });

  it("lists memories in the index", async () => {
    await withStore(async (store) => {
      await store.set({ name: "note", description: "说明", type: "user", content: "内容" });
      expect(await store.getIndex()).toContain("note");
    });
  });
});

describe("memory scope migration", () => {
  it("upgrades a legacy flat table and keeps existing rows as global memories", async () => {
    const base = tempBase();
    const legacyDir = join(base, ".agent-data");
    mkdirSync(legacyDir, { recursive: true });
    const legacy = new Database(join(legacyDir, "agent.db"));
    legacy.exec(`
      CREATE TABLE memories (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'user',
        content TEXT NOT NULL DEFAULT '',
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
    `);
    legacy.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run(
      "old-note", "旧记忆", "user", "迁移前写入的内容", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z",
    );
    legacy.close();

    try {
      const store = new SQLiteMemoryStore(base);
      const migrated = await store.get("old-note");
      expect(migrated?.content).toBe("迁移前写入的内容");
      expect(migrated?.scope).toBe("global");
      expect(migrated?.scopeId).toBe("");
      expect(migrated?.tags).toEqual([]);

      // The composite primary key must now allow the same name in another scope.
      await store.set({ name: "old-note", description: "项目", type: "project", content: "新内容", scope: "project", scopeId: "/repo" });
      expect(await store.list()).toHaveLength(2);
    } finally {
      getDatabase(base).close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
