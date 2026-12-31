import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  MEMORY_SCOPE_PRIORITY,
  type MemoryAccess, type MemoryEntry, type MemoryEntryInput, type MemoryQueryOptions,
  type MemoryScope, type MemoryScopeRef, type MemorySearchResult, type MemoryType,
} from "@agent/memory";
import { MemoryHttp } from "./http.js";

const META_PREFIX = "agentroam-meta:";

interface StoredMeta {
  name: string;
  type: MemoryType;
  scope: MemoryScope;
  scopeId: string;
  created: string;
  updated: string;
}

interface ParsedDoc {
  path: string;
  name: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

interface EntryRecord {
  entry: MemoryEntry;
  path: string;
  isPending: boolean;
}

export interface WikiIngestModel {
  url: string;
  model: string;
  key?: string;
}

interface IngestPlan {
  action: "create" | "update" | "skip";
  pagePath: string;
  title: string;
  summary: string;
  tags: string[];
  body: string;
}

interface ContextCandidate {
  path: string;
  title: string;
  summary: string;
  content: string;
}

function textList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(item => String(item)).filter(Boolean);
  return typeof value === "string" ? value.split(",").map(part => part.trim()).filter(Boolean) : [];
}

function encodeMeta(meta: StoredMeta): string {
  return META_PREFIX + Buffer.from(JSON.stringify(meta), "utf8").toString("base64url");
}

function decodeMeta(sources: string[]): StoredMeta | null {
  for (const source of sources) {
    if (!source.startsWith(META_PREFIX)) continue;
    try {
      const parsed = JSON.parse(Buffer.from(source.slice(META_PREFIX.length), "base64url").toString("utf8")) as Partial<StoredMeta>;
      if (typeof parsed?.name === "string" && parsed.name
        && (parsed.type === "user" || parsed.type === "feedback" || parsed.type === "project" || parsed.type === "reference")
        && (parsed.scope === "global" || parsed.scope === "project" || parsed.scope === "agent" || parsed.scope === "session")
        && typeof parsed.scopeId === "string") {
        return {
          name: parsed.name, type: parsed.type, scope: parsed.scope, scopeId: parsed.scopeId,
          created: typeof parsed.created === "string" ? parsed.created : "",
          updated: typeof parsed.updated === "string" ? parsed.updated : "",
        };
      }
    } catch { /* Ignore malformed marker on unrelated files. */ }
  }
  return null;
}

function stripSourcesSection(body: string): string {
  return body.replace(/\r?\n##\s+Sources\b[\s\S]*$/i, "").trim();
}

function matchesScope(entry: MemoryEntry, ref: MemoryScopeRef): boolean {
  return entry.scope === ref.scope && entry.scopeId === ref.scopeId;
}

function priority(entry: MemoryEntry): number {
  const index = MEMORY_SCOPE_PRIORITY.indexOf(entry.scope);
  return index === -1 ? MEMORY_SCOPE_PRIORITY.length : index;
}

function safeSegment(text: string): string {
  const cleaned = text.normalize("NFC").trim().toLowerCase().replace(/[^\p{L}\p{N}-]+/gu, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "project").slice(0, 48);
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function validModelPagePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const p = value.trim().replace(/\\/g, "/");
  if (!p.endsWith(".md") || p.startsWith("_") || p.startsWith(".") || p.includes("..")) return false;
  return /^(projects|concepts|synthesis|references|skills)\//.test(p);
}

async function requestIngestPlan(
  model: WikiIngestModel,
  input: { draft: { title: string; content: string }; defaultPath: string; candidatePages: ContextCandidate[] },
): Promise<Partial<IngestPlan> | null> {
  const endpoint = model.url.replace(/\/+$/, "");
  const system = [
    "You are the ingestion pass of an Obsidian wiki. Distill a captured draft into durable declarative knowledge.",
    "Prefer updating an existing candidate page when it covers the same subject and still-valid details can be merged; otherwise create a new page.",
    "Choose skip only when an existing page already states the exact same rule or decision.",
    "Do not copy chat quotes. Write clean Markdown prose with [[wikilinks]] where relevant and end body with a '## Sources' section.",
    'Return only JSON: {"action":"create|update|skip","pagePath":"...","title":"...","summary":"...","tags":["..."],"body":"..."}.',
    "For action='update' pagePath must be one of candidatePages paths.",
  ].join(" ");
  const response = await fetch(endpoint.endsWith("/chat/completions") ? endpoint : endpoint + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(model.key ? { Authorization: `Bearer ${model.key}` } : {}) },
    signal: AbortSignal.timeout(90_000),
    redirect: "error",
    body: JSON.stringify({
      model: model.model,
      messages: [{ role: "system", content: system }, { role: "user", content: JSON.stringify(input) }],
    }),
  });
  if (!response.ok) return null;
  const result = await response.json() as { choices?: { message?: { content?: string } }[] };
  const raw = result.choices?.[0]?.message?.content;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const text = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
  try { return JSON.parse(text) as IngestPlan; } catch { return null; }
}

