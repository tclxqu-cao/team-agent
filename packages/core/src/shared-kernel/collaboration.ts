import type { AgentType } from "./agent-type.js";

export const COLLABORATION_AGENTS = [
  "customer-agent",
  "codex",
  "claude-code",
  "opencode",
  "deepseek-harness",
  "copilot",
] as const;
export type CollaborationAgent = (typeof COLLABORATION_AGENTS)[number];
export interface MonitoredSession {
  id: string;
  agentType: AgentType;
  title: string;
  cwd: string;
  projectId?: string;
}
export interface CollaborationMember {
  id: string;
  name: string;
  agentType: CollaborationAgent;
  role: string;
  model?: { id: string; providerID?: string };
  profileId?: string;
}
export type CollaborationScheduledTask =
  | { agentType: "customer-agent"; taskId: string }
  | { agentType: "deepseek-harness"; taskId: string; sessionId: string };
export interface CollaborationGroup {
  id: string;
  name: string;
  projectId?: string;
  cwd: string;
  ownerId: string;
  members: CollaborationMember[];
  maxParallel: number;
  createdAt: string;
  deletedAt?: string;
  /** Exact scheduler-owned identities; cancelled before group deletion succeeds. */
  scheduledTasks?: CollaborationScheduledTask[];
  /** References only: original sessions are never member execution sessions. */
  monitoring?: { supervisorId?: string; targets: MonitoredSession[] };
}
export class CollaborationError extends Error {
  constructor(
    message: string,
    readonly code = "INVALID_COLLABORATION",
  ) {
    super(message);
    this.name = "CollaborationError";
  }
}
