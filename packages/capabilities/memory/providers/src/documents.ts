import { createHash } from "node:crypto";
import { MEMORY_SCOPE_PRIORITY, type MemoryAccess, type MemoryEntry, type MemoryEntryInput, type MemoryQueryOptions, type MemoryScopeRef, type MemorySearchResult } from "@agent/memory";

export interface MemoryDocuments {
  read(path: string): Promise<string | null>;
  write(path: string, markdown: string): Promise<void>;
  remove(path: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  searchSemantic?(query: string, prefixes: string[], limit: number): Promise<string[]>;
  search?(query: string, prefixes: string[], limit: number): Promise<string[]>;
  readExtracted?(name: string, scope: MemoryScopeRef): Promise<MemoryEntry | null>;
  removeExtracted?(name: string, scope: MemoryScopeRef): Promise<boolean>;
  searchReferences?(query: string, options: MemoryQueryOptions): Promise<MemorySearchResult[]>;
  expandQuery?(query: string): Promise<string[]>;
  rerank?(query: string, results: MemorySearchResult[]): Promise<MemorySearchResult[]>;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function directory(ref: MemoryScopeRef): string {
  return `${ref.scope}/${hash(ref.scopeId)}`;
}

function pathFor(name: string, ref: MemoryScopeRef): string {
  return `${directory(ref)}/${hash(name)}.md`;
}

function decode(markdown: string): MemoryEntry {
  const match = /^---\nagentroam: ([^\n]+)\n---\n([\s\S]*)$/.exec(markdown);
  if (!match) throw new Error("Invalid AgentRoam memory document");
  return { ...JSON.parse(match[1]), content: match[2] };
}

function encode(entry: MemoryEntry): string {
  const { content, ...metadata } = entry;
  return `---\nagentroam: ${JSON.stringify(metadata)}\n---\n${content}`;
}

const MANAGED_PATH = /^(?:global|project|agent|session)\/[a-f0-9]{64}\/[a-f0-9]{64}\.md$/;

export class DocumentMemory implements MemoryAccess {
  constructor(private readonly documents: MemoryDocuments) {}

  private async read(path: string): Promise<MemoryEntry | null> {
    const markdown = await this.documents.read(path);
    if (markdown === null) return null;
    const entry = decode(markdown);
    if (pathFor(entry.name, entry) !== path) throw new Error("Memory document does not match its storage location");
    return entry;
  }

  async get(name: string, options?: MemoryQueryOptions): Promise<MemoryEntry | null> {
    if (!options?.scopes) return (await this.list(options)).find(entry => entry.name === name) ?? null;
    const scopes = [...options.scopes].sort((a, b) => MEMORY_SCOPE_PRIORITY.indexOf(a.scope) - MEMORY_SCOPE_PRIORITY.indexOf(b.scope));
    for (const scope of scopes) {
      const entry = await this.documents.readExtracted?.(name, scope) ?? await this.read(pathFor(name, scope));
      if (entry && (!options.types || options.types.includes(entry.type))) return entry;
    }
    return null;
  }

  async set(input: MemoryEntryInput): Promise<void> {
    const now = new Date().toISOString();
    const scope = input.scope ?? "global";
    const scopeId = scope === "global" ? "" : input.scopeId;
    if (scopeId === undefined || (scope !== "global" && !scopeId)) throw new Error("Missing scope ID");
    const entry: MemoryEntry = { ...input, scope, scopeId, tags: input.tags ?? [], created: input.created ?? now, updated: input.updated ?? now };
    await this.documents.write(pathFor(entry.name, entry), encode(entry));
  }

  async delete(name: string, options?: MemoryQueryOptions): Promise<void> {
    if (options?.scopes?.length !== 1) throw new Error("Forgetting a memory requires its exact scope");
    const scope = options.scopes[0];
    if (await this.documents.removeExtracted?.(name, scope)) return;
    await this.documents.remove(pathFor(name, scope));
  }

  private async fetchEntries(paths: string[], options?: MemoryQueryOptions): Promise<MemoryEntry[]> {
    const eligible = paths.filter(path => MANAGED_PATH.test(path)
      && (!options?.scopes || options.scopes.some(ref => path.startsWith(directory(ref) + "/"))));
    const items = await Promise.all([...new Set(eligible)].map(path => this.read(path)));
    return items.filter((entry): entry is MemoryEntry => entry !== null && (!options?.types || options.types.includes(entry.type)));
  }

  async list(options?: MemoryQueryOptions): Promise<MemoryEntry[]> {
    const prefixes = options?.scopes?.map(directory) ?? [""];
    const paths = await Promise.all(prefixes.map(prefix => this.documents.list(prefix)));
    return (await this.fetchEntries(paths.flat(), options)).slice(0, options?.limit);
  }

  async search(query: string, options?: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    if (!query.trim() || options?.scopes?.length === 0) return [];
    const limit = options?.limit ?? 20;
    const expanded = await this.documents.expandQuery?.(query) ?? [];
    const lookup = (text: string) => this.searchCandidates(text, { ...options, limit });
    const primary = lookup(query);
    const alternatives = expanded.map(text => lookup(text).catch(() => []));
    const groups = await Promise.all([primary, ...alternatives]);
    let candidates = groups[0];
    if (alternatives.length) {
      const ranked = new Map<string, MemorySearchResult>();
      for (const matches of groups) {
        for (const [index, item] of matches.entries()) {
          const key = JSON.stringify([item.entry.type, item.entry.scope, item.entry.scopeId, item.entry.name]);
          ranked.set(key, { ...item, score: (ranked.get(key)?.score ?? 0) + 1 / (index + 1) });
        }
      }
      candidates = [...ranked.values()].sort((a, b) => b.score - a.score);
    }
    return (await this.documents.rerank?.(query, candidates) ?? candidates).slice(0, limit);
  }

  private async searchCandidates(query: string, options: MemoryQueryOptions & { limit: number }) {
    const [managed, references] = await Promise.all([
      this.searchManaged(query, options),
      this.documents.searchReferences?.(query, options) ?? [],
    ]);
    return [...managed, ...references];
  }

  private async searchManaged(query: string, options: MemoryQueryOptions & { limit: number }): Promise<MemorySearchResult[]> {
    if (this.documents.search) {
      const paths = await this.documents.search(query, options.scopes?.map(directory) ?? [""], options.limit);
      const entries = await this.fetchEntries(paths, options);
      return entries.slice(0, options.limit)
        .map((entry, index) => ({ entry, score: 1 / (index + 1), snippet: entry.content.slice(0, 400) }));
    }
    const terms = query.normalize("NFKC").toLowerCase().match(/[\p{Script=Han}]{1,2}|[\p{L}\p{N}_-]+/gu) ?? [];
    const [entries, semantic] = await Promise.all([
      this.list({ ...options, limit: undefined }),
      this.documents.searchSemantic?.(query, options.scopes?.map(directory) ?? [""], options.limit)
        .then(paths => this.fetchEntries(paths, options)) ?? [],
    ]);
    const lexical = entries.map(entry => {
      const corpus = [entry.name, entry.description, entry.content, ...entry.tags].join(" ").normalize("NFKC").toLowerCase();
      return { entry, score: terms.filter(term => corpus.includes(term)).length, snippet: entry.content.slice(0, 400) };
    }).filter(result => result.score > 0).sort((a, b) => b.score - a.score);
    const ranked = new Map<string, MemorySearchResult>();
    for (const matches of [lexical.map(({ entry }) => entry), semantic]) {
      for (const [rank, entry] of matches.entries()) {
        const key = pathFor(entry.name, entry);
        const previous = ranked.get(key)?.score ?? 0;
        ranked.set(key, { entry, score: previous + 1 / (rank + 1), snippet: entry.content.slice(0, 400) });
      }
    }
    return [...ranked.values()].sort((a, b) => b.score - a.score).slice(0, options.limit);
  }

  async generateContext(query: string, maxTokens = 1200, options?: MemoryQueryOptions): Promise<string> {
    return (await this.search(query, options)).map(({ entry }) => `- ${entry.name}: ${entry.content}`).join("\n").slice(0, maxTokens * 3);
  }

  async getIndex(options?: MemoryQueryOptions): Promise<string> {
    return (await this.list(options)).map(entry => `- ${entry.name}: ${entry.description}`).join("\n");
  }
}
