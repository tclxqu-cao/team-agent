import { basename, win32 } from "node:path";
import { RuntimeSessionError, type AgentRuntimeAdapter, type AgentWorkspace, type ImportedAgentWorkspaceRepository, type UnifiedSessionSummary, type WorkspacePage, type WorkspaceSessionQuery } from "../../types.js";
import { decodeOffsetCursor, normalizeAgentWorkspacePath, paginateByOffset, workspacePageSize } from "../../workspace/workspace-pagination.js";
import type { WorkspaceCatalog, WorkspaceSessionPolicy, WorkspaceSessionPolicyContext } from "../../workspace/workspace-session-policy.js";

const CODEX_NATIVE_CURSOR_PREFIX = "codex-native:";
const CODEX_CATALOG_CURSOR_PREFIX = "codex-catalog:";
export const CODEX_RECENT_WORKSPACE_ID = "codex:recent";

export interface SessionCatalog {
  byWorkspace: Map<string, UnifiedSessionSummary[]>;
  watermark: string | null;
}

type CodexCursor =
  | { kind: "native"; value: string }
  | { kind: "catalog"; value: string };

function encodeCodexCursor(kind: CodexCursor["kind"], value: string): string {
  const prefix = kind === "native" ? CODEX_NATIVE_CURSOR_PREFIX : CODEX_CATALOG_CURSOR_PREFIX;
  return `${prefix}${Buffer.from(value, "utf8").toString("base64url")}`;
}

function decodeTaggedCodexCursor(cursor: string, prefix: string): string {
  const encoded = cursor.slice(prefix.length);
  const value = Buffer.from(encoded, "base64url").toString("utf8");
  if (!encoded || !value || Buffer.from(value, "utf8").toString("base64url") !== encoded) {
    throw new RuntimeSessionError("Invalid Codex workspace cursor", "INVALID_SESSION_ID");
  }
  return value;
}

function decodeCodexCursor(cursor?: string | null): CodexCursor | null {
  if (!cursor) return null;
  if (cursor.startsWith(CODEX_NATIVE_CURSOR_PREFIX)) {
    return { kind: "native", value: decodeTaggedCodexCursor(cursor, CODEX_NATIVE_CURSOR_PREFIX) };
  }
  if (cursor.startsWith(CODEX_CATALOG_CURSOR_PREFIX)) {
    return { kind: "catalog", value: decodeTaggedCodexCursor(cursor, CODEX_CATALOG_CURSOR_PREFIX) };
  }
  try {
    decodeOffsetCursor(cursor);
    return { kind: "catalog", value: cursor };
  } catch {
    return { kind: "native", value: cursor };
  }
}

function paginateCodexCatalog<T>(
  data: readonly T[],
  query: WorkspaceSessionQuery,
  watermark: string | null,
): WorkspacePage<T> {
  const cursor = decodeCodexCursor(query.cursor);
  if (cursor?.kind === "native") {
    throw new RuntimeSessionError("Native Codex cursor cannot page the classified catalog", "INVALID_SESSION_ID");
  }
  const page = paginateByOffset(data, { ...query, cursor: cursor?.value ?? null }, watermark);
  return {
    ...page,
    nextCursor: page.nextCursor ? encodeCodexCursor("catalog", page.nextCursor) : null,
  };
}

function wrapCodexNativePage<T>(page: WorkspacePage<T>): WorkspacePage<T> {
  return {
    ...page,
    nextCursor: page.nextCursor ? encodeCodexCursor("native", page.nextCursor) : null,
  };
}

function mergeSessionRows(
  fresh: readonly UnifiedSessionSummary[],
  existing: readonly UnifiedSessionSummary[],
  workspaceId: string,
  append = false,
): UnifiedSessionSummary[] {
  const normalizedFresh = fresh.map((session) => ({ ...session, projectId: workspaceId }));
  const freshById = new Map(normalizedFresh.map((session) => [session.id, session]));
  if (append) {
    const existingIds = new Set(existing.map((session) => session.id));
    return [
      ...existing.map((session) => freshById.get(session.id) ?? session),
      ...normalizedFresh.filter((session) => !existingIds.has(session.id)),
    ];
  }
  return [
    ...normalizedFresh,
    ...existing.filter((session) => !freshById.has(session.id)),
  ];
}

function codexWorkspaceClassificationKey(
  workspaces: readonly AgentWorkspace[],
  platform: NodeJS.Platform,
): string {
  return JSON.stringify(workspaces.map((workspace) => ({
    workspaceId: workspace.workspaceId,
    source: workspace.source,
    roots: workspace.roots.map((root) => normalizeAgentWorkspacePath(root, platform)).sort(),
  })).sort((left, right) => left.workspaceId.localeCompare(right.workspaceId)));
}

