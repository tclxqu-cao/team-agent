import type { AgentApi, AgentType, AgentWorkspace, UnifiedSessionSummary } from "../../../contracts/agent-api";

/** Imported workspace IDs identify sidebar entries, not native runtime projects. */
export function createSessionForWorkspace(
  api: Pick<AgentApi, "createSession">,
  title: string,
  context: {
    projectId?: string;
    agentType: AgentType;
    workspaceSource?: AgentWorkspace["source"];
    workspacePath?: string | null;
    createWorktree?: boolean;
  },
): Promise<UnifiedSessionSummary> {
  const projectId = context.workspaceSource === "imported" ? undefined : context.projectId;
  const cwd = context.createWorktree || context.agentType !== "customer-agent" ? context.workspacePath ?? undefined : undefined;
  if (context.createWorktree === undefined) return api.createSession(title, projectId, context.agentType, cwd);
  return api.createSession(title, projectId, context.agentType, cwd, context.createWorktree);
}

export interface SessionComposerRoute {
  agentType: AgentType;
  ready: boolean;
}
export function resolveSessionComposerRoute(
  selectedSessionId: string | null | undefined,
  sessionSummary: UnifiedSessionSummary | undefined,
  activeAgentType: AgentType,
): SessionComposerRoute {
  if (!selectedSessionId) return { agentType: activeAgentType, ready: true };
  if (sessionSummary?.id !== selectedSessionId) return { agentType: activeAgentType, ready: false };
  return { agentType: sessionSummary.agentType, ready: true };
}
