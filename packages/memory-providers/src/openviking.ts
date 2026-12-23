import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtractionMessage, MemoryEntry, MemoryQueryOptions, MemoryScopeRef, MemorySearchResult, TemporaryExtractionEngine } from "@agent/memory";
import type { MemoryDocuments } from "./documents.js";
import { MemoryHttp, params } from "./http.js";

interface Result<T> {
  result: T;
  has_more?: boolean;
}

type Hit = { uri?: string; name?: string; isDir?: boolean; score?: number };
const extractionCategories = [
  { name: "preferences", type: "user" },
  { name: "events", type: "project" },
  { name: "experiences", type: "reference" },
] as const;


export function scopedOpenVikingHttp(endpoint: string, key: string, scope?: MemoryScopeRef) {
  const user = scope && scope.scope !== "global"
    ? `scope-${createHash("sha256").update(JSON.stringify([scope.scope, scope.scopeId])).digest("hex").slice(0, 32)}`
    : "owner";
  return new MemoryHttp(endpoint, { "X-API-Key": key, "X-OpenViking-Account": "agentroam", "X-OpenViking-User": user });
}

export class OpenVikingMemoryDocuments implements MemoryDocuments {
  constructor(
    private readonly http: MemoryHttp,
    private readonly root = "viking://~/memories/agentroam",
    private readonly scopeHttp?: (scope: MemoryScopeRef) => MemoryHttp,
  ) {}

  private uri(path: string): string { return path ? this.root + "/" + path : this.root; }