function deduplicateNativeWorkspacesByRoots(
  workspaces: readonly AgentWorkspace[],
  platform: NodeJS.Platform,
): {
  data: AgentWorkspace[];
  aliases: Map<string, string>;
  mergedNativePaths: Map<string, string>;
} {
  const data: AgentWorkspace[] = [];
  const groups = new Map<string, { index: number; members: AgentWorkspace[] }>();

  for (const workspace of workspaces) {
    const roots = workspace.roots.flatMap((root) => {
      try {
        return root.trim() ? [normalizeAgentWorkspacePath(root, platform)] : [];
      } catch {
        return [];
      }
    }).sort();
    if (workspace.source !== "native" || roots.length === 0) {
      data.push(workspace);
      continue;
    }
    const key = JSON.stringify(roots);
    const group = groups.get(key);
    if (group) {
      group.members.push(workspace);
      continue;
    }
    groups.set(key, { index: data.length, members: [workspace] });
    data.push(workspace);
  }

  const aliases = new Map<string, string>();
  const mergedNativePaths = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.members.length < 2) continue;
    const canonical = [...group.members].sort((left, right) => (
      (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "")
      || left.order - right.order
      || left.workspaceId.localeCompare(right.workspaceId)
    ))[0]!;
    data[group.index] = canonical;
    for (const member of group.members) {
      if (member.workspaceId !== canonical.workspaceId) aliases.set(member.workspaceId, canonical.workspaceId);
    }
    if (canonical.roots.length === 1) {
      mergedNativePaths.set(canonical.workspaceId, normalizeAgentWorkspacePath(canonical.roots[0]!, platform));
    }
  }
  return { data, aliases, mergedNativePaths };
}

export function classifyCodexSessions(
  sessions: readonly UnifiedSessionSummary[],
  workspaces: readonly AgentWorkspace[],
  platform: NodeJS.Platform = process.platform,
  workspaceAliases: ReadonlyMap<string, string> = new Map(),
): SessionCatalog {
  const candidates = workspaces.filter((workspace) => workspace.workspaceId !== CODEX_RECENT_WORKSPACE_ID);
  const byId = new Map(candidates.map((workspace) => [workspace.workspaceId, workspace]));
  const roots = candidates.flatMap((workspace) => workspace.roots.flatMap((root) => {
    if (!root.trim()) return [];
    try {
      return [{ workspaceId: workspace.workspaceId, path: normalizeAgentWorkspacePath(root, platform) }];
    } catch {
      return [];
    }
  })).sort((left, right) => right.path.length - left.path.length);
  const byWorkspace = new Map<string, UnifiedSessionSummary[]>(
    workspaces.map((workspace) => [workspace.workspaceId, []]),
  );
  const seen = new Set<string>();
  for (const session of sessions) {
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    const aliasedProjectId = session.projectId ? workspaceAliases.get(session.projectId) : undefined;
    let workspaceId = aliasedProjectId && byId.has(aliasedProjectId)
      ? aliasedProjectId
      : session.projectId && byId.has(session.projectId) ? session.projectId : undefined;
    if (!workspaceId && session.cwd.trim()) {
      try {
        const cwd = normalizeAgentWorkspacePath(session.cwd, platform);
        workspaceId = roots.find((root) => pathContains(root.path, cwd, platform))?.workspaceId;
      } catch {
        // Invalid historical paths remain available through the recent workspace.
      }
    }
    workspaceId ??= CODEX_RECENT_WORKSPACE_ID;
    const target = byWorkspace.get(workspaceId) ?? byWorkspace.get(CODEX_RECENT_WORKSPACE_ID);
    target?.push({ ...session, projectId: workspaceId });
  }
  return {
    byWorkspace,
    watermark: sessions[0]?.updated ?? null,
  };
}

function pathContains(root: string, cwd: string, platform: NodeJS.Platform): boolean {
  if (root === cwd) return true;
  const separator = platform === "win32" ? "\\" : "/";
  return cwd.startsWith(`${root}${separator}`);
}

export function createCodexWorkspaceSessionPolicy(context: WorkspaceSessionPolicyContext): WorkspaceSessionPolicy {
  return new CodexWorkspaceSessions(
    context.platform,
    context.importedWorkspaces,
    context.getWorkspaceCatalog,
    context.loadWorkspaces,
    context.dropSessionPages,
  );
}

