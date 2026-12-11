// ── Memory Domain ──

export type MemoryType = "user" | "feedback" | "project" | "reference";

/**
 * Where a memory applies. Reads widen from `session` to `global` so a run sees
 * its own scratch notes, then the agent's role knowledge, then project rules,
 * then cross-project user preferences.
 */
export type MemoryScope = "global" | "project" | "agent" | "session";

/** Narrower scopes win when two memories describe the same thing. */
export const MEMORY_SCOPE_PRIORITY: readonly MemoryScope[] = ["session", "agent", "project", "global"];

/** A concrete scope instance. `scopeId` is empty only for `global`. */
export interface MemoryScopeRef {
  scope: MemoryScope;
  scopeId: string;
}

export interface MemoryEntry {
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  scope: MemoryScope;
  /** Project path, agent id or session id. Empty string for `global`. */
  scopeId: string;
  tags: string[];
  created: string; // ISO 8601
  updated: string; // ISO 8601
}

/** Writes may omit scope metadata; stores normalise it to `global`/`[]`. */
export type MemoryEntryInput = Omit<MemoryEntry, "scope" | "scopeId" | "tags" | "created" | "updated">
  & Partial<Pick<MemoryEntry, "scope" | "scopeId" | "tags" | "created" | "updated">>;

export interface MemorySearchResult {
  entry: MemoryEntry;
  score: number;
  snippet: string;
}

export interface MemoryQueryOptions {
  /** Restrict to these scope instances. Omitted means every scope. */
  scopes?: readonly MemoryScopeRef[];
  types?: readonly MemoryType[];
  limit?: number;
}

export interface IMemoryStore {
  /** Get a single memory by name, optionally restricted to scopes. */
  get(name: string, options?: MemoryQueryOptions): Promise<MemoryEntry | null>;
  /** Save a memory (upsert) */
  set(entry: MemoryEntryInput): Promise<void>;
  /** Delete a memory by name, optionally restricted to scopes */
  delete(name: string, options?: MemoryQueryOptions): Promise<void>;
  /** List memories, optionally restricted to scopes and types */
  list(options?: MemoryQueryOptions): Promise<MemoryEntry[]>;
  /** Search memories by query */
  search(query: string, options?: MemoryQueryOptions): Promise<MemorySearchResult[]>;
  /** Generate context string from relevant memories */
  generateContext(
    query: string,
    maxTokens?: number,
    options?: MemoryQueryOptions,
  ): Promise<string>;
  /** Human-readable index of stored memories */
  getIndex(options?: MemoryQueryOptions): Promise<string>;
}