  private relative(hit: Hit): string | undefined {
    // The server resolves the caller's home alias when serializing hits.
    const uri = hit.uri?.replace(/^viking:\/\/user\/[^/]+\//, "viking://~/");
    if (!uri?.startsWith(this.root + "/")) return undefined;
    return uri.slice(this.root.length + 1);
  }

  async read(path: string): Promise<string | null> {
    const result = await this.http.request<Result<string> | null>("GET", `api/v1/content/read?${params({ uri: this.uri(path) })}`, undefined, null);
    return result?.result ?? null;
  }

  async write(path: string, markdown: string): Promise<void> {
    const parent = this.uri(path.slice(0, path.lastIndexOf("/")));
    if (!await this.exists(parent)) {
      try { await this.http.request("POST", "api/v1/fs/mkdir", { uri: parent }); }
      catch (error) { if (!await this.exists(parent)) throw error; }
    }
    await this.http.request("POST", "api/v1/content/write", {
      uri: this.uri(path), mode: "create", content: markdown, wait: true, processing_mode: "vectors_only",
    });
  }

  async remove(path: string): Promise<void> {
    await this.http.request("DELETE", `api/v1/fs?${params({ uri: this.uri(path), wait: "true" })}`, undefined, null);
  }

  private async exists(uri: string, http = this.http): Promise<boolean> {
    return (await http.request("GET", `api/v1/fs/stat?${params({ uri })}`, undefined, null)) !== null;
  }

  async list(prefix: string): Promise<string[]> {
    const paths: string[] = [];
    for (let offset = 0; ; ) {
      const query = params({ uri: this.uri(prefix), offset: String(offset), limit: "100", level_limit: "4" });
      const page = await this.http.request<Result<Hit[]> | null>("GET", `api/v1/fs/tree?${query}`, undefined, null);
      if (!page) return paths;
      for (const hit of page.result) {
        const path = this.relative(hit);
        if (path?.endsWith(".md") && !path.split("/").at(-1)?.startsWith(".")) paths.push(path);
      }
      if (!page.has_more || !page.result.length) return paths;
      offset += page.result.length;
    }
  }

  async search(query: string, prefixes: string[], limit: number): Promise<string[]> {
    const candidates = prefixes.map(prefix => this.uri(prefix));
    const existing = await Promise.all(candidates.map(uri => this.exists(uri)));
    const targetUris = candidates.filter((_, index) => existing[index]);
    if (!targetUris.length) return [];
    return (await this.find(query, targetUris, limit))
      .map(hit => this.relative(hit)).filter((path): path is string => Boolean(path?.endsWith(".md")));
  }

  private async find(query: string, targetUri: string | string[], limit: number, http = this.http): Promise<Hit[]> {
    const { result } = await http.request<Result<{ memories?: Hit[]; resources?: Hit[] }>>(
      "POST", "api/v1/search/find", { query, limit, target_uri: targetUri },
    );
    return [...(result.memories ?? []), ...(result.resources ?? [])];
  }

  async searchReferences(query: string, options: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    const scopes = (options.scopes ?? []).filter(scope => this.extractedHttp(scope));
    return (await Promise.all(scopes.map(scope => this.referencesForScope(query, options, scope))))
      .flat().sort((a, b) => b.score - a.score).slice(0, options.limit ?? 8);
  }

  private extractedHttp(scope: MemoryScopeRef): MemoryHttp | undefined {
    if (scope.scope === "session") return undefined;
    if (this.scopeHttp) return this.scopeHttp(scope);
    if (scope.scope === "global" && scope.scopeId === "") return this.http;
  }

  private extractedCategory(path: string) {
    const match = /^viking:\/\/~\/memories\/([a-z]+)\/(.+\.md)$/.exec(path);
    if (!match || match[2].includes("\\") || match[2].includes("%")
      || match[2].split("/").some(part => !part || part.startsWith("."))) return;
    return extractionCategories.find(group => group.name === match[1] && (this.scopeHttp || group.type === "user"));
  }

  async readExtracted(path: string, scope: MemoryScopeRef): Promise<MemoryEntry | null> {
    const group = this.extractedCategory(path);
    const http = group && this.extractedHttp(scope);
    if (!group || !http) return null;
    const response = await http.request<Result<string> | null>(
      "GET", `api/v1/content/read?${params({ uri: path })}`, undefined, null,
    );
    const content = response?.result;
    return content?.trim() ? {
      name: path, description: "Memory extracted by OpenViking", type: group.type,
      content, ...scope, tags: [group.name, "openviking-reference"], created: "", updated: "",
    } : null;
  }

  async removeExtracted(path: string, scope: MemoryScopeRef): Promise<boolean> {
    if (!this.extractedCategory(path)) return false;
    const http = this.extractedHttp(scope);
    if (!http) return false;
    await http.request("DELETE", `api/v1/fs?${params({ uri: path, wait: "true" })}`, undefined, null);
    return true;
  }

  private async referencesForScope(query: string, options: MemoryQueryOptions, scope: MemoryScopeRef): Promise<MemorySearchResult[]> {
    const http = this.extractedHttp(scope)!;
    const allowed = extractionCategories.filter(group => (this.scopeHttp || group.type === "user")
      && (!options.types || options.types.includes(group.type)));
    const targets = await Promise.all(allowed.map(async group => {
      const root = `viking://~/memories/${group.name}`;
      return await this.exists(root, http) ? root : null;
    }));
    const available = targets.filter(target => target !== null);
    if (!available.length) return [];
    const limit = options.limit ?? 8;
    const hits = await this.find(query, available, limit, http);
    const results = await Promise.all(hits.slice(0, limit).map(async (hit, index): Promise<MemorySearchResult | null> => {
      const path = hit.uri?.replace(/^viking:\/\/user\/[^/]+\//, "viking://~/");
      if (!path || !available.some(target => path.startsWith(target + "/"))) return null;
      const entry = await this.readExtracted(path, scope);
      return entry && { entry, score: hit.score ?? 1 / (1 + index), snippet: entry.content.slice(0, 400) };
    }));
    return results.filter((result): result is MemorySearchResult => result !== null);
  }
}

export class OpenVikingTemporaryExtraction implements TemporaryExtractionEngine {
  constructor(private readonly http: MemoryHttp) {}

  private path(id: string): string { return `api/v1/sessions/${encodeURIComponent(id)}`; }

  async create(sessionId: string): Promise<void> {
    const existing = await this.http.request("GET", this.path(sessionId), undefined, null);
    if (existing !== null) return;
    await this.http.request("POST", "api/v1/sessions", { session_id: sessionId, memory_policy: {
      self: { enabled: true }, peer: { enabled: false }, working_memory: { enabled: false },
      memory_types: ["preferences", "events", "experiences"],
    } });
  }

  async append(sessionId: string, messages: readonly ExtractionMessage[]): Promise<void> {
    for (let offset = 0; offset < messages.length; offset += 100) {
      await this.http.request("POST", this.path(sessionId) + "/messages/batch", { messages: messages.slice(offset, offset + 100) });
    }
  }

  async commit(sessionId: string): Promise<string | undefined> {
    const response = await this.http.request<Result<{ task_id?: string; archived?: boolean }>>("POST", this.path(sessionId) + "/commit", { keep_recent_count: 0 });
    if (response.result.archived && !response.result.task_id) throw new Error("OpenViking archived messages without an extraction task ID");
    return response.result.task_id;
  }

  async messageCount(sessionId: string): Promise<number> {
    const response = await this.http.request<Result<{ message_count: number }>>("GET", this.path(sessionId));
    return response.result.message_count;
  }

  async committedTask(sessionId: string): Promise<string | undefined> {
    const query = params({ task_type: "session_commit", resource_id: sessionId, limit: "1" });
    const response = await this.http.request<Result<Array<{ task_id: string }>>>("GET", `api/v1/tasks?${query}`);
    return response.result[0]?.task_id;
  }

  async wait(taskId: string): Promise<void> {
    for (let poll = 0; poll < 120; poll++) {
      const response = await this.http.request<Result<{ status: string }>>("GET", `api/v1/tasks/${encodeURIComponent(taskId)}`);
      const status = response.result.status.toLowerCase();
      if (["completed", "succeeded", "success", "done"].includes(status)) return;
      if (["failed", "error", "cancelled", "canceled"].includes(status)) throw new Error(`OpenViking extraction ${status}`);
      await delay(1000);
    }
    throw new Error("OpenViking extraction is still pending");
  }

  async remove(sessionId: string): Promise<void> {
    await this.http.request("DELETE", this.path(sessionId), undefined, null);
    const remaining = await this.http.request("GET", this.path(sessionId), undefined, null);
    if (remaining !== null) throw new Error("Temporary OpenViking session still exists");
  }
}
