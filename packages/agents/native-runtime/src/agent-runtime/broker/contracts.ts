import type { AgentEvent, SessionGoalState, SessionMessagePayload, ToolPermissionMode } from "@agent/core";
import type { AgentType } from "../types.js";

export type NativeAgentType = Exclude<AgentType, "customer-agent">;
export type NativeRuntimeController = "web" | "desktop";

export interface NativeRuntimeAbortOptions {
  expectedRunId?: string;
  source?: string;
  trigger?: "button" | "keyboard" | "api";
}

export interface BrokerRunEvent {
  runId: string;
  sequence: number;
  event: AgentEvent;
}

export interface BrokerRunStart {
  runId: string;
  snapshotRevision: number;
  permissionMode: ToolPermissionMode;
}

export interface BrokerGoalEnqueueResult {
  state: SessionGoalState;
  started?: BrokerRunStart;
}

export interface BrokerMessageSteerResult {
  steered: boolean;
  state: SessionGoalState;
}

export interface BrokerQueuedMessageInput {
  sourceMessageId: string;
  content: string;
  messagePayload?: SessionMessagePayload;
}

export interface NativeRuntimeBrokerSnapshot {
  sessionId: string;
  runId: string | null;
  /** Durable queue item that owns this run, when admitted from the queue. */
  queueItemId?: string;
  snapshotRevision: number;
  events: BrokerRunEvent[];
  controller: NativeRuntimeController | null;
  /** Durable explicit cancellation intent; cleared only by a new admitted run. */
  manuallyStopped?: boolean;
}

export interface BrokerRunRecord {
  sessionId: string;
  runId: string;
  agentType: AgentType;
  nativeSessionId: string;
  input: string;
  permissionMode: ToolPermissionMode;
  controller: NativeRuntimeController;
  status: "active" | "terminal";
  nextSequence: number;
  createdAt: number;
  terminalAt: number | null;
  goalId: string | null;
}

export interface BrokerRunAdmission {
  run: BrokerRunRecord;
  autoTitle: string | null;
}

export interface BrokerSubscription {
  sessionId: string;
  runId: string | null;
  afterSequence: number;
}
