import { orderSessionsForAgent } from "./sidebar-session-sort";
import type { AgentType, AgentWorkspace, UnifiedSessionSummary } from "../../../contracts/agent-api";

export interface Project {
  id: string;
  name: string;
  description: string;
  created: string;
  updated: string;
  agentType?: AgentType;
  source?: AgentWorkspace["source"];
  canCreateSession?: boolean;
}

export type Session = UnifiedSessionSummary;

export function buildCachedSessionState(
  cache: Record<string, { data: Session[]; loaded: boolean }>,
  agentType: AgentType,
) {
  const roots: Record<string, Session[]> = {};
  const children: Record<string, Session[]> = {};
  for (const [projectId, entry] of Object.entries(cache)) {
    const sessions = entry.data;
    roots[projectId] = orderSessionsForAgent(
      sessions.filter((session) => !session.parentSessionId),
      agentType,
    );
    for (const child of sessions.filter((session) => session.parentSessionId)) {
      (children[child.parentSessionId!] ??= []).push(child);
    }
  }
  for (const group of Object.values(children)) {
    group.sort((left, right) => left.created.localeCompare(right.created));
  }
  return {
    roots,
    children,
    projectIds: new Set(Object.entries(cache).filter(([, entry]) => entry.loaded).map(([id]) => id)),
  };
}

export function shouldRefreshWorkspaceSessions(
  agentType: AgentType,
  project: Pick<Project, "canCreateSession"> | undefined,
  hasCache: boolean,
): boolean {
  return agentType === "codex" && project?.canCreateSession !== false ? true : hasCache;
}

export function workspaceToProject(workspace: AgentWorkspace): Project {
  return {
    id: workspace.workspaceId,
    name: workspace.name,
    description: workspace.roots[0] ?? "",
    created: workspace.updatedAt ?? "",
    updated: workspace.updatedAt ?? "",
    agentType: workspace.agentType,
    source: workspace.source,
    canCreateSession: workspace.canCreateSession,
  };
}
