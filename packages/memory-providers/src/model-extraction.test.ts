import { afterEach, expect, it, vi } from "vitest";
import { configuredMemoryService } from "./configuration.js";
import { extractWithModel } from "./model-extraction.js";

afterEach(() => vi.unstubAllGlobals());

function fakePipelineHttp(extraCandidates: Array<Record<string, unknown>> = []) {
  const raw = new Map<string, { path: string; content: string; summary: string; tags: string[]; sources: string[] }>();
  const pages = new Map<string, { path: string; frontmatter: Record<string, unknown>; body: string }>();
  return async (target: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(target);
    if (url.hostname === "model") {
      const body = JSON.parse(String(init?.body));
      const sys = body.messages?.[0]?.content ?? "";
      if (sys.includes("ingestion pass")) {
        return Response.json({ choices: [{ message: { content: JSON.stringify(null) } }] });
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify([{ title: "Package manager", content: "Always use Bun" }]) } }] });
    }
    if (url.pathname === "/v1/agentroam/capture") {
      const b = JSON.parse(String(init?.body));
      const path = `_raw/${b.title}.md`;
      raw.set(path, { path, content: b.content, summary: b.summary, tags: b.tags, sources: b.sources });
      return Response.json({ path });
    }
    if (url.pathname === "/v1/agentroam/ingest-context") return Response.json({ cache: {}, guard: {}, pages: [] });
    if (url.pathname === "/v1/agentroam/ingest-commit") {
      const b = JSON.parse(String(init?.body));
      raw.delete(b.rawPath);
      if (b.action !== "skip") {
        const srcs = ["agentroam-meta:" + Buffer.from(JSON.stringify(b.meta), "utf8").toString("base64url")];
        pages.set(b.pagePath, { path: b.pagePath, frontmatter: { title: b.title, summary: b.summary, tags: b.tags, sources: srcs }, body: b.bodyContent });
      }
      return Response.json({ pagePath: b.pagePath });
    }
    if (url.pathname === "/v1/agentroam/memory-pages") {
      return Response.json({ items: [...pages.values()], pending: [...raw.values()].map(r => ({
        path: r.path, name: r.path.split("/").pop(), body: r.content, frontmatter: { summary: r.summary, tags: r.tags, sources: r.sources },
      })) });
    }
    if (url.pathname === "/v1/agentroam/recall") {
      const own = [...pages.values()].map(p => ({ page: p.path, title: p.frontmatter.title, summary: p.frontmatter.summary, score: 10, frontmatter: p.frontmatter, body: p.body }));
      return Response.json({ candidates: [...own, ...extraCandidates] });
    }
    return new Response(null, { status: 404 });
  };
}

it("extracts into the selected Wiki and recalls from settled pages and wiki graph hits", async () => {
  const keyword = { get: vi.fn(), search: vi.fn(), set: vi.fn() };
  vi.stubGlobal("fetch", fakePipelineHttp([{ page: "build/setup.md", summary: "Bun setup directions", score: 1, frontmatter: {}, body: "" }]));
  const memory = configuredMemoryService(keyword as never, {
    AGENTROAM_MEMORY_ENGINE: "wiki", AGENTROAM_WIKI_URL: "http://wiki",
    AGENTROAM_OPENVIKING_VLM_URL: "http://model/v1", AGENTROAM_OPENVIKING_VLM_MODEL: "test",
  });
  const scope = { scope: "project", scopeId: "/repo" } as const;
  await extractWithModel({ url: "http://model/v1", model: "test", key: undefined }, memory,
    [{ role: "user", content: "Always use Bun" }], scope);
  const hits = await memory.search("Bun", { scopes: [scope] });
  expect(hits[0]?.entry).toMatchObject({ ...scope, content: "Always use Bun" });
  expect(hits.map(result => result.entry.name)).toContain("build/setup.md");
  expect(keyword.set).not.toHaveBeenCalled();
  expect(keyword.search).not.toHaveBeenCalled();
});

