import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  MEMORY_SCOPE_PRIORITY,
  type ExtractionMessage, type MemoryAccess, type MemoryEntry, type MemoryEntryInput, type MemoryQueryOptions,
  type MemoryScope, type MemoryScopeRef, type MemorySearchResult, type MemoryType, type TemporaryExtractionEngine,
} from "@agent/memory";
import { MemoryHttp, params } from "./http.js";

interface Result<T> {
  result: T;
  has_more?: boolean;
}

type Hit = { uri?: string; score?: number };

const NATIVE_CATEGORY_TYPES: Record<string, MemoryType> = {
  preferences: "user",
  events: "project",
  experiences: "reference",
};
const TYPE_TO_CATEGORY: Record<MemoryType, string> = {
  user: "preferences",
  feedback: "preferences",
  project: "events",
  reference: "experiences",
};
const MEMORIES_ROOT = "viking://~/memories";

export function scopedOpenVikingHttp(endpoint: string, key: string, scope?: MemoryScopeRef) {
  const user = scope && scope.scope !== "global"
    ? `scope-${createHash("sha256").update(JSON.stringify([scope.scope, scope.scopeId])).digest("hex").slice(0, 32)}`
    : "owner";
  return new MemoryHttp(endpoint, { "X-API-Key": key, "X-OpenViking-Account": "agentroam", "X-OpenViking-User": user });
}

