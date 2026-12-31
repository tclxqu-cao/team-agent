import type { MemoryAccess, MemoryEntry, MemoryEntryInput, MemoryQueryOptions, MemoryScopeRef, MemorySearchResult } from "../domain/memory.js";
import { MEMORY_SCOPE_PRIORITY } from "../domain/memory.js";

export type MemoryEngine = "openviking" | "keyword" | "wiki";

export interface MemorySources {
  primary: MemoryEngine;
  recall: readonly MemoryEngine[];
}

export class MemoryService implements MemoryAccess {
  constructor(
    private readonly sources: MemorySources,
    private readonly providers: Partial<Record<MemoryEngine, MemoryAccess>>,
  ) {}

  private provider(engine: MemoryEngine): MemoryAccess {
    const provider = this.providers[engine];
    if (!provider) throw new Error(`Memory engine is unavailable: ${engine}`);
    return provider;
  }

  private readOrder(): MemoryEngine[] {
    return [...new Set([this.sources.primary, ...this.sources.recall])];
  }

  private async locate(name: string, options?: MemoryQueryOptions) {
    for (const engine of this.readOrder()) {
      // A source outage must fail a mutation instead of redirecting it.
      const entry = await this.provider(engine).get(name, options);
      if (entry) return { engine, entry };
    }
    return null;
  }

  async get(name: string, options?: MemoryQueryOptions): Promise<MemoryEntry | null> {
    const entries = await this.readAcross(provider => provider.get(name, options));
    return entries.filter((entry): entry is MemoryEntry => entry !== null)
      .sort((a, b) => MEMORY_SCOPE_PRIORITY.indexOf(a.scope) - MEMORY_SCOPE_PRIORITY.indexOf(b.scope))[0] ?? null;
  }

  async set(input: MemoryEntryInput): Promise<void> {
    const scopes: MemoryScopeRef[] = [{ scope: input.scope ?? "global", scopeId: input.scopeId ?? "" }];
    const existing = await this.locate(input.name, { scopes });
    await this.provider(existing?.engine ?? this.sources.primary).set(input);
  }

  async delete(name: string, options?: MemoryQueryOptions): Promise<void> {
    if (options?.scopes?.length !== 1) throw new Error("Forgetting a memory requires its exact scope");
    const existing = await this.locate(name, options);
    if (existing) await this.provider(existing.engine).delete(name, options);
  }

  async list(options?: MemoryQueryOptions): Promise<MemoryEntry[]> {
    return this.unique(await this.readAcross(provider => provider.list(options)).then(groups => groups.flat()))
      .slice(0, options?.limit);
  }

  async search(query: string, options?: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    if (!query.trim()) return [];
    const results = await this.readAcross(provider => provider.search(query, options));
    // Provider scores use incompatible scales. Use rank within each provider.
    const ranked = results.flatMap(group => group.map((result, rank) => ({ ...result, score: 1 / (1 + rank) })))
      .sort((a, b) => b.score - a.score);
    const entries = this.unique(ranked.map(result => result.entry));
    const byEntry = new Map(ranked.map(result => [result.entry, result]));
    return entries.slice(0, options?.limit ?? 20).map(entry => byEntry.get(entry)!);
  }

  async generateContext(query: string, maxTokens = 1200, options?: MemoryQueryOptions): Promise<string> {
    const items = await this.search(query, options);
    return items.map(({ entry }) => {
      const label = entry.tags.includes("wiki-reference") ? "Wiki" : entry.scope;
      return `- ${entry.name} [${label}]: ${entry.content}`;
    }).join("\n").slice(0, maxTokens * 3);
  }

  async getIndex(options?: MemoryQueryOptions): Promise<string> {
    return (await this.list(options)).map(entry => `- ${entry.name}: ${entry.description}`).join("\n");
  }

  private async readAcross<T>(operation: (provider: MemoryAccess) => Promise<T>): Promise<T[]> {
    const results = await Promise.allSettled(this.readOrder().map(async engine => operation(this.provider(engine))));
    const successful = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    if (!successful.length) throw new AggregateError(
      results.flatMap(result => result.status === "rejected" ? [result.reason] : []),
      "No configured memory engine could serve the query",
    );
    return successful;
  }

  private unique(entries: MemoryEntry[]): MemoryEntry[] {
    const result = new Map<string, MemoryEntry>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.scope, entry.scopeId, entry.name]);
      const previous = result.get(key);
      if (!previous || entry.updated > previous.updated) result.set(key, entry);
    }
    return [...result.values()];
  }
}
