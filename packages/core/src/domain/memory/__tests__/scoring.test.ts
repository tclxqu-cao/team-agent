import { describe, expect, it } from "vitest";
import type { MemoryEntry } from "../entities.js";
import { buildMemorySnippet, normalizeMemoryText, scoreMemoryEntry, tokenizeMemoryQuery } from "../scoring.js";

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    name: "build-and-test",
    description: "How to build and test this repository",
    type: "project",
    content: "Run bun run test before pushing. Never commit to main directly.",
    scope: "project",
    scopeId: "/repo",
    tags: ["bun", "testing"],
    created: "2026-12-01T00:00:00.000Z",
    updated: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("memory query tokenizer", () => {
  it("splits Chinese runs into overlapping bigrams so phrases match inside prose", () => {
    const tokens = tokenizeMemoryQuery("运行测试");
    expect(tokens.map((token) => token.text)).toEqual(["运行", "行测", "测试"]);
  });

  it("keeps latin words whole", () => {
    const tokens = tokenizeMemoryQuery("Bun run test");
    expect(tokens.map((token) => token.text)).toEqual(["bun", "run", "test"]);
  });

  it("drops single latin characters but keeps single CJK characters", () => {
    const tokens = tokenizeMemoryQuery("a 中");
    expect(tokens.map((token) => token.text)).toContain("中");
    expect(tokens.map((token) => token.text)).not.toContain("a");
  });

  it("normalizes full-width characters", () => {
    expect(normalizeMemoryText("ＢＵＮ")).toBe("bun");
  });
});

describe("memory scoring", () => {
  it("matches a Chinese keyword that appears inside a longer Chinese sentence", () => {
    const candidate = entry({ content: "提交前必须运行测试，否则会被打回。", description: "提交规范" });
    const { score } = scoreMemoryEntry(candidate, tokenizeMemoryQuery("测试"), "测试");
    expect(score).toBeGreaterThan(0);
  });

  it("ranks a whole-query hit above a scattered token hit", () => {
    const direct = entry({ name: "main-branch", description: "main 分支保护", content: "禁止直接推 main 分支。" });
    const scattered = entry({
      name: "misc",
      description: "杂项",
      content: "main 函数里有一个分支，分支里还有别的分支。",
    });
    const tokens = tokenizeMemoryQuery("main 分支");
    const directScore = scoreMemoryEntry(direct, tokens, normalizeMemoryText("main 分支")).score;
    const scatteredScore = scoreMemoryEntry(scattered, tokens, normalizeMemoryText("main 分支")).score;
    expect(directScore).toBeGreaterThan(scatteredScore);
  });

  it("scores nothing when no token appears", () => {
    const { score } = scoreMemoryEntry(entry(), tokenizeMemoryQuery("kubernetes"), "kubernetes");
    expect(score).toBe(0);
  });

  it("weights the name above the body", () => {
    const named = entry({ name: "kubernetes", description: "", content: "unrelated" });
    const bodied = entry({ name: "other", description: "", content: "kubernetes" });
    const tokens = tokenizeMemoryQuery("kubernetes");
    expect(scoreMemoryEntry(named, tokens, "kubernetes").score)
      .toBeGreaterThan(scoreMemoryEntry(bodied, tokens, "kubernetes").score);
  });
});

describe("memory snippet", () => {
  it("centres the excerpt on the first match instead of the document head", () => {
    const content = `${"前".repeat(400)}需要检索的关键词在这里${"后".repeat(400)}`;
    const snippet = buildMemorySnippet(content, ["检索"], 80);
    expect(snippet).toContain("检索");
    expect(snippet.length).toBeLessThanOrEqual(82);
  });

  it("returns short content unchanged", () => {
    expect(buildMemorySnippet("短内容", ["短"], 80)).toBe("短内容");
  });
});
