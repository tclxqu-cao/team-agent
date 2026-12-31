import type { AgentEvent, AgentType, SessionGoal, SessionHistoryQuery, ToolPermissionMode } from "@agent/core";
import type {
  AgentWorkspace, BrokerRunEvent, CreateRuntimeSessionOptions, RuntimeHealth,
  UnifiedSessionDetail, UnifiedSessionSummary, WorkspacePage, WorkspaceQuery, WorkspaceSessionQuery,
} from "@agent/native-runtime";
import type { PersonalAgentJob } from "@agent/shared/contracts/personal-agent";

export interface CloudNodeRuntime {
  health(): Promise<RuntimeHealth[]>;
  list(): Promise<UnifiedSessionSummary[]>;
  listWorkspaces(agentType: Exclude<AgentType, "customer-agent">, query: WorkspaceQuery): Promise<WorkspacePage<AgentWorkspace>>;
  listWorkspaceSessions(agentType: Exclude<AgentType, "customer-agent">, workspaceId: string, query: WorkspaceSessionQuery): Promise<WorkspacePage<UnifiedSessionSummary>>;
  get(id: string, query: SessionHistoryQuery): Promise<UnifiedSessionDetail>;
  create(options: CreateRuntimeSessionOptions & { agentType: AgentType }): Promise<UnifiedSessionSummary>;
  messageSnapshot(id: string, sourceMessageId: string): Promise<{
    item: SessionGoal | null;
    runStatus: string | null;
    events: BrokerRunEvent[];
  }>;
  setPermissionMode(id: string, mode: ToolPermissionMode): Promise<UnifiedSessionSummary>;
  enqueueMessage(id: string, input: { sourceMessageId: string; content: string }): Promise<{ started?: unknown }>;
}

export interface CloudDispatchReceipts {
  read(id: string): { fingerprint: string; sessionId: string | null } | undefined;
  reserve(id: string, fingerprint: string): boolean;
  saveSession(id: string, sessionId: string): void;
  release(id: string): void;
}

export interface CloudNodeHost {
  collaborationSessionIds(): ReadonlySet<string>;
  getNativeRuntimeService(): CloudNodeRuntime;
  isNativeSessionId(id: string): boolean;
  isPathInPersonalAgentProject(root: string, cwd: string): boolean;
  personalAgentProjects(): Promise<{ id: string; name: string; path: string }[]>;
  resolvePersonalAgentProject(projectId: string): Promise<{ id: string; name: string; path: string }>;
  settledPersonalAgentJob(events: readonly AgentEvent[]): Pick<PersonalAgentJob, "status" | "result"> | undefined;
  workspaceProjectPrefix: string;
  visibleWorkspaces(workspaces: AgentWorkspace[]): AgentWorkspace[];
  getDispatchReceipts(): CloudDispatchReceipts;
}
