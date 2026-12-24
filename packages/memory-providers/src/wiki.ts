import type { MemoryQueryOptions, MemorySearchResult } from "@agent/memory";
import type { MemoryDocuments } from "./documents.js";
import { MemoryHttp, params } from "./http.js";

export class WikiMemoryDocuments implements MemoryDocuments {
  readonly expandQuery?: NonNullable<MemoryDocuments["expandQuery"]>;
  readonly rerank?: NonNullable<MemoryDocuments["rerank"]>;

  constructor(
    private readonly http: MemoryHttp,
    private readonly knowledge?: { projectRoot: string; prefix: string },
    models?: { http: MemoryHttp; expansion: boolean; reranking: boolean },
  ) {
    if (models?.expansion) this.expandQuery = async query => {
      const result = await models.http.request<{ queries: string[] }>("POST", "wiki/expand", { query }).catch(() => null);
      return (result?.queries ?? []).filter(text => typeof text === "string" && text.trim() && text !== query).slice(0, 2);
    };
    if (models?.reranking) this.rerank = async (query, results) => {
      if (results.length < 2) return results;
      const shortlist = results.slice(0, 24);
      const documents = shortlist.map(({ entry }) => `${entry.name}\n${entry.description}\n${entry.content}`.slice(0, 800));
      const result = await models.http.request<{ scores: number[] }>("POST", "wiki/rank", { query, documents }).catch(() => null);
      if (result?.scores.length !== shortlist.length || !result.scores.every(Number.isFinite)) return results;
      const sorted = shortlist.map((candidate, index) => ({ candidate, score: result.scores[index] }))
        .sort((a, b) => b.score - a.score).map(({ candidate, score }) => ({ ...candidate, score }));
      return [...sorted, ...results.slice(shortlist.length)];
    };
  }

  async read(path: string): Promise<string | null> {
    const result = await this.http.request<{ markdown: string } | null>("GET", `v1/agentroam/memory/document?${params({ path })}`, undefined, null);
    return result?.markdown ?? null;
  }

  async write(path: string, markdown: string): Promise<void> {
    await this.http.request("PUT", "v1/agentroam/memory/document", { path, markdown });
  }

  async remove(path: string): Promise<void> {
    await this.http.request("DELETE", `v1/agentroam/memory/document?${params({ path })}`, undefined, null);
  }

  async search(query: string, prefixes: string[], limit: number): Promise<string[]> {
    const result = await this.http.request<{ paths: string[] } | null>(
      "POST", "v1/agentroam/memory/search", { query, prefixes, limit: Math.min(limit, 100) }, null,
    );
    return result?.paths ?? [];
  }

  async searchReferences(query: string, options: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    if (options.types && !options.types.includes("reference")) return [];
    const project = options.scopes?.find(scope => scope.scope === "project"
      && (!this.knowledge || scope.scopeId === this.knowledge.projectRoot));
    if (this.knowledge && !project) return [];
    const prefix = this.knowledge?.prefix;
    const result = await this.http.request<{ candidates?: { page: string; summary?: string; score: number }[] } | null>("GET",
      `v1/agentroam/memory/references?${params({ q: query, path_prefix: prefix ?? "", limit: String(options.limit ?? 8) })}`, undefined, null)
      .catch(() => null);
    const candidates = (result?.candidates ?? []).filter(({ page }) => (!prefix || page.startsWith(prefix + "/"))
      && page.endsWith(".md") && !page.includes("\\") && !page.split("/").some(part => part === ".." || part === "." || !part));
    return candidates.map(({ page, summary, score }) => ({
      entry: {
        name: page, description: summary ?? "", content: summary ?? "", type: "reference",
        ...(project ?? { scope: "global", scopeId: "" }), tags: ["wiki-reference"], created: "", updated: "",
      },
      score, snippet: summary ?? "",
    }));
  }

  async list(prefix: string): Promise<string[]> {
    const result = await this.http.request<{ paths: string[] } | null>("GET", `v1/agentroam/memory/documents?${params({ prefix })}`, undefined, null);
    return result?.paths ?? [];
  }
}
