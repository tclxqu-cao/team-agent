import { afterEach, expect, it, vi } from "vitest";
import { configuredMemoryService } from "./configuration.js";
import { extractWithModel } from "./model-extraction.js";

afterEach(() => vi.unstubAllGlobals());

it("extracts into the selected Wiki and recalls exclusively from that Wiki", async () => {
  let markdown: string | undefined;
  let path: string | undefined;
  const keyword = { get: vi.fn(), search: vi.fn(), set: vi.fn() };
  vi.stubGlobal("fetch", async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target);
    if (url.hostname === "model") {
      expect(url.pathname).toBe("/v1/chat/completions");
      return Response.json({ choices: [{ message: { content: JSON.stringify([{ title: "Package manager", content: "Always use Bun" }]) } }] });
    }
    expect(url.hostname).toBe("wiki");
    if (init?.method === "PUT") {
      ({ path, markdown } = JSON.parse(String(init.body)));
      return Response.json({});
    }
    if (url.pathname.endsWith("/documents")) return Response.json({ paths: path ? [path] : [] });
    if (url.pathname === "/v1/agentroam/memory/references") return Response.json({ candidates: [{ page: "build/setup.md", summary: "Bun setup directions", score: 1 }] });
    if (url.pathname.endsWith("/search")) return Response.json({ paths: path ? [path] : [] });
    return markdown ? Response.json({ markdown }) : new Response(null, { status: 404 });
  });
  const memory = configuredMemoryService(keyword as never, { AGENTROAM_MEMORY_ENGINE: "wiki", AGENTROAM_WIKI_URL: "http://wiki" });
  const scope = { scope: "project", scopeId: "/repo" } as const;
  await extractWithModel({ url: "http://model/v1", model: "test", key: undefined }, memory,
    [{ role: "user", content: "Always use Bun" }], scope);
  const hits = await memory.search("Bun", { scopes: [scope] });
  expect(hits[0]?.entry).toMatchObject({ ...scope, content: "Always use Bun" });
  expect(hits.map(result => result.entry.name)).toContain("build/setup.md");
  expect(keyword.set).not.toHaveBeenCalled();
  expect(keyword.search).not.toHaveBeenCalled();
});

it("adds expanded Wiki candidates and reranks them against the original query", async () => {
  const lookup: string[] = [];
  vi.stubGlobal("fetch", async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target);
    if (url.pathname === "/v1/wiki/expand") {
      expect(JSON.parse(String(init?.body))).toEqual({ query: "启动" });
      return Response.json({ queries: ["启动网关"] });
    }
    if (url.pathname === "/v1/wiki/rank") {
      const { query, documents } = JSON.parse(String(init?.body));
      expect(query).toBe("启动");
      return Response.json({ scores: documents.map((text: string) => text.startsWith("gateway") ? 0.9 : 0.1) });
    }
    if (url.pathname === "/v1/agentroam/memory/references") {
      const query = url.searchParams.get("q") ?? "";
      lookup.push(query);
      return Response.json({ candidates: [{ page: query === "启动网关" ? "gateway.md" : "startup.md", summary: query, score: 1 }] });
    }
    return Response.json({ paths: [] });
  });
  const memory = configuredMemoryService({} as never, {
    AGENTROAM_MEMORY_ENGINE: "wiki", AGENTROAM_WIKI_URL: "http://wiki",
    AGENTROAM_WIKI_RETRIEVAL_URL: "http://local-model/v1", AGENTROAM_WIKI_RETRIEVAL_KEY: "fixture",
    AGENTROAM_WIKI_RERANKING_ENABLED: "1", AGENTROAM_WIKI_EXPANSION_ENABLED: "1",
  });
  expect((await memory.search("启动", { limit: 1 })).map(result => result.entry.name)).toEqual(["gateway.md"]);
  expect(lookup.sort()).toEqual(["启动", "启动网关"]);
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
