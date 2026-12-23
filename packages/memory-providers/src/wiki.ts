import type { MemoryQueryOptions, MemorySearchResult } from "@agent/memory";
import type { MemoryDocuments } from "./documents.js";
import { MemoryHttp, params } from "./http.js";

export class WikiMemoryDocuments implements MemoryDocuments {
  constructor(
    private readonly http: MemoryHttp,
    private readonly knowledge?: { projectRoot: string; prefix: string },
  ) {}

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

  async searchSemantic(query: string, prefixes: string[], limit: number): Promise<string[]> {
    const result = await this.http.request<{ paths: string[] } | null>(
      "POST", "v1/agentroam/memory/search", { query, prefixes, limit: Math.min(limit, 100) }, null,
    );
    return result?.paths ?? [];
  }

  async searchReferences(query: string, options: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    if (!this.knowledge || (options.types && !options.types.includes("reference"))) return [];
    const { projectRoot, prefix } = this.knowledge;
    if (!options.scopes?.some(scope => scope.scope === "project" && scope.scopeId === projectRoot)) return [];
    const result = await this.http.request<{ candidates?: { page: string; summary?: string; score: number }[] }>("GET",
      `v1/search?${params({ q: query, path_prefix: prefix, limit: String(options.limit ?? 8) })}`);
    const candidates = (result.candidates ?? []).filter(({ page }) => page.startsWith(prefix + "/")
      && page.endsWith(".md") && !page.includes("\\") && !page.split("/").some(part => part === ".." || part === "." || !part));
    return candidates.map(({ page, summary, score }) => ({
      entry: {
        name: page, description: summary ?? "", content: summary ?? "", type: "reference",
        scope: "project", scopeId: projectRoot, tags: ["wiki-reference"], created: "", updated: "",
      },
      score, snippet: summary ?? "",
    }));
  }

  async list(prefix: string): Promise<string[]> {
    const result = await this.http.request<{ paths: string[] } | null>("GET", `v1/agentroam/memory/documents?${params({ prefix })}`, undefined, null);
    return result?.paths ?? [];
  }
}
