import { createHash } from "node:crypto";
import { basename } from "node:path";
import { MAX_PAGE_SIZE, normalizeAgentWorkspacePath, paginateByOffset, workspacePageSize } from "./workspace-pagination.js";
import type { WorkspaceCatalog, WorkspaceSessionPolicy } from "./workspace-session-policy.js";
import type {
  AgentRuntimeAdapter,
  AgentType,
  AgentWorkspace,
  ImportedAgentWorkspace,
  ImportedAgentWorkspaceRepository,
  ImportAgentWorkspaceResult,
  UnifiedSessionSummary,
  WorkspacePage,
  WorkspaceQuery,
  WorkspaceSessionQuery,
} from "../types.js";
import { RuntimeSessionError } from "../types.js";

export { decodeOffsetCursor, encodeOffsetCursor, normalizeAgentWorkspacePath, paginateByOffset, workspacePageSize } from "./workspace-pagination.js";

export function importedWorkspaceId(agentType: AgentType, normalizedPath: string): string {
  const digest = createHash("sha256")
    .update(`${agentType}\0${normalizedPath}`)
    .digest("base64url")
    .slice(0, 24);
  return `imported:${digest}`;
}

function importedWorkspaceToDomain(
  workspace: ImportedAgentWorkspace,
  order: number,
): AgentWorkspace {
  return {
    agentType: workspace.agentType,
    workspaceId: workspace.workspaceId,
    name: workspace.name,
    roots: [workspace.normalizedPath],
    order,
    updatedAt: new Date(workspace.createdAt).toISOString(),
    source: "imported",
  };
}

/** Application service that keeps workspace discovery isolated per Agent. */
export class AgentWorkspaceIndexService {
  private readonly adapters = new Map<AgentType, AgentRuntimeAdapter>();
  private readonly workspaceCache = new Map<AgentType, WorkspaceCatalog>();
  private readonly workspaceRequests = new Map<AgentType, Promise<WorkspaceCatalog>>();
  private readonly sessionCache = new Map<string, WorkspacePage<UnifiedSessionSummary>>();
  private readonly sessionRequestVersions = new Map<string, number>();
  private readonly sessionRequests = new Map<string, Promise<WorkspacePage<UnifiedSessionSummary>>>();

  private readonly workspacePolicies = new Map<AgentType, WorkspaceSessionPolicy>();

  constructor(
    adapters: readonly AgentRuntimeAdapter[],
    private readonly importedWorkspaces?: ImportedAgentWorkspaceRepository,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    for (const adapter of adapters) this.adapters.set(adapter.agentType, adapter);
    for (const [agentType, adapter] of this.adapters) {
      const policy = adapter.createWorkspaceSessionPolicy?.({
        platform,
        importedWorkspaces,
        getWorkspaceCatalog: () => this.workspaceCache.get(agentType),
        loadWorkspaces: () => this.listWorkspaces(agentType, { limit: MAX_PAGE_SIZE }),
        dropSessionPages: () => this.deleteSessionCacheEntries(agentType),
      });
      if (policy) this.workspacePolicies.set(agentType, policy);
    }
  }

  async listWorkspaces(
    agentType: AgentType,
    query: WorkspaceQuery = {},
  ): Promise<WorkspacePage<AgentWorkspace>> {
    const adapter = this.requireWorkspaceAdapter(agentType);
    if (!query.refresh) {
      const cached = this.workspaceCache.get(agentType);
      if (cached) return { ...paginateByOffset(cached.data, query, cached.watermark), stale: cached.stale };
      const pending = this.workspaceRequests.get(agentType);
      if (pending) {
        const catalog = await pending;
        return { ...paginateByOffset(catalog.data, query, catalog.watermark), stale: catalog.stale };
      }
    }
    const request = this.loadWorkspaceCatalog(adapter, query);
    this.workspaceRequests.set(agentType, request);
    try {
      const previous = this.workspaceCache.get(agentType);
      const catalog = await request;
      this.workspaceCache.set(agentType, catalog);
      this.workspacePolicies.get(agentType)?.workspaceCatalogChanged(previous, catalog);
      return { ...paginateByOffset(catalog.data, query, catalog.watermark), stale: catalog.stale };
    } catch (error) {
      const cached = this.workspaceCache.get(agentType);
      if (cached) return { ...paginateByOffset(cached.data, query, cached.watermark), stale: true };
      throw error;
    } finally {
      if (this.workspaceRequests.get(agentType) === request) {
        this.workspaceRequests.delete(agentType);
      }
    }
  }