function normalizeRel(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  const canonical = uri.replace(/^viking:\/\/user\/[^/]+\//, "viking://~/");
  const prefix = MEMORIES_ROOT + "/";
  if (!canonical.startsWith(prefix)) return undefined;
  const rel = canonical.slice(prefix.length);
  const parts = rel.split("/");
  if (parts.length < 2 || !(parts[0] in NATIVE_CATEGORY_TYPES)) return undefined;
  if (!rel.endsWith(".md") || rel.includes("\\") || rel.includes("%")) return undefined;
  // Exclude OpenViking L0/L1 sidecars such as .abstract.md / .overview.md and hidden files.
  if (parts.some(part => !part || part.startsWith(".") || part === "..")) return undefined;
  return rel;
}

function categoryType(rel: string): MemoryType {
  return NATIVE_CATEGORY_TYPES[rel.split("/")[0]] ?? "reference";
}

function slugifyAscii(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "memory";
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

function slugFor(name: string): string {
  return /[a-z0-9]/i.test(name) ? slugifyAscii(name) : `m-${hashOf(name)}`;
}

function candidateRels(name: string): string[] {
  const direct = normalizeRel(name.startsWith("viking://") ? name : `${MEMORIES_ROOT}/${name}`);
  if (direct) return [direct];
  const base = slugFor(name);
  return Object.keys(NATIVE_CATEGORY_TYPES).map(cat => `${cat}/${base}.md`);
}

function scopePriority(entry: MemoryEntry): number {
  const i = MEMORY_SCOPE_PRIORITY.indexOf(entry.scope);
  return i === -1 ? MEMORY_SCOPE_PRIORITY.length : i;
}

function makeEntry(rel: string, content: string, scope: MemoryScopeRef): MemoryEntry {
  const lines = content.split("\n").map(l => l.trim()).filter(Boolean);
  const first = (lines[0] || rel).replace(/^#+\s*/, "").slice(0, 120);
  return {
    name: rel,
    description: first || rel,
    content: content.trim(),
    type: categoryType(rel),
    scope: scope.scope,
    scopeId: scope.scopeId,
    tags: [rel.split("/")[0]],
    created: "",
    updated: "",
  };
}

/**
 * Unified MemoryAccess backed directly by OpenViking's native memory tree and
 * native search/find retrieval (L0/L1 summaries + vectors), with OpenViking's own
 * per-user isolation for scopes. Session extraction uses OpenVikingTemporaryExtraction.
 */
export class OpenVikingMemory implements MemoryAccess {
  constructor(
    private readonly http: MemoryHttp,
    private readonly scopeHttp?: (scope: MemoryScopeRef) => MemoryHttp,
  ) {}

  private clientFor(scope: MemoryScopeRef): MemoryHttp | undefined {
    if (this.scopeHttp) return this.scopeHttp(scope);
    if (scope.scope === "global" && scope.scopeId === "") return this.http;
    return undefined;
  }

  private defaultScopes(options?: MemoryQueryOptions): readonly MemoryScopeRef[] {
    return options?.scopes?.length ? options.scopes : [{ scope: "global", scopeId: "" }];
  }

  private async exists(uri: string, http: MemoryHttp): Promise<boolean> {
    return (await http.request("GET", `api/v1/fs/stat?${params({ uri })}`, undefined, null)) !== null;
  }

  private async readRel(rel: string, http: MemoryHttp, scope: MemoryScopeRef): Promise<MemoryEntry | null> {
    const res = await http.request<Result<string> | null>(
      "GET", `api/v1/content/read?${params({ uri: `${MEMORIES_ROOT}/${rel}` })}`, undefined, null,
    ).catch(() => null);
    const content = res?.result;
    return typeof content === "string" && content.trim() ? makeEntry(rel, content, scope) : null;
  }

  private async listScope(scope: MemoryScopeRef): Promise<MemoryEntry[]> {
    const http = this.clientFor(scope);
    if (!http) return [];
    const rels = new Set<string>();
    for (let offset = 0; ; ) {
      const page = await http.request<Result<Hit[]> | null>(
        "GET", `api/v1/fs/tree?${params({ uri: MEMORIES_ROOT, offset: String(offset), limit: "100", level_limit: "4" })}`, undefined, null,
      );
      if (!page) break;
      for (const hit of page.result ?? []) {
        const rel = normalizeRel(hit?.uri);
        if (rel) rels.add(rel);
      }
      if (!page.has_more || !page.result?.length) break;
      offset += page.result.length;
    }
    const list = [...rels];
    const entries: MemoryEntry[] = [];
    for (let i = 0; i < list.length; i += 8) {
      const batch = await Promise.all(list.slice(i, i + 8).map(rel => this.readRel(rel, http, scope)));
      for (const e of batch) if (e) entries.push(e);
    }
    return entries;
  }

  async get(name: string, options?: MemoryQueryOptions): Promise<MemoryEntry | null> {
    const scopes = [...this.defaultScopes(options)].sort((a, b) => {
      const pa = MEMORY_SCOPE_PRIORITY.indexOf(a.scope), pb = MEMORY_SCOPE_PRIORITY.indexOf(b.scope);
      return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
    });
    const rels = candidateRels(name);
    for (const scope of scopes) {
      const http = this.clientFor(scope);
      if (!http) continue;
      for (const rel of rels) {
        const entry = await this.readRel(rel, http, scope);
        if (entry && (!options?.types || options.types.includes(entry.type))) return entry;
      }
    }
    if (rels.length) return null;
    const entries = (await this.list({ ...options, limit: undefined })).filter(e => e.name === name || `${MEMORIES_ROOT}/${e.name}` === name);
    return entries.sort((a, b) => scopePriority(a) - scopePriority(b))[0] ?? null;
  }

  async set(input: MemoryEntryInput): Promise<void> {
    const scope: MemoryScope = input.scope ?? "global";
    const scopeId = scope === "global" ? "" : (input.scopeId ?? "");
    if (scope !== "global" && !scopeId) throw new Error("Missing scope ID");
    const http = this.clientFor({ scope, scopeId });
    if (!http) throw new Error("OpenViking scoped client is required for project or agent memories");
    const category = TYPE_TO_CATEGORY[input.type] ?? "preferences";
    const rel = candidateRels(input.name).find(r => r.startsWith(category + "/")) ?? `${category}/${slugFor(input.name)}.md`;
    const uri = `${MEMORIES_ROOT}/${rel}`;
    const parent = uri.slice(0, uri.lastIndexOf("/"));
    if (!await this.exists(parent, http)) {
      try { await http.request("POST", "api/v1/fs/mkdir", { uri: parent }); }
      catch (error) { if (!await this.exists(parent, http)) throw error; }
    }
    // Native default processing mode is semantic_and_vectors (L0/L1 summary + vectors).
    await http.request("POST", "api/v1/content/write", {
      uri, mode: "replace", content: input.content, wait: true,
    });
  }

  async delete(name: string, options?: MemoryQueryOptions): Promise<void> {
    if (options?.scopes?.length !== 1) throw new Error("Forgetting a memory requires its exact scope");
    const scope = options.scopes[0];
    const http = this.clientFor(scope);
    if (!http) return;
    const rel = normalizeRel(name.startsWith("viking://") ? name : `${MEMORIES_ROOT}/${name}`);
    if (!rel) return;
    await http.request("DELETE", `api/v1/fs?${params({ uri: `${MEMORIES_ROOT}/${rel}`, wait: "true" })}`, undefined, null);
  }

  async list(options?: MemoryQueryOptions): Promise<MemoryEntry[]> {
    const groups = await Promise.all(this.defaultScopes(options).map(scope => this.listScope(scope)));
    return groups.flat()
      .filter(e => !options?.types || options.types.includes(e.type))
      .sort((a, b) => scopePriority(a) - scopePriority(b))
      .slice(0, options?.limit);
  }

  async search(query: string, options?: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    if (!query.trim() || options?.scopes?.length === 0) return [];
    const limit = options?.limit ?? 20;
    const scopes = this.defaultScopes(options);
    const groups = await Promise.all(scopes.map(async scope => {
      const http = this.clientFor(scope);
      if (!http) return [] as MemorySearchResult[];
      const cats = Object.keys(NATIVE_CATEGORY_TYPES).filter(c => !options?.types || options.types.includes(NATIVE_CATEGORY_TYPES[c]));
      const roots = (await Promise.all(cats.map(async c => await this.exists(`${MEMORIES_ROOT}/${c}`, http) ? `${MEMORIES_ROOT}/${c}` : null)))
        .filter((r): r is string => Boolean(r));
      if (!roots.length) return [];
      const { result } = await http.request<Result<{ memories?: Hit[]; resources?: Hit[] }>>(
        "POST", "api/v1/search/find", { query, limit: Math.max(limit, 8), target_uri: roots },
      );
      const hits = result?.memories ?? [];
      const top = hits.slice(0, Math.max(limit, 8));
      const out: MemorySearchResult[] = [];
      for (const hit of top) {
        const rel = normalizeRel(hit?.uri);
        if (!rel) continue;
        const e = await this.readRel(rel, http, scope);
        if (e) out.push({ entry: e, score: typeof hit.score === "number" ? hit.score : 1, snippet: e.content.slice(0, 400) });
      }
      return out;
    }));
    return groups.flat().sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async generateContext(query: string, maxTokens = 1200, options?: MemoryQueryOptions): Promise<string> {
    const items = await this.search(query, { ...options, limit: options?.limit ?? 12 });
    return items.map(({ entry }) => `- ${entry.name} [${entry.scope}]: ${entry.content}`).join("\n").slice(0, maxTokens * 3);
  }

  async getIndex(options?: MemoryQueryOptions): Promise<string> {
    return (await this.list(options)).map(entry => `- ${entry.name}: ${entry.description}`).join("\n");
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
