import type {
  AgentType,
  AgentWorkspace,
  UnifiedSessionSummary,
  WorkspacePage,
} from "../../../shared/src/contracts/agent-api";
import { AGENT_TYPES } from "../../../core/src/domain/agent/agent-type";
import { PERSONAL_AGENT_SESSION_ID } from "../../../shared/src/contracts/personal-agent";
import { workspaceStorageKey } from "./workspace-storage-key";

export const AGENT_WORKSPACE_CACHE_KEY = "agentroam.agent-workspaces.v2";
export const AGENT_WORKSPACE_CACHE_VERSION = 2;
export { AGENT_TYPES };

export interface CachedWorkspaceSessions {
  data: UnifiedSessionSummary[];
  nextCursor: string | null;
  loaded: boolean;
}

export interface AgentWorkspacePartition {
  workspaces: AgentWorkspace[];
  nextCursor: string | null;
  watermark: string | null;
  expandedWorkspaceIds: string[];
  selectedWorkspaceId: string | null;
  selectedSessionId: string | null;
  sidebarScrollTop: number;
  sessions: Record<string, CachedWorkspaceSessions>;
}

export interface AgentWorkspaceCache {
  version: 2;
  activeAgent: AgentType;
  agents: Partial<Record<AgentType, AgentWorkspacePartition>>;
}

export function emptyAgentWorkspaceCache(): AgentWorkspaceCache {
  return { version: 2, activeAgent: "customer-agent", agents: {} };
}

export function emptyAgentWorkspacePartition(): AgentWorkspacePartition {
  return {
    workspaces: [],
    nextCursor: null,
    watermark: null,
    expandedWorkspaceIds: [],
    selectedWorkspaceId: null,
    selectedSessionId: null,
    sidebarScrollTop: 0,
    sessions: {},
  };
}

/**
 * Cold-boot cache read. Each Agent's selected session and sidebar state persist
 * together so a refreshed page can restore the last active conversation.
 * Subsequent workspace and session refreshes clear selections that no longer
 * exist.
 */
export function readAgentWorkspaceCache(storage: Pick<Storage, "getItem"> = localStorage): AgentWorkspaceCache {
  try {
    const value = JSON.parse(storage.getItem(workspaceStorageKey(AGENT_WORKSPACE_CACHE_KEY)) ?? "null") as unknown;
    if (!isRecord(value) || value.version !== AGENT_WORKSPACE_CACHE_VERSION) return emptyAgentWorkspaceCache();
    const activeAgent = isAgentType(value.activeAgent) ? value.activeAgent : "customer-agent";
    const rawAgents = isRecord(value.agents) ? value.agents : {};
    const agents: AgentWorkspaceCache["agents"] = {};
    for (const agentType of AGENT_TYPES) {
      const partition = parsePartition(rawAgents[agentType], agentType);
      if (!partition) continue;
      agents[agentType] = partition;
    }
    return { version: 2, activeAgent, agents };
  } catch {
    return emptyAgentWorkspaceCache();
  }
}

export function writeAgentWorkspaceCache(
  cache: AgentWorkspaceCache,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(workspaceStorageKey(AGENT_WORKSPACE_CACHE_KEY), JSON.stringify(cache));
  } catch {
    // Browsing remains usable when persistent storage is full or disabled.
  }
}

/** Read-only presentation fallback for a directly opened session, not a native catalog ID. */
export function isSessionOnlyWorkspace(workspace: AgentWorkspace | undefined): boolean {
  return workspace?.source === "derived" && workspace.canCreateSession === false
    && (workspace.roots.length > 0 || workspace.workspaceId === PERSONAL_AGENT_SESSION_ID);
}

export function reconcileWorkspacePage(
  current: readonly AgentWorkspace[],
  page: WorkspacePage<AgentWorkspace>,
  replace: boolean,
  selectedWorkspaceId?: string | null,
): AgentWorkspace[] {
  const pageIds = new Set(page.data.map((workspace) => workspace.workspaceId));
  const source = replace
    ? page.nextCursor
      ? [...page.data, ...current.filter((workspace) => !pageIds.has(workspace.workspaceId))]
      : [...page.data, ...current.filter(workspace => workspace.workspaceId === selectedWorkspaceId
          && isSessionOnlyWorkspace(workspace) && !pageIds.has(workspace.workspaceId))]
    : [...current, ...page.data];
  const seen = new Set<string>();
  return source.filter((workspace) => {
    if (seen.has(workspace.workspaceId)) return false;
    seen.add(workspace.workspaceId);
    return true;
  });
}

/** Keep the pagination boundary when a refresh retains already loaded later rows. */
export function reconcileSessionNextCursor<T extends UnifiedSessionSummary>(
  current: readonly T[],
  page: WorkspacePage<T>,
  replace: boolean,
  previousCursor: string | null | undefined,
): string | null {
  if ((page.stale || page.refreshing) && previousCursor !== undefined) return previousCursor;
  if (!replace || !page.nextCursor || previousCursor === undefined) return page.nextCursor;
  const freshIds = new Set(page.data.map((session) => session.id));
  return current.some((session) => !freshIds.has(session.id)) ? previousCursor : page.nextCursor;
}