  async importWorkspace(
    agentType: AgentType,
    path: string,
    name?: string,
  ): Promise<ImportAgentWorkspaceResult> {
    const adapter = this.requireWorkspaceAdapter(agentType);
    if (!this.importedWorkspaces) {
      if (adapter.importWorkspace) {
        const result = await adapter.importWorkspace(path, name);
        this.invalidate(agentType);
        return result;
      }
      throw new RuntimeSessionError(
        `Runtime does not support workspace imports: ${agentType}`,
        "OPERATION_NOT_SUPPORTED",
      );
    }
    if (agentType === "customer-agent") {
      throw new RuntimeSessionError(
        "Customer Agent workspaces use the project repository",
        "OPERATION_NOT_SUPPORTED",
      );
    }
    const normalizedPath = normalizeAgentWorkspacePath(path, this.platform);
    const cached = this.workspaceCache.get(agentType)?.data.find((workspace) => workspace.roots.some(
      (root) => normalizeAgentWorkspacePath(root, this.platform) === normalizedPath,
    ));
    if (cached) return { workspace: cached, existing: true };
    const persisted = this.importedWorkspaces.findByPath(agentType, normalizedPath);

    try {
      const catalog = await this.loadWorkspaceCatalog(adapter, { refresh: true });
      this.workspacePolicies.get(agentType)?.rememberRoots(catalog.data);
      const native = catalog.data.find((workspace) => workspace.source !== "imported" && workspace.roots.some(
        (root) => normalizeAgentWorkspacePath(root, this.platform) === normalizedPath,
      ));
      if (native) return { workspace: native, existing: true };
    } catch {
      // Registration remains available while a runtime is temporarily offline.
    }
    if (persisted) {
      return { workspace: importedWorkspaceToDomain(persisted, Number.MAX_SAFE_INTEGER), existing: true };
    }

    const createdAt = Date.now();
    const saved = this.importedWorkspaces.save({
      agentType,
      workspaceId: importedWorkspaceId(agentType, normalizedPath),
      normalizedPath,
      name: name?.trim() || basename(normalizedPath) || normalizedPath,
      createdAt,
    });
    this.invalidate(agentType);
    return {
      workspace: importedWorkspaceToDomain(saved.workspace, Number.MAX_SAFE_INTEGER),
      existing: saved.existing,
    };
  }

  async listWorkspaceSessions(
    agentType: AgentType,
    workspaceId: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    const adapter = this.requireWorkspaceAdapter(agentType);
    if (!adapter.listWorkspaceSessions) {
      throw new RuntimeSessionError(
        `Runtime does not expose workspace sessions: ${agentType}`,
        "OPERATION_NOT_SUPPORTED",
      );
    }
    const cacheKey = `${agentType}\0${workspaceId}\0${query.cursor ?? ""}`;
    if (!query.refresh) {
      const cached = this.sessionCache.get(cacheKey);
      if (cached) return cached;
      const pending = this.sessionRequests.get(cacheKey);
      if (pending) return pending;
    }
    const version = (this.sessionRequestVersions.get(cacheKey) ?? 0) + 1;
    this.sessionRequestVersions.set(cacheKey, version);
    const isCurrent = () => this.sessionRequestVersions.get(cacheKey) === version;
    const imported = agentType === "customer-agent"
      ? null
      : this.importedWorkspaces?.list(agentType).find((workspace) => workspace.workspaceId === workspaceId) ?? null;
    const policy = this.workspacePolicies.get(agentType);
    const request = policy
      ? policy.list(adapter, workspaceId, query, isCurrent)
      : imported
      ? this.listImportedWorkspaceSessions(adapter, imported, query)
      : adapter.listWorkspaceSessions!(workspaceId, {
          ...query,
          limit: workspacePageSize(query.limit),
        });
    this.sessionRequests.set(cacheKey, request);
    try {
      let page = await request;
      if (isCurrent() && policy) page = policy.reconcileHead(workspaceId, query, page);
      if (isCurrent()) this.sessionCache.set(cacheKey, page);
      return page;
    } catch (error) {
      const cached = this.sessionCache.get(cacheKey);
      if (cached) return { ...cached, stale: true };
      throw error;
    } finally {
      if (this.sessionRequests.get(cacheKey) === request) this.sessionRequests.delete(cacheKey);
    }
  }

