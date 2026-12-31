import type { SessionForkPoint } from "@agent/core";
import type { NativeGoalMutation, NativeSessionGoal } from "./execution/native-session-goal.js";
import type { WorkspaceSessionPolicy, WorkspaceSessionPolicyContext } from "./workspace/workspace-session-policy.js";
export type { NativeGoalMutation, NativeGoalRef, NativeSessionGoal } from "./execution/native-session-goal.js";
export type { RuntimeBackgroundJob, RuntimeBackgroundJobOutput, RuntimeBackgroundJobStopResult } from "./execution/background-jobs.js";
import type { RuntimeBackgroundJob, RuntimeBackgroundJobOutput, RuntimeBackgroundJobStopResult } from "./execution/background-jobs.js";
import type {
  AgentType,
  AgentEvent,
  Message,
  PromptAttachment,
  SessionGoalState,
  SessionHistoryQuery,
  SessionHistoryWindow,
  SessionQueryIndex,
  SessionToolResultBody,
  SessionToolResultRef,
  ToolPermissionMode,
} from "@agent/core";

export type { AgentType } from "@agent/core";

export type SessionOccupancy =
  | "available"
  | "owned-by-customer-agent"
  | "owned-externally";

export type SessionCompatibilityStatus =
  | "checking"
  | "direct"
  | "migratable"
  | "incompatible";

export type CodexCompatibilityReasonCode =
  | "CODEX_SESSION_VERSION_UNSUPPORTED"
  | "CODEX_SESSION_SCHEMA_UNKNOWN"
  | "CODEX_SESSION_DIRECT_READ_FAILED"
  | "CODEX_SESSION_IMPORT_UNAVAILABLE"
  | "CODEX_SESSION_MIGRATION_FAILED"
  | "CODEX_SESSION_SOURCE_ACTIVE"
  | "CODEX_SESSION_ASSET_REQUIRED"
  | "CODEX_SESSION_RUNTIME_UNAVAILABLE";

export interface SessionCompatibility {
  status: SessionCompatibilityStatus;
  producerVersion?: string;
  readerVersion: string;
  formatKey?: string;
  reasonCode?: CodexCompatibilityReasonCode;
  reason?: string;
}

export interface RuntimeHealth {
  agentType: AgentType;
  available: boolean;
  capabilities?: import("@agent/core").RuntimeCapabilities;
  label: string;
  version?: string;
  connectionEndpoint?: string | null;
  connectionMode?: "desktop" | "shared" | "standalone" | null;
  error?: string;
}

/** Runtime-owned presets remain distinct from AgentRoam's tool approval policy. */
export interface NativeSessionPermissions {
  currentValue: string;
  options: Array<{ value: string; label: string; description?: string }>;
}

export interface UnifiedSessionSummary {
  id: string;
  agentType: AgentType;
  nativeSessionId: string;
  title: string;
  cwd: string;
  projectId?: string;
  parentSessionId?: string;
  created: string;
  updated: string;
  completedAt?: string;
  status: "idle" | "running" | "completed" | "failed";
  occupancy: SessionOccupancy;
  sourceLabel: string;
  /** Intrinsic native restriction, independent of transient runtime ownership. */
  readOnly?: boolean;
  /** Verified text-only route to the external desktop owner; occupancy stays external. */
  externalGuideSupported?: boolean;
  canResume: boolean;
  canDelete: boolean;
  permissionMode?: ToolPermissionMode;
  nativePermissions?: NativeSessionPermissions;
  /** False when native routing cannot configure this individual session. */
  nativeMode?: { currentValue: string; canChange: boolean; options: Array<{ value: string; label: string; description?: string }> };
  nativeGoalSupported?: boolean;
  nativeModelSelectionSupported?: boolean;
  /** Monotonic broker-owned lock revision; raw process scans must not override a newer value. */
  occupancyRevision?: number;
  /** Logical AgentRoam client currently allowed to control a live native turn. */
  controller?: "web" | "desktop" | null;
  goalState?: SessionGoalState;
  messageQueueVersion?: 1;
  compatibility?: SessionCompatibility;
  migratedFrom?: string;
}

/** Session metadata for indexes; transcript and queue payloads are excluded. */
export type EngineThreadSessionSummary = Omit<
  UnifiedSessionSummary,
  "messages" | "events" | "goalState" | "messageQueueVersion"
> & {
  goalState?: UnifiedSessionSummary["goalState"];
  messageQueueVersion?: UnifiedSessionSummary["messageQueueVersion"];
};

export interface UnifiedSessionDetail extends UnifiedSessionSummary {
  messages: Message[];
  events: AgentEvent[];
  history?: SessionHistoryWindow;
  /** Last replayable event sequence included in this detail snapshot. */
  snapshotRevision?: number;
  /** Broker run identity paired with snapshotRevision for reconnect safety. */
  snapshotRunId?: string | null;
  /** Status of the retained broker run, independent of externally started turns. */
  snapshotRunStatus?: "active" | "terminal" | null;
  /** Start time of the active broker run in milliseconds since the epoch. */
  snapshotRunStartedAt?: number;
  /** Latest native turn observed in snapshotRunId; may precede an external turn. */
  snapshotTurnId?: string | null;
}