export function reconcileSessionPage<T extends UnifiedSessionSummary>(
  current: readonly T[],
  page: WorkspacePage<T>,
  replace: boolean,
  selectedSessionId?: string | null,
): T[] {
  const freshIds = new Set(page.data.map((session) => session.id));
  const freshById = new Map(page.data.map((session) => [session.id, session]));
  const currentIds = new Set(current.map((session) => session.id));
  const source = replace
    ? page.nextCursor || page.refreshing
      ? [...page.data, ...current.filter((session) => !freshIds.has(session.id))]
      : [...page.data, ...current.filter(session => session.id === selectedSessionId && !freshIds.has(session.id))]
    : [
        ...current.map((session) => freshById.get(session.id) ?? session),
        ...page.data.filter((session) => !currentIds.has(session.id)),
      ];
  const seen = new Set<string>();
  return source.filter((session) => {
    if (seen.has(session.id)) return false;
    seen.add(session.id);
    return true;
  });
}

/**
 * A first-page refresh cannot update running rows already loaded from later
 * pages. Follow only as far as needed to resolve those cached rows, while
 * retaining an incomplete cache when pagination becomes stale or cycles.
 */
export async function refreshCachedRunningSessionPages<T extends UnifiedSessionSummary>(
  current: readonly T[],
  firstPage: WorkspacePage<T>,
  loadPage: (cursor: string) => Promise<WorkspacePage<T>>,
  pendingSessionId?: string,
): Promise<WorkspacePage<T>> {
  if (firstPage.stale || firstPage.refreshing) return firstPage;

  const refreshedIds = new Set(firstPage.data.map((session) => session.id));
  const unresolvedIds = new Set(
    current
      .filter((session) => (
        session.status === "running"
        && session.id !== pendingSessionId
        && !refreshedIds.has(session.id)
      ))
      .map((session) => session.id),
  );
  if (unresolvedIds.size === 0 || !firstPage.nextCursor) return firstPage;

  let data = [...firstPage.data];
  let nextCursor: string | null = firstPage.nextCursor;
  let watermark = firstPage.watermark;
  const seenCursors = new Set<string>();

  while (nextCursor && unresolvedIds.size > 0) {
    const cursor = nextCursor;
    if (seenCursors.has(cursor)) {
      return { data, nextCursor: cursor, watermark, stale: true };
    }
    seenCursors.add(cursor);

    const page = await loadPage(cursor);
    if (page.stale) {
      return { data, nextCursor: cursor, watermark, stale: true };
    }

    data = reconcileSessionPage(data, page, false);
    for (const session of page.data) unresolvedIds.delete(session.id);
    nextCursor = page.nextCursor;
    watermark = page.watermark ?? watermark;
  }

  return { data, nextCursor, watermark };
}

export function preservePendingNativeSession(
  refreshed: readonly UnifiedSessionSummary[],
  pendingSession?: UnifiedSessionSummary,
): UnifiedSessionSummary[] {
  if (!pendingSession || refreshed.some((session) => session.id === pendingSession.id)) {
    return [...refreshed];
  }
  return [pendingSession, ...refreshed];
}

function parsePartition(value: unknown, agentType: AgentType): AgentWorkspacePartition | null {
  if (!isRecord(value)) return null;
  const workspaces = Array.isArray(value.workspaces)
    ? value.workspaces.filter((workspace): workspace is AgentWorkspace => (
      isRecord(workspace)
      && workspace.agentType === agentType
      && typeof workspace.workspaceId === "string"
      && typeof workspace.name === "string"
      && Array.isArray(workspace.roots)
      && workspace.roots.every((root) => typeof root === "string")
      && typeof workspace.order === "number"
      && (workspace.canCreateSession === undefined || typeof workspace.canCreateSession === "boolean")
    ))
    : [];
  const sessions: Record<string, CachedWorkspaceSessions> = {};
  if (isRecord(value.sessions)) {
    for (const [workspaceId, raw] of Object.entries(value.sessions)) {
      if (!isRecord(raw) || !Array.isArray(raw.data)) continue;
      sessions[workspaceId] = {
        data: raw.data.filter((session): session is UnifiedSessionSummary => (
          isRecord(session) && session.agentType === agentType && typeof session.id === "string"
        )),
        nextCursor: typeof raw.nextCursor === "string" ? raw.nextCursor : null,
        loaded: raw.loaded === true,
      };
    }
  }
  return {
    workspaces,
    nextCursor: typeof value.nextCursor === "string" ? value.nextCursor : null,
    watermark: typeof value.watermark === "string" ? value.watermark : null,
    expandedWorkspaceIds: Array.isArray(value.expandedWorkspaceIds)
      ? value.expandedWorkspaceIds.filter((id): id is string => typeof id === "string")
      : [],
    selectedWorkspaceId: typeof value.selectedWorkspaceId === "string" ? value.selectedWorkspaceId : null,
    selectedSessionId: typeof value.selectedSessionId === "string" ? value.selectedSessionId : null,
    sidebarScrollTop: typeof value.sidebarScrollTop === "number" && value.sidebarScrollTop >= 0
      ? value.sidebarScrollTop
      : 0,
    sessions,
  };
}

function isAgentType(value: unknown): value is AgentType {
  return typeof value === "string" && AGENT_TYPES.includes(value as AgentType);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