class CodexWorkspaceSessions implements WorkspaceSessionPolicy {
  private codexSessionCatalog: SessionCatalog | null = null;
  private codexSessionCatalogRequest: Promise<SessionCatalog> | null = null;
  private readonly codexDirectSessions = new Map<string, UnifiedSessionSummary[]>();
  private readonly codexWorkspaceRootAliases = new Map<string, Set<string>>();
  private codexSessionCatalogGeneration = 0;
  private codexWorkspaceClassification: string | null = null;

  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly importedWorkspaces: ImportedAgentWorkspaceRepository | undefined,
    private readonly getWorkspaceCatalog: () => WorkspaceCatalog | undefined,
    private readonly loadWorkspaces: () => Promise<unknown>,
    private readonly dropSessionPages: () => void,
  ) {}

  normalizeNative(workspaces: AgentWorkspace[]) {
    return deduplicateNativeWorkspacesByRoots(workspaces, this.platform);
  }

  decorate(workspaces: AgentWorkspace[]): AgentWorkspace[] {
    return [{
      agentType: "codex",
      workspaceId: CODEX_RECENT_WORKSPACE_ID,
      name: "最近",
      roots: [],
      order: -1,
      source: "derived",
      canCreateSession: false,
    }, ...workspaces];
  }

  workspaceCatalogChanged(previous: WorkspaceCatalog | undefined, catalog: WorkspaceCatalog): void {
    const classification = codexWorkspaceClassificationKey(catalog.data, this.platform);
    const previousClassification = previous
      ? codexWorkspaceClassificationKey(previous.data, this.platform)
      : this.codexWorkspaceClassification;
    if (previousClassification !== null && previousClassification !== classification) {
      this.dropSessionPages();
      this.invalidate();
    }
    this.codexWorkspaceClassification = classification;
    this.rememberRoots(catalog.data);
  }

  reconcileHead(workspaceId: string, query: WorkspaceSessionQuery, page: WorkspacePage<UnifiedSessionSummary>): WorkspacePage<UnifiedSessionSummary> {
    // Supplemental discovery can finish before the native-only head reaches the cache.
    const catalog = this.codexSessionCatalog;
    const rows = catalog?.byWorkspace.get(workspaceId);
    return !query.cursor && catalog && rows ? paginateCodexCatalog(rows, query, catalog.watermark) : page;
  }

  invalidate(): void {
    this.codexSessionCatalogGeneration += 1;
    this.codexSessionCatalog = null;
    this.codexSessionCatalogRequest = null;
    this.codexDirectSessions.clear();
  }

  rememberRoots(workspaces: readonly AgentWorkspace[]): void {
    for (const workspace of workspaces) {
      if (workspace.agentType !== "codex" || workspace.source !== "native") continue;
      const roots = this.codexWorkspaceRootAliases.get(workspace.workspaceId) ?? new Set<string>();
      for (const root of this.importedWorkspaces?.listWorkspaceRootAliases?.("codex", workspace.workspaceId) ?? []) {
        try {
          roots.add(normalizeAgentWorkspacePath(root, this.platform));
        } catch {
          // Ignore invalid persisted roots; they cannot classify sessions safely.
        }
      }
      for (const root of workspace.roots) {
        try {
          const normalized = normalizeAgentWorkspacePath(root, this.platform);
          roots.add(normalized);
          this.importedWorkspaces?.saveWorkspaceRootAlias?.("codex", workspace.workspaceId, normalized);
        } catch {
          // Ignore invalid native roots; they cannot classify sessions safely.
        }
      }
      this.codexWorkspaceRootAliases.set(workspace.workspaceId, roots);
    }
  }

  private codexSessionClassificationWorkspaces(
    workspaces: readonly AgentWorkspace[],
  ): AgentWorkspace[] {
    return workspaces.map((workspace) => {
      if (workspace.agentType !== "codex" || workspace.source !== "native") return workspace;
      const roots = this.codexWorkspaceRootAliases.get(workspace.workspaceId);
      if (!roots?.size) return workspace;
      return { ...workspace, roots: [...new Set([...workspace.roots, ...roots])] };
    });
  }

  async list(
    adapter: AgentRuntimeAdapter,
    workspaceId: string,
    query: WorkspaceSessionQuery,
    isCurrent: () => boolean,
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    if (!this.getWorkspaceCatalog()) {
      await this.loadWorkspaces();
    }
    const workspace = this.getWorkspaceCatalog()?.data.find(
      (candidate) => candidate.workspaceId === workspaceId,
    );
    if (!workspace) {
      throw new RuntimeSessionError(`Codex workspace not found: ${workspaceId}`, "SESSION_NOT_FOUND");
    }

    const cursor = decodeCodexCursor(query.cursor);
    if (workspace.source === "native" && cursor?.kind !== "catalog") {
      const mergedPath = this.getWorkspaceCatalog()?.mergedNativePaths?.get(workspaceId);
      const direct = mergedPath && adapter.listWorkspaceSessionsByPath
        ? await adapter.listWorkspaceSessionsByPath(mergedPath, {
          ...query,
          cursor: cursor?.value ?? null,
          limit: workspacePageSize(query.limit),
        })
        : await adapter.listWorkspaceSessions!(workspaceId, {
          ...query,
          cursor: cursor?.value ?? null,
          limit: workspacePageSize(query.limit),
        });
      const canonicalDirect = {
        ...direct,
        data: direct.data.map((session) => ({ ...session, projectId: workspaceId })),
      };
      if (!isCurrent()) return wrapCodexNativePage(canonicalDirect);
      this.rememberCodexDirectSessions(workspaceId, canonicalDirect.data, Boolean(query.cursor));
      if (!query.cursor && this.codexSessionCatalog) {
        const sessions = this.codexSessionCatalog.byWorkspace.get(workspaceId) ?? [];
        return paginateCodexCatalog(sessions, query, this.codexSessionCatalog.watermark);
      }
      void this.getCodexSessionCatalog(adapter, false).catch(() => undefined);
      return { ...wrapCodexNativePage(canonicalDirect), refreshing: true };
    }

    const refresh = query.refresh === true && !query.cursor;
    const catalog = await this.getCodexSessionCatalog(adapter, refresh);
    const sessions = catalog.byWorkspace.get(workspaceId);
    if (!sessions) {
      throw new RuntimeSessionError(`Codex workspace not found: ${workspaceId}`, "SESSION_NOT_FOUND");
    }
    return paginateCodexCatalog(sessions, query, catalog.watermark);
  }

  private rememberCodexDirectSessions(
    workspaceId: string,
    sessions: readonly UnifiedSessionSummary[],
    append: boolean,
  ): void {
    const merged = mergeSessionRows(
      sessions,
      this.codexDirectSessions.get(workspaceId) ?? [],
      workspaceId,
      append,
    );
    this.codexDirectSessions.set(workspaceId, merged);
    if (!this.codexSessionCatalog?.byWorkspace.has(workspaceId)) return;
    const catalogRows = this.codexSessionCatalog.byWorkspace.get(workspaceId) ?? [];
    this.codexSessionCatalog.byWorkspace.set(workspaceId, mergeSessionRows(merged, catalogRows, workspaceId));
    const newest = this.codexSessionCatalog.byWorkspace.get(workspaceId)?.[0]?.updated;
    if (newest && (!this.codexSessionCatalog.watermark || newest > this.codexSessionCatalog.watermark)) {
      this.codexSessionCatalog.watermark = newest;
    }
  }

  private async getCodexSessionCatalog(
    adapter: AgentRuntimeAdapter,
    refresh: boolean,
  ): Promise<SessionCatalog> {
    if (refresh) this.invalidate();
    if (!refresh && this.codexSessionCatalog) return this.codexSessionCatalog;
    if (!refresh && this.codexSessionCatalogRequest) return this.codexSessionCatalogRequest;
    const generation = this.codexSessionCatalogGeneration;
    const request = this.loadCodexSessionCatalog(adapter);
    this.codexSessionCatalogRequest = request;
    try {
      const catalog = await request;
      if (generation !== this.codexSessionCatalogGeneration) {
        return this.getCodexSessionCatalog(adapter, false);
      }
      this.codexSessionCatalog = catalog;
      this.dropSessionPages();
      return catalog;
    } finally {
      if (this.codexSessionCatalogRequest === request) this.codexSessionCatalogRequest = null;
    }
  }

  private async loadCodexSessionCatalog(adapter: AgentRuntimeAdapter): Promise<SessionCatalog> {
    if (!this.getWorkspaceCatalog()) {
      await this.loadWorkspaces();
    }
    const workspaces = this.getWorkspaceCatalog()?.data;
    if (!workspaces) {
      throw new RuntimeSessionError("Codex workspace catalog is unavailable", "RUNTIME_UNAVAILABLE");
    }
    const discovered = await adapter.discoverSessions();
    const aliases = this.getWorkspaceCatalog()?.aliases;
    const catalog = classifyCodexSessions(
      discovered,
      this.codexSessionClassificationWorkspaces(workspaces),
      this.platform,
      aliases,
    );
    for (const [workspaceId, direct] of this.codexDirectSessions) {
      const existing = catalog.byWorkspace.get(workspaceId);
      if (!existing) continue;
      catalog.byWorkspace.set(workspaceId, mergeSessionRows(direct, existing, workspaceId));
      const newest = catalog.byWorkspace.get(workspaceId)?.[0]?.updated;
      if (newest && (!catalog.watermark || newest > catalog.watermark)) catalog.watermark = newest;
    }
    return catalog;
  }

}