  invalidate(agentType: AgentType, workspaceId?: string): void {
    this.workspaceCache.delete(agentType);
    if (!workspaceId) {
      this.clearSessionCache(agentType);
      return;
    }
    this.workspacePolicies.get(agentType)?.invalidate();
    const prefix = `${agentType}\0${workspaceId}\0`;
    for (const key of this.sessionCache.keys()) {
      if (key.startsWith(prefix)) this.sessionCache.delete(key);
    }
  }

  private clearSessionCache(agentType: AgentType): void {
    this.deleteSessionCacheEntries(agentType);
    this.workspacePolicies.get(agentType)?.invalidate();
  }

  private deleteSessionCacheEntries(agentType: AgentType): void {
    for (const key of this.sessionCache.keys()) {
      if (key.startsWith(`${agentType}\0`)) this.sessionCache.delete(key);
    }
  }

  private requireWorkspaceAdapter(agentType: AgentType): AgentRuntimeAdapter {
    const adapter = this.adapters.get(agentType);
    if (!adapter?.listWorkspaces) {
      throw new RuntimeSessionError(
        `Runtime does not expose workspaces: ${agentType}`,
        "OPERATION_NOT_SUPPORTED",
      );
    }
    return adapter;
  }

  private async loadWorkspaceCatalog(
    adapter: AgentRuntimeAdapter,
    query: WorkspaceQuery,
  ): Promise<WorkspaceCatalog> {
    const data: AgentWorkspace[] = [];
    let cursor: string | null = null;
    let watermark: string | null = null;
    let stale = false;
    do {
      const page = await adapter.listWorkspaces!({
        cursor,
        limit: MAX_PAGE_SIZE,
        refresh: query.refresh && cursor === null,
        since: cursor === null ? query.since : null,
      });
      data.push(...page.data);
      watermark = page.watermark ?? watermark;
      stale ||= page.stale === true;
      cursor = page.nextCursor;
    } while (cursor);

    const policy = this.workspacePolicies.get(adapter.agentType);
    const deduplicated = policy?.normalizeNative(data);
    let combined = deduplicated?.data ?? data;
    if (this.importedWorkspaces && adapter.agentType !== "customer-agent") {
      const nativeRoots = new Set(combined.flatMap((workspace) => workspace.roots.map(
        (root) => normalizeAgentWorkspacePath(root, this.platform),
      )));
      const imports = this.importedWorkspaces
        .list(adapter.agentType)
        .filter((workspace) => !nativeRoots.has(workspace.normalizedPath))
        .map((workspace, index) => importedWorkspaceToDomain(workspace, combined.length + index));
      combined = [...combined, ...imports];
    }
    return {
      data: policy?.decorate(combined) ?? combined,
      watermark,
      ...(stale ? { stale: true } : {}),
      ...(deduplicated?.aliases.size ? { aliases: deduplicated.aliases } : {}),
      ...(deduplicated?.mergedNativePaths.size ? { mergedNativePaths: deduplicated.mergedNativePaths } : {}),
    };
  }

  private async listImportedWorkspaceSessions(
    adapter: AgentRuntimeAdapter,
    workspace: ImportedAgentWorkspace,
    query: WorkspaceSessionQuery,
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    if (!adapter.listWorkspaceSessionsByPath) {
      throw new RuntimeSessionError(
        `Runtime cannot query imported workspace sessions: ${adapter.agentType}`,
        "OPERATION_NOT_SUPPORTED",
      );
    }
    const page = await adapter.listWorkspaceSessionsByPath(workspace.normalizedPath, {
      ...query,
      limit: workspacePageSize(query.limit),
    });
    return {
      ...page,
      data: page.data.map((session) => ({ ...session, projectId: workspace.workspaceId })),
    };
  }
}