it("lets the Wiki rank pages from the whole vault without assigning them to the requesting project", async () => {
  vi.stubGlobal("fetch", async (target: string | URL) => {
    const url = new URL(target);
    if (url.pathname === "/v1/agentroam/memory-pages") return Response.json({ items: [], pending: [] });
    expect(url.pathname).toBe("/v1/agentroam/recall");
    return Response.json({ candidates: [
      { page: "projects/elsewhere/build.md", summary: "Build notes", score: 12, frontmatter: {}, body: "" },
      { page: "concepts/cache.md", summary: "Shared cache details", score: 9, frontmatter: {}, body: "" },
    ] });
  });
  const memory = configuredMemoryService({} as never, { AGENTROAM_MEMORY_ENGINE: "wiki", AGENTROAM_WIKI_URL: "http://wiki" });
  const context = await memory.generateContext("build", 200, { scopes: [{ scope: "project", scopeId: "/repo" }] });
  expect(context.split("\n")).toEqual([
    "- projects/elsewhere/build.md [Wiki]: Build notes",
    "- concepts/cache.md [Wiki]: Shared cache details",
  ]);
});

it("delegates wiki recall to graph search without custom expansion or rerank calls", async () => {
  const queries: string[] = [];
  vi.stubGlobal("fetch", async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target);
    if (url.pathname === "/v1/wiki/expand" || url.pathname === "/v1/wiki/rank") {
      throw new Error("custom retrieval bridge must not be called");
    }
    if (url.pathname === "/v1/agentroam/recall") {
      const { query } = JSON.parse(String(init?.body));
      queries.push(query);
      return Response.json({ candidates: [{ page: "gateway.md", summary: "网关启动步骤", score: 5, frontmatter: {}, body: "" }] });
    }
    return Response.json({ items: [], pending: [] });
  });
  const memory = configuredMemoryService({} as never, { AGENTROAM_MEMORY_ENGINE: "wiki", AGENTROAM_WIKI_URL: "http://wiki" });
  expect((await memory.search("启动", { limit: 2 })).map(result => result.entry.name)).toEqual(["gateway.md"]);
  expect(queries).toEqual(["启动"]);
});

it("keeps the full project convention when a later extraction restates it", async () => {
  const scope = { scope: "project", scopeId: "/repo" } as const;
  const original = {
    ...scope, name: "existing-colors", type: "project", tags: ["auto-extracted"], created: "", updated: "",
    description: "雁山晨光验收样稿配色约定",
    content: "雁山晨光的验收样稿使用柚黄配钴蓝，同项目的后续验收沿用这组颜色。",
  } as const;
  const proposal = { title: "雁山晨光项目验收样稿颜色约定", content: "柚黄配钴蓝" };
  const changes = { title: "雁山晨光项目验收样稿颜色约定", content: "以后的验收样稿改为暖灰配白色" };
  const entryOutsideScope = { ...original, name: "other-project", scopeId: "/other" };
  const set = vi.fn();
  const search = vi.fn(async () => [original, entryOutsideScope].map(entry => ({
    entry: { ...entry, tags: [...entry.tags] },
    score: 1,
    snippet: entry.content,
  })));
  const memory = { get: vi.fn(async () => null), search, set };
  const response = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
  const fetch = vi.fn()
    .mockImplementationOnce(async () => response([proposal]))
    .mockImplementationOnce(async (_: unknown, init: RequestInit) => {
      const { messages } = JSON.parse(String(init.body));
      expect(JSON.parse(messages[1].content)).toEqual({
        proposed: proposal,
        existing: [{ id: original.name, title: original.description, content: original.content }],
      });
      return response(original.name);
    })
    .mockImplementationOnce(async () => response([changes]))
    .mockImplementationOnce(async () => response(null));
  vi.stubGlobal("fetch", fetch);
  const model = { url: "http://model/v1", model: "test", key: undefined };
  await extractWithModel(model, memory as never, [{ role: "user", content: proposal.content }], scope);
  expect(search).toHaveBeenCalledWith(expect.any(String), { scopes: [scope], types: ["project"], limit: 6 });
  expect(set).not.toHaveBeenCalled();

  await extractWithModel(model, memory as never, [{ role: "user", content: changes.content }], scope);
  expect(set).toHaveBeenCalledTimes(1);
  expect(set).toHaveBeenCalledWith(expect.objectContaining({
    ...scope,
    content: changes.content,
    tags: ["auto-extracted"],
  }));
});
