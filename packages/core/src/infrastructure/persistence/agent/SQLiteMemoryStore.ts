// ── SQLite Memory Store ──
import type {
  IMemoryStore,
  MemoryEntry,
  MemoryEntryInput,
  MemoryQueryOptions,
  MemoryScope,
  MemorySearchResult,
} from '../../../domain/memory/entities.js';
import { MEMORY_SCOPE_PRIORITY } from '../../../domain/memory/entities.js';
import { buildMemorySnippet, normalizeMemoryText, scoreMemoryEntry, tokenizeMemoryQuery } from '../../../domain/memory/scoring.js';
import { getDatabase } from '../sqlite/SQLiteDatabase.js';

const DEFAULT_SEARCH_LIMIT = 50;
const DEFAULT_CONTEXT_ENTRIES = 12;
const MAX_SNIPPET_CHARS = 600;
const CHARS_PER_TOKEN = 4;

interface MemoryRow {
  name: string;
  description: string;
  type: string;
  content: string;
  scope: string;
  scope_id: string;
  tags: string;
  created: string;
  updated: string;
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

function normalizeScope(value: unknown): MemoryScope {
  return MEMORY_SCOPE_PRIORITY.includes(value as MemoryScope) ? (value as MemoryScope) : "global";
}

function scopeRank(scope: MemoryScope): number {
  const index = MEMORY_SCOPE_PRIORITY.indexOf(scope);
  return index === -1 ? MEMORY_SCOPE_PRIORITY.length : index;
}

export class SQLiteMemoryStore implements IMemoryStore {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    getDatabase(baseDir);
  }

  async get(name: string, options?: MemoryQueryOptions): Promise<MemoryEntry | null> {
    const db = getDatabase(this.baseDir);
    const filter = this.scopeFilter(options);
    const rows = db.db
      .prepare(`SELECT * FROM memories WHERE name = ? ${filter.sql}`)
      .all(name, ...filter.params) as MemoryRow[];
    if (rows.length === 0) return null;
    const entries = rows.map((row) => this.rowToEntry(row));
    entries.sort((left, right) => scopeRank(left.scope) - scopeRank(right.scope));
    return entries[0] ?? null;
  }

  async set(entry: MemoryEntryInput): Promise<void> {
    const db = getDatabase(this.baseDir);
    const now = new Date().toISOString();
    const scope = normalizeScope(entry.scope);
    const scopeId = scope === "global" ? "" : (entry.scopeId ?? "");
    const tags = JSON.stringify(entry.tags ?? []);
    const created = entry.created ?? now;
    const updated = entry.updated ?? now;

    db.db.prepare(
      `INSERT INTO memories (name, description, type, content, scope, scope_id, tags, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, scope_id, name) DO UPDATE SET
         description = excluded.description,
         type = excluded.type,
         content = excluded.content,
         tags = excluded.tags,
         updated = excluded.updated`,
    ).run(entry.name, entry.description, entry.type, entry.content, scope, scopeId, tags, created, updated);
  }

  async delete(name: string, options?: MemoryQueryOptions): Promise<void> {
    const db = getDatabase(this.baseDir);
    const filter = this.scopeFilter(options);
    db.db.prepare(`DELETE FROM memories WHERE name = ? ${filter.sql}`).run(name, ...filter.params);
  }

  async list(options?: MemoryQueryOptions): Promise<MemoryEntry[]> {
    const db = getDatabase(this.baseDir);
    const filter = this.scopeFilter(options);
    const rows = db.db
      .prepare(`SELECT * FROM memories WHERE 1 = 1 ${filter.sql} ORDER BY scope ASC, name ASC`)
      .all(...filter.params) as MemoryRow[];
    return rows.map((row) => this.rowToEntry(row));
  }

  async search(query: string, options?: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    const normalizedQuery = normalizeMemoryText(query).trim();
    const tokens = tokenizeMemoryQuery(query);
    if (tokens.length === 0) return [];

    const candidates = await this.list(options);
    const results: MemorySearchResult[] = [];
    for (const entry of candidates) {
      const { score, matched } = scoreMemoryEntry(entry, tokens, normalizedQuery);
      if (score <= 0) continue;
      results.push({ entry, score, snippet: buildMemorySnippet(entry.content, matched) });
    }

    results.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      // Ties prefer the narrower scope so a session note beats a global one.
      return scopeRank(left.entry.scope) - scopeRank(right.entry.scope);
    });
    const limit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
    return results.slice(0, Math.max(0, limit));
  }

  async generateContext(
    query: string,
    maxTokens = 2000,
    options?: MemoryQueryOptions,
  ): Promise<string> {
    const results = await this.search(query, {
      ...options,
      limit: options?.limit ?? DEFAULT_CONTEXT_ENTRIES,
    });
    if (results.length === 0) return "";

    const budget = Math.max(200, maxTokens * CHARS_PER_TOKEN);
    const lines: string[] = [];
    let used = 0;

    for (const { entry, snippet } of results) {
      const body = (snippet || entry.description).slice(0, MAX_SNIPPET_CHARS);
      const line = `- [${entry.scope}] ${entry.name}: ${entry.description}${body ? `\n  ${body}` : ""}`;
      if (used + line.length > budget) break;
      lines.push(line);
      used += line.length;
    }

    return lines.join("\n");
  }

  async getIndex(options?: MemoryQueryOptions): Promise<string> {
    const entries = await this.list(options);
    return entries
      .map((entry) => `- [${entry.scope}] ${entry.name}: ${entry.description}`)
      .join("\n");
  }

  /**
   * `undefined` means "every scope"; an explicit empty list means "no scope is
   * visible", so a caller can never widen access by passing an empty array.
   */
  private scopeFilter(options?: MemoryQueryOptions): { sql: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options?.scopes !== undefined) {
      const scopes = options.scopes;
      if (scopes.length === 0) return { sql: "AND 0", params: [] };
      clauses.push(`(${scopes.map(() => "(scope = ? AND scope_id = ?)").join(" OR ")})`);
      for (const ref of scopes) params.push(ref.scope, ref.scopeId);
    }
    if (options?.types !== undefined && options.types.length > 0) {
      clauses.push(`type IN (${options.types.map(() => "?").join(", ")})`);
      params.push(...options.types);
    }

    return { sql: clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "", params };
  }

  private rowToEntry(row: MemoryRow): MemoryEntry {
    return {
      name: row.name,
      description: row.description,
      type: row.type as MemoryEntry["type"],
      content: row.content,
      scope: normalizeScope(row.scope),
      scopeId: row.scope_id ?? "",
      tags: parseTags(row.tags),
      created: row.created,
      updated: row.updated,
    };
  }
}