export type { SessionQueryIndex };

export interface AgentWorkspace {
  agentType: AgentType;
  workspaceId: string;
  name: string;
  roots: string[];
  order: number;
  updatedAt?: string;
  source: "native" | "derived" | "imported";
  canCreateSession?: boolean;
}

export interface ImportedAgentWorkspace {
  agentType: Exclude<AgentType, "customer-agent">;
  workspaceId: string;
  normalizedPath: string;
  name: string;
  createdAt: number;
}

export interface ImportAgentWorkspaceResult {
  workspace: AgentWorkspace;
  existing: boolean;
}

export interface ImportedAgentWorkspaceRepository {
  list(agentType: Exclude<AgentType, "customer-agent">): ImportedAgentWorkspace[];
  findByPath(
    agentType: Exclude<AgentType, "customer-agent">,
    normalizedPath: string,
  ): ImportedAgentWorkspace | null;
  save(workspace: ImportedAgentWorkspace): { workspace: ImportedAgentWorkspace; existing: boolean };
  listWorkspaceRootAliases?(agentType: Exclude<AgentType, "customer-agent">, workspaceId: string): string[];
  saveWorkspaceRootAlias?(
    agentType: Exclude<AgentType, "customer-agent">,
    workspaceId: string,
    normalizedPath: string,
  ): void;
}

export interface WorkspacePage<T> {
  data: T[];
  nextCursor: string | null;
  watermark: string | null;
  stale?: boolean;
  /** The native head is current; supplementary history is still loading. */
  refreshing?: boolean;
}

export interface WorkspaceQuery {
  cursor?: string | null;
  limit?: number;
  refresh?: boolean;
  since?: string | null;
}

export interface WorkspaceSessionQuery {
  cursor?: string | null;
  limit?: number;
  refresh?: boolean;
}

export interface CreateRuntimeSessionOptions {
  historyThreadKey?: string;
  historyRecordId?: string;
  todoContext?: import("./execution/runtime-tool-injection").RuntimeTodoContext;
  todoMcp?: import("./execution/runtime-tool-injection").NativeTodoMcpConfiguration;
  title: string;
  cwd: string;
  projectId?: string;
}

export interface RuntimeQuestionAnswer {
  answer: string;
  selectedIndices?: number[];
}

/** Reasoning effort levels accepted by native runtimes (no "off" — that is customer-agent only). */
export type NativeReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Model a turn should run on. `providerID` is required by runtimes that namespace models per provider (opencode). */
export interface RuntimeModelSelection {
  id: string;
  providerID?: string;
}

/** A model offered by a runtime's own connection, as surfaced in the composer model picker. */
export interface RuntimeModelInfo {
  id: string;
  providerID?: string;
  providerDisplayName?: string;
  displayName?: string;
  description?: string;
  current?: boolean;
  reasoningEfforts?: NativeReasoningEffort[];
}

/**
 * Per-turn values supplied by the shared native runtime broker. They are kept
 * separate from the session policy because a policy update must not alter an
 * already admitted turn.
 */
export interface RuntimeRunOptions {
  /** Broker-only, after matching this scheduled occurrence to the admitted queue item. */
  scheduledFullAccess?: boolean;
  /** Broker-owned directory for standalone CA history lookup. */
  historyRecall?: { socketPath: string; threadKey: string; recordId: string };
  /** ZCode and OpenCode use null to clear a previous turn's scoped Todo MCP configuration. */
  todoMcp?: import("./execution/runtime-tool-injection").NativeTodoMcpConfiguration | null;
  permissionMode?: ToolPermissionMode;
  brokerRunId?: string;
  /** Gateway-local options reference for a hosted CA turn. */
  hostedCaRunToken?: string;
  /** Cancels delivery before a hosted CA has received its admitted turn. */
  hostedCaSignal?: AbortSignal;
  profileId?: string;
  model?: RuntimeModelSelection;
  reasoningEffort?: NativeReasoningEffort;
  codexMode?: "default" | "plan";
  attachments?: PromptAttachment[];
  goal?: {
    id: string;
    objective: string;
  };
}

export type NativeRunOverrides = { botMemoryId?: string; roleIds?: string[]; allowBotTools?: false | "self" | "delegate" } & Pick<RuntimeRunOptions, "model" | "reasoningEffort" | "attachments" | "codexMode" | "hostedCaRunToken" | "profileId">;

export interface NativeComposerCatalog {
  skills: Array<{ name: string; description: string; displayName?: string }>;
  files: string[];
}

export type RunAdmissionMode = "adapter-writer-lock" | "external-guidance";
export type RuntimeQuestionRoute = "native" | "native-with-receipt";

