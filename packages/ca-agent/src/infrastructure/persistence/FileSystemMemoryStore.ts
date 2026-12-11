import type {
  IMemoryStore,
  MemoryEntry,
  MemoryEntryInput,
  MemoryQueryOptions,
  MemorySearchResult,
} from '@agent/core';
import { buildMemorySnippet, normalizeMemoryText, scoreMemoryEntry, tokenizeMemoryQuery } from '@agent/core';
import { readFile, writeFile, readdir, unlink, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";

const MEMORY_INDEX = "MEMORY.md";

/**
 * Markdown-backed memory. The directory itself is the scope boundary, so every
 * entry it holds is treated as global; callers that pass explicit scopes are
 * honoured only when `global` is among them.
 */
export class FileSystemMemoryStore implements IMemoryStore {
  private readonly memoryDir: string;

  constructor(baseDir: string) {
    this.memoryDir = join(baseDir, "memory");
  }

  private async ensureDir(): Promise<void> {
    try {
      await mkdir(this.memoryDir, { recursive: true });
    } catch {
      // already exists
    }
  }

  async get(name: string, options?: MemoryQueryOptions): Promise<MemoryEntry | null> {
    if (!this.scopeVisible(options)) return null;
    const filePath = join(this.memoryDir, `${name}.md`);
    try {
      const content = await readFile(filePath, "utf-8");
      return this.parseMemoryFile(name, content);
    } catch {
      return null;
    }
  }

  async set(entry: MemoryEntryInput): Promise<void> {
    await this.ensureDir();
    const filePath = join(this.memoryDir, `${entry.name}.md`);
    const content = this.formatMemoryFile(entry);
    await writeFile(filePath, content, "utf-8");
    await this.updateIndex(entry);
  }

  async delete(name: string, options?: MemoryQueryOptions): Promise<void> {
    if (!this.scopeVisible(options)) return;
    const filePath = join(this.memoryDir, `${name}.md`);
    try {
      await unlink(filePath);
    } catch {
      // file doesn't exist
    }
    await this.removeFromIndex(name);
  }

  async list(options?: MemoryQueryOptions): Promise<MemoryEntry[]> {
    if (!this.scopeVisible(options)) return [];
    await this.ensureDir();
    const entries: MemoryEntry[] = [];

    try {
      const files = await readdir(this.memoryDir);
      for (const file of files) {
        if (file === MEMORY_INDEX || !file.endsWith(".md")) continue;
        const name = basename(file, ".md");
        const entry = await this.get(name);
        if (entry) entries.push(entry);
      }
    } catch {
      // directory doesn't exist
    }

    return entries;
  }

  async search(query: string, options?: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    const normalizedQuery = normalizeMemoryText(query).trim();
    const tokens = tokenizeMemoryQuery(query);
    if (tokens.length === 0) return [];

    const all = await this.list(options);
    const results: MemorySearchResult[] = [];
    for (const entry of all) {
      const { score, matched } = scoreMemoryEntry(entry, tokens, normalizedQuery);
      if (score <= 0) continue;
      results.push({ entry, score, snippet: buildMemorySnippet(entry.content, matched) });
    }
    return results.sort((left, right) => right.score - left.score);
  }

  async generateContext(
    query: string,
    maxTokens = 2000,
    options?: MemoryQueryOptions,
  ): Promise<string> {
    const results = (await this.search(query, options)).slice(0, 5);
    if (results.length === 0) return "";

    const parts: string[] = [];
    let charCount = 0;
    const charBudget = maxTokens * 4;

    for (const result of results) {
      const text = `[${result.entry.type}] ${result.entry.name}: ${result.entry.description}\n${result.entry.content}`;
      if (charCount + text.length > charBudget) break;
      parts.push(text);
      charCount += text.length;
    }

    return parts.join("\n\n");
  }

  async getIndex(options?: MemoryQueryOptions): Promise<string> {
    if (!this.scopeVisible(options)) return "";
    const indexPath = join(this.memoryDir, MEMORY_INDEX);
    try {
      return await readFile(indexPath, "utf-8");
    } catch {
      return "";
    }
  }

  /** `undefined` scopes means "no restriction"; an empty list hides everything. */
  private scopeVisible(options?: MemoryQueryOptions): boolean {
    if (options?.scopes === undefined) return true;
    return options.scopes.some((ref) => ref.scope === "global");
  }

  private parseMemoryFile(name: string, content: string): MemoryEntry {
    const lines = content.split("\n");
    let description = "";
    let type: MemoryEntry["type"] = "user";
    let scope: MemoryEntry["scope"] = "global";
    let scopeId = "";
    let tags: string[] = [];
    let memoryContent = content;

    // Parse frontmatter
    if (lines[0]?.trim() === "---") {
      let i = 1;
      const fmLines: string[] = [];
      for (; i < lines.length; i++) {
        if (lines[i].trim() === "---") break;
        fmLines.push(lines[i]);
      }

      for (const line of fmLines) {
        const colonIdx = line.indexOf(":");
        if (colonIdx === -1) continue;
        const key = line.slice(0, colonIdx).trim().toLowerCase();
        const value = line.slice(colonIdx + 1).trim();

        switch (key) {
          case "description":
            description = value;
            break;
          case "type":
            if (["user", "feedback", "project", "reference"].includes(value)) {
              type = value as MemoryEntry["type"];
            }
            break;
          case "scope":
            if (["global", "project", "agent", "session"].includes(value)) {
              scope = value as MemoryEntry["scope"];
            }
            break;
          case "scopeid":
            scopeId = value;
            break;
          case "tags":
            tags = value.replace(/^\[|\]$/g, "").split(",").map((tag) => tag.trim()).filter(Boolean);
            break;
        }
      }

      memoryContent = lines.slice(i + 1).join("\n").trim();
    }

    const now = new Date().toISOString();
    return {
      name,
      description,
      type,
      content: memoryContent,
      scope,
      scopeId,
      tags,
      created: now,
      updated: now,
    };
  }

  private formatMemoryFile(entry: MemoryEntryInput): string {
    const now = new Date().toISOString();
    return [
      "---",
      `name: ${entry.name}`,
      `description: ${entry.description}`,
      `type: ${entry.type}`,
      `scope: ${entry.scope ?? "global"}`,
      `scopeId: ${entry.scopeId ?? ""}`,
      `tags: [${(entry.tags ?? []).join(", ")}]`,
      `created: ${entry.created ?? now}`,
      `updated: ${entry.updated ?? now}`,
      "---",
      "",
      entry.content,
    ].join("\n");
  }

  private async updateIndex(entry: MemoryEntryInput): Promise<void> {
    await this.ensureDir();
    const indexPath = join(this.memoryDir, MEMORY_INDEX);
    let index = "";
    try {
      index = await readFile(indexPath, "utf-8");
    } catch {
      // no index yet
    }

    const link = `- [${entry.name}](${entry.name}.md) — ${entry.description}`;
    if (index.includes(`${entry.name}.md`)) {
      // Update existing line
      const lines = index.split("\n");
      const newLines = lines.map((l) =>
        l.includes(`${entry.name}.md`) ? link : l,
      );
      await writeFile(indexPath, newLines.join("\n"), "utf-8");
    } else {
      await writeFile(indexPath, (index + link + "\n").trimStart(), "utf-8");
    }
  }

  private async removeFromIndex(name: string): Promise<void> {
    const indexPath = join(this.memoryDir, MEMORY_INDEX);
    try {
      const index = await readFile(indexPath, "utf-8");
      const lines = index.split("\n");
      const newLines = lines.filter((l) => !l.includes(`${name}.md`));
      await writeFile(indexPath, newLines.join("\n"), "utf-8");
    } catch {
      // no index
    }
  }
}
