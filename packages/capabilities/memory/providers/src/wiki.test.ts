import { afterEach, expect, it, vi } from "vitest";
import { WikiMemory } from "./wiki.js";
import { MemoryHttp } from "./http.js";

afterEach(() => vi.unstubAllGlobals());

export function fakeWikiServer(options?: {
  modelPlan?: (input: { draft: unknown; defaultPath: string }) => unknown;
  recallExtra?: Array<Record<string, unknown>>;
}) {
  const raw = new Map<string, { path: string; title: string; content: string; summary: string; tags: string[]; sources: string[] }>();
  const pages = new Map<string, { path: string; frontmatter: Record<string, unknown>; body: string }>();
  const calls: string[] = [];

  vi.stubGlobal("fetch", async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);

    if (url.hostname === "model") {
      const body = JSON.parse(String(init?.body));
      const sys = body.messages?.[0]?.content ?? "";
      if (sys.includes("ingestion pass")) {
        const input = JSON.parse(body.messages[1].content);
        const plan = options?.modelPlan?.(input) ?? null;
        return Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] });
      }
      return Response.json({ choices: [{ message: { content: "[]" } }] });
    }

    if (url.pathname === "/v1/agentroam/capture") {
      const b = JSON.parse(String(init?.body));
      const path = `_raw/${b.title}.md`;
      raw.set(path, { path, ...b });
      return Response.json({ path });
    }
    if (url.pathname === "/v1/agentroam/ingest-context") {
      return Response.json({ cache: {}, guard: {}, pages: [...pages.values()].map(p => ({
        path: p.path, title: p.frontmatter.title, summary: p.frontmatter.summary, score: 5, content: p.body,
      })) });
    }
    if (url.pathname === "/v1/agentroam/ingest-commit") {
      const b = JSON.parse(String(init?.body));
      raw.delete(b.rawPath);
      if (b.action !== "skip") {
        const srcs = ["agentroam-meta:" + Buffer.from(JSON.stringify(b.meta), "utf8").toString("base64url"), "agent:agentroam"];
        pages.set(b.pagePath, {
          path: b.pagePath,
          frontmatter: { title: b.title, summary: b.summary, tags: b.tags, sources: srcs },
          body: b.bodyContent + "\n\n## Sources\n- archived",
        });
      }
      return Response.json({ pagePath: b.pagePath });
    }
    if (url.pathname === "/v1/agentroam/memory-pages") {
      return Response.json({ items: [...pages.values()], pending: [...raw.values()].map(r => ({
        path: r.path, name: r.path.split("/").pop(), body: r.content,
        frontmatter: { summary: r.summary, tags: r.tags, sources: r.sources },
      })) });
    }
    if (url.pathname === "/v1/agentroam/page-remove") {
      const { path } = JSON.parse(String(init?.body));
      pages.delete(path);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/v1/agentroam/raw-remove") {
      for (const k of raw.keys()) if (k.endsWith("/" + JSON.parse(String(init?.body)).name)) raw.delete(k);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/v1/agentroam/recall") {
      const items = [
        ...[...pages.values()].map(p => ({
          page: p.path, title: p.frontmatter.title, summary: p.frontmatter.summary, score: 10,
          frontmatter: p.frontmatter, body: p.body,
        })),
        ...(options?.recallExtra ?? []),
      ];
      return Response.json({ candidates: items });
    }
    return new Response(null, { status: 404 });
  });
  return { raw, pages, calls };
}

it("persists via capture then ingest into settled wiki pages and round-trips fields", async () => {
  const srv = fakeWikiServer();
  const memory = new WikiMemory(new MemoryHttp("http://wiki"));
  const scope = { scope: "project", scopeId: "/repo/a" } as const;
  await memory.set({ ...scope, name: "extracted-abc123", description: "中文标题约定", content: "始终使用 Bun", type: "project", tags: ["custom"] });

  expect(srv.raw.size).toBe(0);
  expect(srv.pages.size).toBe(1);
  expect(srv.calls).toContain("POST /v1/agentroam/capture");
  expect(srv.calls).toContain("POST /v1/agentroam/ingest-context");
  expect(srv.calls).toContain("POST /v1/agentroam/ingest-commit");

  const fetched = await memory.get("extracted-abc123", { scopes: [scope] });
  expect(fetched).toMatchObject({ ...scope, description: "中文标题约定", content: "始终使用 Bun", type: "project" });
  expect(fetched!.tags).toContain("custom");
  expect(fetched!.tags).toContain("auto-extracted");
});