export interface AgentRuntimeAdapter {
  readonly runAdmissionMode?: RunAdmissionMode;
  questionRoute?(questionId: string): RuntimeQuestionRoute | undefined;
  createWorkspaceSessionPolicy?(context: WorkspaceSessionPolicyContext): WorkspaceSessionPolicy;
  readonly agentType: AgentType;
  health(): Promise<RuntimeHealth>;
  getCapabilities?(): Promise<import("@agent/core").RuntimeCapabilities>;
  discoverSessions(): Promise<UnifiedSessionSummary[]>;
  listWorkspaces?(query?: WorkspaceQuery): Promise<WorkspacePage<AgentWorkspace>>;
  listWorkspaceSessions?(
    workspaceId: string,
    query?: WorkspaceSessionQuery,
  ): Promise<WorkspacePage<UnifiedSessionSummary>>;
  listWorkspaceSessionsByPath?(
    cwd: string,
    query?: WorkspaceSessionQuery,
  ): Promise<WorkspacePage<UnifiedSessionSummary>>;
  importWorkspace?(
    path: string,
    name?: string,
  ): Promise<ImportAgentWorkspaceResult>;
  getSession(nativeSessionId: string): Promise<UnifiedSessionDetail>;
  /** Fresh admission/occupancy metadata without downloading the transcript. */
  getSessionSummary?(nativeSessionId: string): Promise<UnifiedSessionSummary>;
  /**
   * Source-paginated history window over the runtime's own protocol. When
   * implemented, it must serve ALL windowed query kinds (limit/before/after/
   * anchor) with one self-consistent ordinal space, because the renderer
   * treats cursors, historyIds and anchors as opaque but cross-referencing.
   * Must throw OPERATION_NOT_SUPPORTED when the runtime cannot serve it, so
   * callers fall back to getSession + in-memory pagination.
   */
  getSessionPaged?(nativeSessionId: string, query: SessionHistoryQuery): Promise<UnifiedSessionDetail>;
  getSessionToolResult?(
    nativeSessionId: string,
    ref: Pick<SessionToolResultRef, "turnId" | "itemId" | "revision">,
  ): Promise<SessionToolResultBody>;
  /** Query index over the same ordinal space as getSessionPaged; null when paging is unavailable. */
  getQueryIndex?(nativeSessionId: string): Promise<SessionQueryIndex | null>;
  getSessionWatchPath?(nativeSessionId: string): Promise<string | null>;
  create(options: CreateRuntimeSessionOptions): Promise<UnifiedSessionSummary>;
  restoreDraft?(summary: UnifiedSessionSummary): void;
  fork?(nativeSessionId: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary>;
  renameSession?(nativeSessionId: string, title: string): Promise<void>;
  setNativeMode?(nativeSessionId: string, preset: string): Promise<UnifiedSessionSummary>;
  setNativePermissionPreset?(nativeSessionId: string, preset: string): Promise<UnifiedSessionSummary>;
  getNativeGoal?(nativeSessionId: string): Promise<NativeSessionGoal | null>;
  listBackgroundJobs?(nativeSessionId: string): Promise<RuntimeBackgroundJob[]>;
  getBackgroundJobOutput?(nativeSessionId: string, jobId: string): Promise<RuntimeBackgroundJobOutput>;
  stopBackgroundJob?(nativeSessionId: string, jobId: string): Promise<RuntimeBackgroundJobStopResult>;
  mutateNativeGoal?(nativeSessionId: string, mutation: NativeGoalMutation): Promise<NativeSessionGoal | null>;
  run(
    nativeSessionId: string,
    input: string,
    images?: string[],
    agentIds?: string[],
    agentName?: string,
    options?: RuntimeRunOptions,
  ): AsyncIterable<AgentEvent>;
  readonly supportsImageSteering?: boolean;
  readonly supportsFileSteering?: boolean;
  steer?(nativeSessionId: string, input: string, messageId?: string, images?: string[], attachments?: RuntimeRunOptions["attachments"]): Promise<boolean>;
  abort(nativeSessionId: string): Promise<void>;
  release?(nativeSessionId: string): Promise<void>;
  answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean>;
  archiveSession?(nativeSessionId: string): Promise<void>;
  delete?(nativeSessionId: string): Promise<void>;
  /** Models the runtime's own connection offers; undefined when the runtime cannot enumerate them. */
  listModels?(): Promise<RuntimeModelInfo[]>;
  getComposerCatalog?(cwd: string, fileQuery?: string): Promise<NativeComposerCatalog>;
  requestComposerPrediction?(nativeSessionId: string, turnId: string): Promise<string | null>;
  dispose?(): Promise<void>;
}

export class RuntimeSessionError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_SESSION_ID"
      | "SESSION_NOT_FOUND"
      | "BACKGROUND_JOB_NOT_FOUND"
      | "SESSION_OCCUPIED"
      | "SESSION_ALREADY_RUNNING"
      | "RUNTIME_UNAVAILABLE"
      | "OPERATION_NOT_SUPPORTED"
      | "APPROVAL_EXPIRED"
      | "QUESTION_ANSWER_FAILED"
      | "CODEX_SESSION_VERSION_INCOMPATIBLE"
      | "STALE_SESSION_ANCHOR"
      | "STALE_THREAD"
      | "NATIVE_GOAL_CONFLICT"
      | "NATIVE_PROTOCOL_ERROR",
  ) {
    super(message);
    this.name = "RuntimeSessionError";
  }
}