/**
 * Unified MemoryAccess backed by upstream obsidian-wiki capabilities, persisting
 * through the $wiki-capture -> $wiki-ingest pipeline in the background queue.
 */
export class WikiMemory implements MemoryAccess {
  constructor(
    private readonly http: MemoryHttp,
    private readonly model?: WikiIngestModel,
    private readonly pathPrefix = "",
  ) {}

  private async readRecords(): Promise<EntryRecord[]> {
    const result = await this.http.request<{ items?: ParsedDoc[]; pending?: ParsedDoc[] }>("GET", "v1/agentroam/memory-pages");
    const out: EntryRecord[] = [];
    const seenNames = new Set<string>();
    const readOne = (doc: ParsedDoc, isPending: boolean) => {
      const meta = decodeMeta(textList(doc.frontmatter?.sources));
      if (!meta) return;
      const dedupKey = `${meta.scope}\0${meta.scopeId}\0${meta.name}`;
      if (seenNames.has(dedupKey)) return;
      seenNames.add(dedupKey);
      out.push({
        path: doc.path,
        isPending,
        entry: {
          ...meta,
          description: (typeof doc.frontmatter.summary === "string" && doc.frontmatter.summary.trim()) || meta.name,
          content: stripSourcesSection(doc.body),
          tags: textList(doc.frontmatter.tags),
        },
      });
    };
    for (const doc of result?.items ?? []) readOne(doc, false);
    for (const doc of result?.pending ?? []) readOne(doc, true);
    return out;
  }

  async get(name: string, options?: MemoryQueryOptions): Promise<MemoryEntry | null> {
    const all = await this.readRecords();
    const matches = all.map(item => item.entry).filter(entry => entry.name === name)
      .filter(entry => !options?.scopes || options.scopes.some(ref => matchesScope(entry, ref)))
      .filter(entry => !options?.types || options.types.includes(entry.type))
      .sort((a, b) => priority(a) - priority(b));
    return matches[0] ?? null;
  }

  async set(input: MemoryEntryInput): Promise<void> {
    const now = new Date().toISOString();
    const scope: MemoryScope = input.scope ?? "global";
    const scopeId = scope === "global" ? "" : (input.scopeId ?? "");
    if (scope !== "global" && !scopeId) throw new Error("Missing scope ID");
    const meta: StoredMeta = {
      name: input.name, type: input.type, scope, scopeId,
      created: input.created || now, updated: input.updated || now,
    };
    const baseTags = Array.from(new Set([...(input.tags ?? []), "auto-extracted"]));

    // Step 1 ($wiki-capture): stage a raw capture under _raw/ through upstream write_page.
    const cap = await this.http.request<{ path: string }>("POST", "v1/agentroam/capture", {
      title: input.name, content: input.content, summary: input.description,
      tags: baseTags, sources: [encodeMeta(meta)],
    });
    const rawPath = cap.path;

    // Step 2 ($wiki-ingest): gather guard, cache and candidate page context.
    const ctx = await this.http.request<{ pages?: ContextCandidate[] }>("POST", "v1/agentroam/ingest-context", {
      path: rawPath, query: `${input.description}\n${input.content}`, limit: 5,
      path_prefix: this.pathPrefix,
      project_hint: scope === "project" ? basename(scopeId) : "",
    });
    const candidates = ctx?.pages ?? [];
    const ownRecord = (await this.readRecords()).find(r => r.entry.name === input.name && matchesScope(r.entry, meta));
    const folder = scope === "project" ? `projects/${safeSegment(scopeId.split("/").filter(Boolean).pop() || "project")}` : "concepts";
    const defaultPath = ownRecord && !ownRecord.isPending
      ? ownRecord.path
      : `${folder}/${safeSegment(input.name)}-${hashOf(input.name).slice(0, 6)}.md`;

    let plan: Partial<IngestPlan> | null = null;
    if (this.model?.url && this.model?.model) {
      try {
        plan = await requestIngestPlan(this.model, {
          draft: { title: input.description, content: input.content },
          defaultPath,
          candidatePages: candidates,
        });
      } catch { plan = null; }
    }

    let action: "create" | "update" | "skip" = ownRecord && !ownRecord.isPending ? "update" : "create";
    let pagePath = defaultPath;
    if (plan?.action === "skip" && typeof plan.pagePath === "string" && candidates.some(c => c.path === plan.pagePath)) {
      action = "skip";
      pagePath = plan.pagePath;
    } else if (plan?.action === "update" && typeof plan.pagePath === "string" && candidates.some(c => c.path === plan.pagePath)) {
      action = "update";
      pagePath = plan.pagePath;
    } else if (validModelPagePath(plan?.pagePath) && action === "create") {
      pagePath = (plan.pagePath as string).trim().replace(/\\/g, "/");
    }

    const bodyContent = typeof plan?.body === "string" && plan.body.trim() ? plan.body : input.content;
    await this.http.request("POST", "v1/agentroam/ingest-commit", {
      rawPath, action, pagePath,
      title: typeof plan?.title === "string" && plan.title.trim() ? plan.title.trim() : input.description || input.name,
      summary: typeof plan?.summary === "string" && plan.summary.trim() ? plan.summary.trim() : input.description,
      tags: Array.from(new Set([...baseTags, ...textList(plan?.tags).slice(0, 8)])),
      bodyContent,
      meta,
    });
  }

