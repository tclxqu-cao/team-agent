import type {
  AgentType,
  MessagePresentation,
  RunResult,
  TokenUsage,
  SessionHistoryQuery,
  SessionToolResultRef,
  ToolCall,
} from "@agent/core";
import type { ContextUsageSnapshot } from "../../stores/agentStore";
import type { SessionGoalState, UnifiedSessionSummary } from "../../../contracts/agent-api";
import type { NativeSessionViewState } from "../sessions/native-session-view-state";

export const CA_STEERING_MESSAGE_NAME = "__steer__";

export interface PersistedHistoryEvent {
  type?: string;
  subSessionId?: string;
  status?: string;
  message?: string;
  code?: string;
  text?: string;
  finalText?: string;
  forkPoint?: MessagePresentation["forkPoint"];
  toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
  result?: { toolCallId?: string; content?: string; isError?: boolean } | RunResult;
  runId?: string;
  _runId?: string;
  _nativeRunId?: string;
  durationMs?: number;
  turnId?: string;
  itemId?: string;
  progressId?: string;
  label?: string;
  messagePhase?: "commentary" | "final_answer";
  isAsyncNotice?: boolean;
  sectionIndex?: number;
  delta?: string;
  usage?: ContextUsageSnapshot | TokenUsage;
  questionId?: string;
  toolCallId?: string;
  resolvedQuestion?: MessagePresentation["question"];
  question?: string;
  options?: Array<{ label: string; description: string }>;
  fields?: Array<{ name: string; label: string; description?: string; type?: "text" | "secret" }>;
  multiSelect?: boolean;
  cancellable?: boolean;
  allowFreeText?: boolean;
  todos?: unknown;
}

export interface SessionHistoryDetail extends NativeSessionViewState {
  id?: string;
  threadKey?: string;
  activeSessionId?: string;
  engineSwitchRecovery?: { sourceSessionId: string; targetAgentType: "qoder" };
  segments?: Array<{ sessionId: string; agentType: string }>;
  nativePermissions?: UnifiedSessionSummary["nativePermissions"];
  messages?: Array<{
    historyId?: string;
    role?: string;
    content?: string;
    toolCalls?: ToolCall[];
    toolCallId?: string;
    toolResultRef?: SessionToolResultRef;
    isError?: boolean;
    name?: string;
    presentation?: MessagePresentation;
  }>;
  events?: PersistedHistoryEvent[];
  history?: {
    nextCursor?: string | null;
    hasMore?: boolean;
    pageSize?: number;
    totalItems?: number;
    olderCursor?: string | null;
    newerCursor?: string | null;
    kind?: "latest" | "anchored";
    revision?: string;
    delivery?: "core" | "trace" | "legacy-full";
  };
  goalState?: SessionGoalState;
}

export type ProgressiveHistoryPhase = "full" | "core" | "trace";

/** The navigation request can also provide the first page shown by ChatView. */
export interface SessionHistorySeed {
  sessionId: string;
  detail: SessionHistoryDetail;
}

export interface SessionHistoryApi {
  getSession(id: string, query?: SessionHistoryQuery): Promise<unknown>;
}

// Unversioned history requests also return full pages without a delivery flag.
export function isFullHistory(detail: SessionHistoryDetail): boolean {
  return (detail.history?.delivery ?? "legacy-full") === "legacy-full";
}

// A switched thread can contain frozen lazy traces and complete messages from
// its current runtime in the same core page. Only the active Codex history
// requires the merge that retains separately loaded execution details.
export function usesLazyCurrentTrace(detail: SessionHistoryDetail | null, agentType?: AgentType): boolean {
  return detail?.history?.delivery === "core" && (detail.agentType ?? agentType ?? "codex") === "codex";
}
