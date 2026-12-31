import type { AgentType, AgentWorkspace } from "../../../contracts/agent-api";

export interface WorkspaceDraft {
  agentType: AgentType;
  projectId: string | null;
  cwd: string;
  workspaceSource?: AgentWorkspace["source"];
}

/** Keep looking for the requested directory before falling back on the final page. */
export function resolveDraftWorkspace(draft: WorkspaceDraft, workspaces: AgentWorkspace[], complete: boolean): AgentWorkspace | undefined {
  const available = workspaces.filter(item => item.canCreateSession !== false);
  return available.find(item => item.workspaceId === draft.projectId)
    ?? available.find(item => item.roots.includes(draft.cwd))
    ?? (complete && (draft.agentType === "customer-agent" || !draft.cwd) ? available[0] : undefined);
}