  async delete(name: string, options?: MemoryQueryOptions): Promise<void> {
    if (options?.scopes?.length !== 1) throw new Error("Forgetting a memory requires its exact scope");
    const scope = options.scopes[0];
    const found = (await this.readRecords()).find(({ entry }) => entry.name === name && matchesScope(entry, scope));
    if (!found) return;
    if (found.isPending || found.path.startsWith("_raw/")) {
      await this.http.request("POST", "v1/agentroam/raw-remove", { name: found.path.split("/").pop() }, null);
    } else {
      await this.http.request("POST", "v1/agentroam/page-remove", { path: found.path }, null);
    }
  }

  async list(options?: MemoryQueryOptions): Promise<MemoryEntry[]> {
    const entries = (await this.readRecords()).map(item => item.entry)
      .filter(entry => !options?.scopes || options.scopes.some(ref => matchesScope(entry, ref)))
      .filter(entry => !options?.types || options.types.includes(entry.type));
    return entries.slice(0, options?.limit);
  }

  async search(query: string, options?: MemoryQueryOptions): Promise<MemorySearchResult[]> {
    if (!query.trim() || options?.scopes?.length === 0) return [];
    const limit = options?.limit ?? 20;
    const project = options?.scopes?.find(scope => scope.scope === "project");
    const result = await this.http.request<{ candidates?: Array<Record<string, unknown> & { page?: unknown; title?: unknown; summary?: unknown; score?: unknown; frontmatter?: Record<string, unknown>; body?: unknown }> }>(
      "POST", "v1/agentroam/recall",
      { query, limit: Math.max(limit, 12), path_prefix: this.pathPrefix, project_hint: project ? basename(project.scopeId) : "" },
    );
    const out: MemorySearchResult[] = [];
    for (const candidate of result?.candidates ?? []) {
      const page = typeof candidate.page === "string" ? candidate.page : "";
      if (!page) continue;
      const fm = candidate.frontmatter ?? {};
      const meta = decodeMeta(textList(fm.sources));
      if (meta) {
        const body = typeof candidate.body === "string" ? stripSourcesSection(candidate.body) : "";
        const entry: MemoryEntry = {
          ...meta,
          description: (typeof fm.summary === "string" && fm.summary.trim()) || meta.name,
          content: body || (typeof candidate.summary === "string" ? candidate.summary : ""),
          tags: textList(fm.tags),
        };
        if (options?.scopes && !options.scopes.some(ref => matchesScope(entry, ref))) continue;
        if (options?.types && !options.types.includes(entry.type)) continue;
        out.push({ entry, score: typeof candidate.score === "number" ? candidate.score : 1, snippet: entry.content.slice(0, 400) });
      } else {
        if (options?.types && !options.types.includes("reference")) continue;
        const summary = typeof candidate.summary === "string" ? candidate.summary : "";
        const title = typeof candidate.title === "string" ? candidate.title : "";
        const entry: MemoryEntry = {
          name: page, description: title || summary || page, content: summary || title || page,
          type: "reference", scope: "global", scopeId: "",
          tags: ["wiki-reference"], created: "", updated: "",
        };
        out.push({ entry, score: typeof candidate.score === "number" ? candidate.score : 1, snippet: summary });
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  async generateContext(query: string, maxTokens = 1200, options?: MemoryQueryOptions): Promise<string> {
    const items = await this.search(query, { ...options, limit: options?.limit ?? 12 });
    return items.map(({ entry }) => {
      const label = entry.tags.includes("wiki-reference") ? "Wiki" : entry.scope;
      return `- ${entry.name} [${label}]: ${entry.content}`;
    }).join("\n").slice(0, maxTokens * 3);
  }

  async getIndex(options?: MemoryQueryOptions): Promise<string> {
    return (await this.list(options)).map(entry => `- ${entry.name}: ${entry.description}`).join("\n");
  }
}
