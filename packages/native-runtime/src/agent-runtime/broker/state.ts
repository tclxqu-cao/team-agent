import type { SessionHistoryFacts, SessionProjectionOptions, SessionSummaryFacts } from "./session-projection.js";
import type {
  AgentEvent,
  ContextHandoff,
  EngineSwitchRepository,
  RunTerminalEvent,
  SessionGoal,
  SessionGoalState,
  SessionMessagePayload,
  ToolPermissionMode,
} from "@agent/core";
import type { RuntimeTodoContext } from "../execution/runtime-tool-injection.js";
import type { AgentType, ImportedAgentWorkspace, UnifiedSessionDetail, UnifiedSessionSummary } from "../types.js";
import type {
  BrokerQueuedMessageInput,
  BrokerRunAdmission,
  BrokerRunEvent,
  BrokerRunRecord,
  NativeAgentType,
  NativeRuntimeBrokerSnapshot,
  NativeRuntimeController,
} from "./contracts.js";

export interface BrokerMessageSnapshot {
  item: SessionGoal | null;
  runId: string | null;
  runStatus: string | null;
  events: BrokerRunEvent[];
}

interface BrokerTodoOutbox {
  get(sessionId: string): RuntimeTodoContext | undefined;
  sessionForExecution(context: RuntimeTodoContext): string | undefined;
  set(sessionId: string, context: RuntimeTodoContext): void;
  bind(sessionId: string, context: RuntimeTodoContext, isIdle: () => boolean): Promise<void>;
  bindRun(context: RuntimeTodoContext, runId: string): Promise<void>;
}

/** Durable state operations used by the run coordinator. Admission and event appends are atomic. */
export interface BrokerState {
  readonly engineSwitch: EngineSwitchRepository;
  readonly todoOutbox: BrokerTodoOutbox;
  forkHandoffForSession(sessionId: string): ContextHandoff | null;
  close(): void;
  findImportedWorkspace(agentType: NativeAgentType, workspaceId: string): ImportedAgentWorkspace | null;
  recoverInterruptedRuns(endInterruptedGoals?: boolean): void;
  setPermissionMode(sessionId: string, permissionMode: ToolPermissionMode): ToolPermissionMode;
  trackPendingAutoTitle(sessionId: string, title: string): void;
  listPendingSessions(): UnifiedSessionSummary[];
  savePendingSession(session: UnifiedSessionSummary): void;
  deletePendingSession(sessionId: string): void;
  assertSessionCanHide(sessionId: string): void;
  hideSession(sessionId: string): void;
  isSessionHidden(sessionId: string): boolean;
  filterHiddenSessions(sessions: UnifiedSessionSummary[]): UnifiedSessionSummary[];
  assertSessionVisible(sessionId: string): void;
  getGoalState(sessionId: string): SessionGoalState;
  enqueueGoal(sessionId: string, objective: string, sourceMessageId?: string): SessionGoalState;
  enqueueMessage(sessionId: string, input: BrokerQueuedMessageInput): SessionGoalState;
  startedMessage(sessionId: string, sourceMessageId: string): boolean;
  todoContextForRun(run: BrokerRunRecord, context: RuntimeTodoContext | undefined): RuntimeTodoContext | undefined;
  reorderGoals(sessionId: string, orderedIds: readonly string[]): SessionGoalState;
  updateGoal(sessionId: string, goalId: string, objective: string): SessionGoalState;
  reorderMessages(sessionId: string, orderedIds: readonly string[]): SessionGoalState;
  updateMessage(sessionId: string, messageId: string, content: string, messagePayload?: SessionMessagePayload): SessionGoalState;
  cancelGoal(sessionId: string, goalId: string): SessionGoalState;
  cancelMessage(sessionId: string, messageId: string): SessionGoalState;
  completeSteeredMessage(sessionId: string, messageId: string, run: BrokerRunRecord | null): SessionGoalState;
  completeSteeredGoal(sessionId: string, goal: SessionGoal, run: BrokerRunRecord): SessionGoalState;
  recordDirectSteer(run: BrokerRunRecord, id: string, input: string): void;
  finishGoal(sessionId: string, goalId: string, outcome: "completed" | "failed", reason?: string, executedObjective?: string): SessionGoalState;
  promoteNextItem(sessionId: string): SessionGoalState;
  deferMessageAdmission(sessionId: string, messageId: string): SessionGoalState;
  queuedMessages(sessionId: string): SessionGoal[];
  listPendingQueueSessionIds(): string[];
  admit(input: {
    sessionId: string;
    agentType: AgentType;
    nativeSessionId: string;
    message: string;
    controller: NativeRuntimeController;
    goalId?: string;
  }): BrokerRunAdmission;
  appendEvent(runId: string, event: AgentEvent): BrokerRunEvent | null;
  appendTerminal(runId: string, event: RunTerminalEvent): BrokerRunEvent | null;
  getSnapshot(sessionId: string, afterSequence?: number): NativeRuntimeBrokerSnapshot;
  messageSnapshot(sessionId: string, sourceMessageId: string, afterSequence?: number, queueItemId?: string): BrokerMessageSnapshot;
  recordStopIntent(sessionId: string): void;
  clearStopIntent(sessionId: string): void;
  claimApproval(questionId: string): BrokerRunRecord | null;
  resolveApproval(questionId: string): BrokerRunEvent | null;
  restoreApproval(questionId: string): void;
  changeController(sessionId: string, controller: NativeRuntimeController): NativeRuntimeBrokerSnapshot;
  memoryRun?(sessionId: string, runId: string): { run: BrokerRunRecord; events: BrokerRunEvent[] } | null;
  activeRun(sessionId: string): BrokerRunRecord | null;
  sessionRunActivity(sessionId: string): { runId: string; active: boolean; updated: string } | null;
  sessionIdForRun(runId: string): string | null;
  recordExplicitExternalOwnership(sessionId: string): void;
  readSummaryFacts(summary: UnifiedSessionSummary, includeQueue: boolean): SessionSummaryFacts;
  assertEngineThreadRunnable(sessionId: string): void;
  readHistoryFacts(detail: UnifiedSessionDetail, options: SessionProjectionOptions): SessionHistoryFacts;
}
