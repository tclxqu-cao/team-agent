import { AGENT_TYPES, isAgentType, type AgentType } from "../agent/agent-type.js";

export interface ParallelSessionIdentity { id: string; agentType: AgentType }

/** An association of independent sessions; transcripts stay in their original runtime. */
export interface ParallelSessionGroup<T extends ParallelSessionIdentity = ParallelSessionIdentity> {
  id: string;
  title: string;
  cwd: string;
  created: string;
  members: T[];
}

export interface CreateParallelSessionsInput {
  title: string;
  cwd: string;
  agentTypes: AgentType[];
  createWorktree?: boolean;
}

export function parallelAgentTypes(value: unknown): AgentType[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > AGENT_TYPES.length
    || !value.every(isAgentType) || new Set(value).size !== value.length) {
    throw new Error("请选择至少两位不同的 Agent");
  }
  return [...value];
}
