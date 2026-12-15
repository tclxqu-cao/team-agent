import type { AgentRuntimeAdapter, AgentWorkspace, ImportedAgentWorkspaceRepository, UnifiedSessionSummary, WorkspacePage, WorkspaceSessionQuery } from "../types.js";
export interface WorkspaceSessionPolicyContext {
  platform: NodeJS.Platform;
  importedWorkspaces?: ImportedAgentWorkspaceRepository;
  getWorkspaceCatalog(): WorkspaceCatalog | undefined;
  loadWorkspaces(): Promise<WorkspacePage<AgentWorkspace>>;
  dropSessionPages(): void;
}
export interface WorkspaceCatalog {
  data: AgentWorkspace[];
  watermark: string | null;
  stale?: boolean;
  aliases?: ReadonlyMap<string, string>;
  mergedNativePaths?: ReadonlyMap<string, string>;
}


export interface WorkspaceSessionPolicy {
  normalizeNative(workspaces: AgentWorkspace[]): {
    data: AgentWorkspace[];
    aliases: Map<string, string>;
    mergedNativePaths: Map<string, string>;
  };
  decorate(workspaces: AgentWorkspace[]): AgentWorkspace[];
  workspaceCatalogChanged(previous: WorkspaceCatalog | undefined, catalog: WorkspaceCatalog): void;
  rememberRoots(workspaces: readonly AgentWorkspace[]): void;
  invalidate(): void;
  list(adapter: AgentRuntimeAdapter, workspaceId: string, query: WorkspaceSessionQuery, isCurrent: () => boolean): Promise<WorkspacePage<UnifiedSessionSummary>>;
  reconcileHead(workspaceId: string, query: WorkspaceSessionQuery, page: WorkspacePage<UnifiedSessionSummary>): WorkspacePage<UnifiedSessionSummary>;
}