it("uses the configured ingest model to merge into an existing candidate page", async () => {
  const srv = fakeWikiServer({
    modelPlan: (input) => {
      const first = (input as { defaultPath: string }).defaultPath;
      return { action: "create", pagePath: first, title: "合并后的包管理规范", summary: "合并后的包管理规范", tags: ["包管理"], body: "合并后的正文。\n\n## Sources\n- s" };
    },
  });
  const memory = new WikiMemory(new MemoryHttp("http://wiki"), { url: "http://model/v1", model: "m" });
  const scope = { scope: "project", scopeId: "/repo/a" } as const;
  await memory.set({ ...scope, name: "extracted-model01", description: "包管理器", content: "使用 Bun 安装依赖", type: "project" });
  expect(srv.pages.size).toBe(1);
  const listed = await memory.list({ scopes: [scope] });
  expect(listed[0].description).toBe("合并后的包管理规范");
  expect(listed[0].content).toBe("合并后的正文。");
});

it("falls back to deterministic ingest when the ingest model fails so memory is never lost", async () => {
  fakeWikiServer({ modelPlan: () => { throw new Error("model timeout"); } });
  const memory = new WikiMemory(new MemoryHttp("http://wiki"), { url: "http://model/v1", model: "m" });
  const scope = { scope: "project", scopeId: "/repo/a" } as const;
  await memory.set({ ...scope, name: "extracted-fallback", description: "兜底测试", content: "重要的规则", type: "project" });
  const got = await memory.get("extracted-fallback", { scopes: [scope] });
  expect(got?.content).toBe("重要的规则");
});

it("keeps project memories scoped to their project while recalling public wiki pages", async () => {
  fakeWikiServer({ recallExtra: [{ page: "concepts/shared.md", title: "公共知识", summary: "共享说明", score: 8, frontmatter: {}, body: "" }] });
  const memory = new WikiMemory(new MemoryHttp("http://wiki"));
  await memory.set({ scope: "project", scopeId: "/repo/a", name: "rule-a", description: "A 规则", content: "柚黄配钴蓝", type: "project" });
  await memory.set({ scope: "global", name: "global-pref", description: "全局偏好", content: "柚黄配钴蓝", type: "user" });

  const hitsA = await memory.search("柚黄配钴蓝", { scopes: [{ scope: "project", scopeId: "/repo/a" }, { scope: "global", scopeId: "" }] });
  expect(hitsA.map(h => h.entry.name)).toContain("rule-a");

  const hitsB = await memory.search("柚黄配钴蓝", { scopes: [{ scope: "project", scopeId: "/repo/b" }, { scope: "global", scopeId: "" }] });
  const namesB = hitsB.map(h => h.entry.name);
  expect(namesB).not.toContain("rule-a");
  expect(namesB).toContain("global-pref");
  expect(namesB).toContain("concepts/shared.md");
});

it("deletes settled memory pages only with exact scope", async () => {
  fakeWikiServer();
  const memory = new WikiMemory(new MemoryHttp("http://wiki"));
  await memory.set({ scope: "project", scopeId: "/repo/a", name: "del-me", description: "删除测试", content: "内容", type: "project" });
  await expect(memory.delete("del-me")).rejects.toThrow("exact scope");
  await memory.delete("del-me", { scopes: [{ scope: "project", scopeId: "/repo/other" }] });
  expect((await memory.list()).length).toBe(1);
  await memory.delete("del-me", { scopes: [{ scope: "project", scopeId: "/repo/a" }] });
  expect((await memory.list()).length).toBe(0);
});
