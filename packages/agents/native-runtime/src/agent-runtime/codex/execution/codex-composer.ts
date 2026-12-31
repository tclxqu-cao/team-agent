import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import type { CodexAppServerClient } from "../transport/codex-app-server-client.js";
import type { NativeComposerCatalog } from "../../types.js";
import { ComposerPredictions, PREDICTION_PROMPT, PREDICTION_TIMEOUT_MS } from "../../execution/composer-predictions.js";

const CATALOG_TIMEOUT_MS = 5_000;

interface CodexSkill {
  name: string;
  description: string;
  path: string;
  enabled?: boolean;
  interface?: { displayName?: string };
}

export async function listCodexSkills(client: Pick<CodexAppServerClient, "request">, cwd: string): Promise<CodexSkill[]> {
  const response = await client.request<{ data?: Array<{ skills?: CodexSkill[] }> }>("skills/list", {
    cwds: cwd ? [cwd] : [],
    forceReload: false,
  }, CATALOG_TIMEOUT_MS);
  return (response.data ?? []).flatMap(entry => entry.skills ?? []).filter(skill =>
    skill.enabled !== false && typeof skill.name === "string" && typeof skill.path === "string");
}

export async function loadCodexComposerCatalog(
  client: Pick<CodexAppServerClient, "request">,
  cwd: string,
  fileQuery?: string,
): Promise<NativeComposerCatalog> {
  if (fileQuery === undefined) {
    const skills = await listCodexSkills(client, cwd);
    return { skills: skills.map(({ name, description, interface: ui }) => {
      const displayName = typeof ui?.displayName === "string" ? ui.displayName.trim() : "";
      return { name, description, ...(displayName ? { displayName } : {}) };
    }), files: [] };
  }
  return { skills: [], files: await workspaceReferences(cwd, fileQuery) };
}

const REFERENCE_LIMIT = 24;
const SEARCH_ENTRY_LIMIT = 25_000;
const SEARCH_TIME_MS = 700;
const LARGE_DIRECTORIES = new Set([".git", "node_modules", ".next"]);

async function workspaceEntries(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => (entry.isFile() || entry.isDirectory() || entry.isSymbolicLink())
    && !/[\r\n]/.test(entry.name)).sort((left, right) =>
      Number(left.name.startsWith(".")) - Number(right.name.startsWith("."))
      || left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
}

function referenceMatch(path: string, query: string): number {
  const candidate = path.replace(/\/$/, "").toLowerCase();
  const name = candidate.split("/").at(-1) ?? candidate;
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (candidate.includes(query)) return 3;
  let cursor = 0;
  for (const char of candidate) if (char === query[cursor]) cursor++;
  return cursor === query.length ? 4 : Infinity;
}

/** File references are local workspace paths; opening the picker needs no
 * running Codex app server and never reads file contents. */
export async function workspaceReferences(cwd: string, fileQuery: string): Promise<string[]> {
  if (!cwd) return [];
  const query = fileQuery.trim().replaceAll("\\", "/");
  if (isAbsolute(query) || win32.isAbsolute(query) || query.split("/").includes("..")) return [];
  const root = await realpath(cwd).catch(() => null);
  if (!root) return [];

  // A typed directory prefix browses that directory directly, including paths
  // that would be skipped during a broad search of the workspace.
  let directory = root;
  let prefix = "";
  let term = query;
  const slash = query.lastIndexOf("/");
  if (slash >= 0) {
    const requested = query.slice(0, slash + 1);
    const resolved = await realpath(join(root, requested)).catch(() => null);
    if (resolved) {
      const rel = relative(root, resolved);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return [];
      directory = resolved;
      prefix = requested;
      term = query.slice(slash + 1);
    }
  }

  const entries = await workspaceEntries(directory);
  const reference = (name: string, isDirectory: boolean) => prefix + name + (isDirectory ? "/" : "");
  if (!term) return entries.slice(0, REFERENCE_LIMIT).map(entry => reference(entry.name, entry.isDirectory()));

  const matches: Array<{ path: string; score: number }> = [];
  const pending: Array<{ directory: string; prefix: string; entries?: typeof entries }> = [{ directory, prefix, entries }];
  const started = Date.now();
  let visitedEntries = 0;
  for (let index = 0; index < pending.length && visitedEntries < SEARCH_ENTRY_LIMIT && Date.now() - started < SEARCH_TIME_MS; index++) {
    const current = pending[index];
    const children = current.entries ?? await workspaceEntries(current.directory);
    visitedEntries += children.length;
    for (const entry of children) {
      const path = current.prefix + entry.name + (entry.isDirectory() ? "/" : "");
      const score = referenceMatch(path, term.toLowerCase());
      if (Number.isFinite(score)) matches.push({ path, score });
      if (entry.isDirectory() && !LARGE_DIRECTORIES.has(entry.name) && (!entry.name.startsWith(".") || term.startsWith("."))) {
        pending.push({ directory: join(current.directory, entry.name), prefix: path, entries: undefined });
      }
    }
  }
  return matches.sort((left, right) => left.score - right.score
    || left.path.length - right.path.length || left.path.localeCompare(right.path))
    .slice(0, REFERENCE_LIMIT).map(match => match.path);
}

type ReviewTarget = { type: "uncommittedChanges" } | { type: "baseBranch"; branch: string } | { type: "custom"; instructions: string };

export function parseCodexReviewTarget(input: string): ReviewTarget | null {
  const command = /^\/review(?:\s+([\s\S]+))?$/i.exec(input.trim());
  if (!command) return null;
  const argument = command[1]?.trim();
  if (!argument) return { type: "uncommittedChanges" };
  const base = /^--base\s+(\S+)$/.exec(argument);
  return base ? { type: "baseBranch", branch: base[1] } : { type: "custom", instructions: argument };
}

export class CodexComposerPredictions {
  private readonly recent = new ComposerPredictions();
  private unsupported = false;

  constructor(private readonly client: Pick<CodexAppServerClient, "request" | "onExit">) {
    client.onExit(() => {
      this.recent.reset();
      this.unsupported = false;
    });
  }

  completed(threadId: string, turnId: string): void {
    this.recent.completed(threadId, turnId, () => this.collect(threadId, turnId));
  }

  clear(threadId: string): void {
    this.recent.clear(threadId);
  }

  async request(threadId: string, turnId: string): Promise<string | null> {
    return this.unsupported ? null : this.recent.request(threadId, turnId);
  }

  private async collect(threadId: string, turnId: string): Promise<string | null> {
    // Desktop uses a non-mutating sample. thread/prediction/request is a stub
    // even on servers which advertise it in their experimental schema.
    try {
      const result = await this.client.request<{ sourceTurnId: string; text: string | null }>("thread/sample", {
        threadId,
        expectedTurnId: turnId,
        prompt: PREDICTION_PROMPT,
        threadSource: "composer_predictions",
        turnTrigger: "composer_predictions",
        disableMcp: true,
        interruptOnCancel: true,
        effort: "low",
      }, PREDICTION_TIMEOUT_MS);
      return result.sourceTurnId === turnId ? result.text : null;
    } catch (error) {
      if (error instanceof Error && /not implemented|method not found|unknown method/i.test(error.message)) {
        this.unsupported = true;
      }
      return null;
    }
  }
}
