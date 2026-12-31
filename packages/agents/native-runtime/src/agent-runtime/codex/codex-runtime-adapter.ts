import type { SessionForkPoint } from "@agent/core";
import { logGlobal } from "@agent/core";
import { execFile } from "node:child_process";
import { realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  buildSessionQueryIndex,
  computeSessionHistoryRevision,
  CONTEXT_COMPACTION_PROGRESS_ID,
  decodeSessionHistoryAnchor,
  normalizeToolPermissionMode,
  parsePersistedQuestionReplies,
  questionReplyMatches,
  sessionHistoryMessageId,
  StaleSessionAnchorError,
  type AgentEvent,
  type Message,
  type MessageAttachment,
  type SessionHistoryQuery,
  type SessionHistoryWindow,
  type SessionQueryIndex,
  type SessionToolResultBody,
  type SessionToolResultRef,
  type ToolPermissionMode,
  type TokenUsage,
} from "@agent/core";
import { RunEventRecovery, eventDisconnect } from "../transport/run-event-recovery.js";
import { AsyncEventQueue } from "../transport/async-event-queue.js";
import { CodexAppServerClient, type RpcNotification, type RpcServerRequest } from "./transport/codex-app-server-client.js";
import type { CodexAppServerLaunchMode } from "./transport/codex-app-server-launcher.js";
import { CodexComposerPredictions, listCodexSkills, loadCodexComposerCatalog, parseCodexReviewTarget } from "./execution/codex-composer.js";
import { codexSkillPrompt, codexTraceHistoryId, parseExplicitSkillInvocation } from "./session/codex-session-format.js";
import { createCodexWorkspaceSessionPolicy } from "./session/codex-workspace-sessions.js";
import { CodexDesktopTools } from "./desktop/codex-desktop-tools.js";
import { CodexDesktopContinuation } from "./desktop/codex-desktop-continuation.js";
import { CodexTurnFileIndex } from "./history/codex-turn-file-index.js";
import { assertCodexTodoMcpReady, codexTodoMcpConfiguration, resumeCodexThreadWithTodo } from "./execution/codex-todo-mcp.js";
import { runtimeMcpExpectedTools, type NativeTodoMcpConfiguration } from "../execution/runtime-tool-injection.js";
import { codexAsyncQuestionId, codexQuestionHistory, codexQuestionReply, parseCodexAsyncQuestionId } from "./execution/codex-questions.js";
import {
  CodexRolloutActivityReader,
  CodexRolloutCommentaryReader,
  CodexRolloutUserMessageReader,
  codexAsyncNoticeText,
  readCodexRolloutFinalizingAnswer,
  type CodexRolloutActivity,
  type CodexRolloutFinalAnswer,
} from "./history/codex-rollout-activity.js";
import { parseImageDataUrls } from "../attachments/image-input.js";
import { listOpenSessionFiles } from "../transport/native-processes.js";
import { encodeUnifiedSessionId } from "../session/session-id.js";
import { workspacePageSize } from "../workspace/agent-workspace-index.js";
import type {
  AgentRuntimeAdapter,
  AgentWorkspace,
  CreateRuntimeSessionOptions,
  NativeComposerCatalog,
  NativeReasoningEffort,
  RuntimeHealth,
  RuntimeModelInfo,
  RuntimeQuestionAnswer,
  RuntimeRunOptions,
  UnifiedSessionDetail,
  UnifiedSessionSummary,
  WorkspacePage,
  WorkspaceQuery,
  WorkspaceSessionQuery,
} from "../types.js";
import { RuntimeSessionError } from "../types.js";
import { CodexSessionCompatibilityService } from "./session/codex-session-compatibility.js";
import type { CodexSessionDiskCatalog } from "./session/codex-session-disk-catalog.js";
import {
  MAX_LOCAL_IMAGE_BYTES,
  CODEX_CORE_INLINE_IMAGE_BUDGET_BYTES,
  CODEX_CORE_INLINE_IMAGE_MAX_SINGLE_BYTES,
  IMAGE_MIME_TYPES,
  loadCodexImageAttachment,
} from "./history/codex-images.js";
import {
  type CodexThread,
  type CodexTurn,
  type CodexItem,
  mergeGrowingCodexTurnItems,
  rolloutPaths,
  codexSessionTitle,
  codexSourceLabel,
} from "./session/codex-thread.js";
import {
  type PendingApproval,
  codexTurnPermissionOptions,
  codexApprovalResponse,
  describeCodexPermissionRequest,
} from "./execution/codex-permissions.js";
import { type CodexGoalTerminalState, readCodexGoalStatus, codexGoalTerminalMessage } from "./execution/codex-goals.js";
import { persistCodexImages, persistCodexFiles, codexPromptWithFiles } from "./execution/codex-attachments.js";
import { normalizeNativePageSize, nativeHistoryCursor, decodeNativeHistoryCursor } from "./history/codex-cursor.js";
import {
  codexUserImagePaths,
  mergeCodexSummaryUserMessages,
  mergeCodexGoalInput,
  codexSummaryTurnsToMessages,
  codexGeneratedImageTimeline,
  codexTurnsToMessages,
  isCodexExecutionMessage,
  codexLegacyFinalAgentMessage,
  isCodexCoreAgentMessage,
  codexAgentMessagePhase,
  mergeCodexRolloutCommentary,
} from "./history/codex-messages.js";
import {
  codexReasoningNotificationToEvent,
  codexProgressNotificationToEvent,
  codexItemToToolCall,
  codexItemToToolResult,
  isCodexInstantToolItem,
  codexTurnUsage,
  codexContextUsageEvent,
  lastCodexAgentText,
  codexPlanText,
} from "./execution/codex-events.js";
import { asRecord, readCodexErrorMessage, normalizeCodexError } from "./transport/codex-errors.js";
export { codexTurnPermissionOptions, codexApprovalResponse } from "./execution/codex-permissions.js";
export { normalizeCodexUserText } from "./history/codex-user-text.js";
export { codexTurnsToMessages } from "./history/codex-messages.js";
export { codexReasoningNotificationToEvent, codexProgressNotificationToEvent } from "./execution/codex-events.js";

const execFileAsync = promisify(execFile);
const CODEX_INTERRUPT_RECONCILE_MS = 30_000;
const CODEX_INTERRUPT_RECONCILE_RETRY_MS = 5_000;
const CODEX_INTERRUPT_TIMEOUT_MS = 60_000;
const STANDALONE_DISCOVERY_RESTART_INTERVAL_MS = 30_000;

interface CodexDiscoveryClient {
  readonly endpoint?: string | null;
  readonly pid?: number;
  readonly mode?: CodexAppServerLaunchMode | null;
  request<T>(method: string, params: unknown): Promise<T>;
  restart(): Promise<void>;
  dispose(): Promise<void>;
}

interface CodexProject {
  id: string;
  name: string;
  roots: Array<{ path: string }>;
  position: number;
  updatedAt: number;
}

type CodexRolloutHistoryReader = Pick<CodexRolloutUserMessageReader, "read"> & Partial<
  Pick<CodexRolloutUserMessageReader, "readSnapshot" | "readTimelineItems" | "readCompletionDurations" | "readGeneratedImages" | "cachedFileChanges">
>;

interface CodexRunUsage {
  completedTurnIds: Set<string>;
  startedTurnIds: Set<string>;
  inputTurnIds: Set<string>;
  initialTurnId?: string;
  awaitingCompaction?: boolean;
  completedPlanText?: string;
  pendingNotifications?: RpcNotification[];
  usage?: TokenUsage;
  partial: boolean;
}

interface CodexThreadRunSettings {
  model?: string;
  reasoningEffort?: string | null;
  thread?: { status?: { type?: string } };
}

export function codexThreadStatusToSessionStatus(
  statusType: unknown,
  ownedByUs = false,
  externallyActive = false,
): UnifiedSessionSummary["status"] {
  if (ownedByUs || externallyActive || statusType === "active") return "running";
  if (statusType === "systemError") return "failed";
  return "idle";
}

export function resolveCodexHome(
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): string {
  return resolve(environment.CODEX_HOME?.trim() || join(homeDir, ".codex"));
}

export class CodexRuntimeAdapter implements AgentRuntimeAdapter {
  readonly createWorkspaceSessionPolicy = createCodexWorkspaceSessionPolicy;
  questionRoute(questionId: string) {
    return parseCodexAsyncQuestionId(questionId) ? "native-with-receipt" as const : undefined;
  }

  readonly runAdmissionMode = "adapter-writer-lock" as const;

  readonly agentType = "codex" as const;
  readonly supportsImageSteering = true;
  readonly supportsFileSteering = true;
  private readonly client: CodexAppServerClient;
  private readonly sessionCompatibility?: CodexSessionCompatibilityService;
  private readonly discoveryClient: CodexDiscoveryClient;
  private readonly desktopTools: Pick<CodexDesktopTools, "connect"> | null;
  private readonly desktopContinuations = new Map<string, CodexDesktopContinuation>();
  private discoveryRefreshPromise: Promise<void> | null = null;
  private lastStandaloneDiscoveryRestartAt = Number.NEGATIVE_INFINITY;
  private readonly standaloneDiscoveryRestartIntervalMs: number;
  private readonly now: () => number;
  private readonly sessionRoot: string;
  private contextUsageRequestIndex = 0;
  private readonly codexHome: string;
  private readonly codexExecutable: string;
  private readonly unavailableError?: string;
  private readonly platform: NodeJS.Platform;
  private readonly imageStorageRoot: string;
  private readonly rolloutActivityReader: Pick<CodexRolloutActivityReader, "readMany">;
  private readonly rolloutCommentaryReader: Pick<CodexRolloutCommentaryReader, "read">;
  private readonly rolloutUserMessageReader: CodexRolloutHistoryReader;
  private readonly turnFileIndexes = new Map<string, CodexTurnFileIndex>();
  private readonly agentMessagePhases = new Map<string, "commentary" | "final_answer">();
  private readonly emittedInstantToolItems = new Map<string, Set<string>>();
  private readonly todoMcp = new Map<string, NativeTodoMcpConfiguration>();
  private readonly freshTodoThreads = new Set<string>();
  private readonly composerPredictions: CodexComposerPredictions;
  /** Flipped off permanently only when the app-server lacks the paginated turn protocol. */
  private nativePagingSupported = true;
  /** Progressive full-item hydration per session; the summary skeleton stays the ordinal source of truth. */
  private readonly pagedTurnItems = new Map<string, {
    turns: Map<string, CodexItem[]>;
    statuses: Map<string, string>;
    walkCursor?: string;
    exhausted: boolean;
  }>();
  /** Final responses observed on disk before Codex publishes task_complete. */
  private readonly finalizingAnswers = new Map<string, CodexRolloutFinalAnswer>();
  private readonly subscriptions = new Map<string, { recovery: RunEventRecovery; restoring: boolean }>();
  private readonly activeQueues = new Map<string, AsyncEventQueue<AgentEvent>>();
  private readonly pendingTodoRuns = new Map<string, AbortController>();
  private readonly activeTurnIds = new Map<string, string>();
  private readonly runUsages = new Map<string, CodexRunUsage>();
  private readonly locallyInterruptedTurnIds = new Map<string, string>();
  private readonly unconfirmedInterruptedTurnIds = new Map<string, string>();
  private readonly localInterruptionTimers = new Map<string, {
    turnId: string;
    reconcileTimer: ReturnType<typeof setTimeout>;
    timeoutTimer: ReturnType<typeof setTimeout>;
    retriedInterrupt: boolean;
  }>();
  private readonly activeBrokerRunIds = new Map<string, string>();
  private readonly activePermissionModes = new Map<string, ToolPermissionMode>();
  private readonly activeGoalThreads = new Set<string>();
  private readonly completedGoalTurns = new Set<string>();
  private readonly lastGoalTurnText = new Map<string, string>();
  private readonly goalTerminalStates = new Map<string, CodexGoalTerminalState>();
  private readonly ownedThreads = new Set<string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly asyncInputItems = new Set<string>();
  private readonly answeringAsyncInputs = new Set<string>();
  private readonly submittedAsyncInputs = new Set<string>();
  private readonly pendingAsyncInputs = new Map<string, {
    threadId: string;
    turnId: string;
    question: string;
  }>();
  private readonly workspaces = new Map<string, AgentWorkspace>();
  private workspaceSnapshot: WorkspacePage<AgentWorkspace> | null = null;

  constructor(options: {
    client?: CodexAppServerClient;
    sessionCatalog?: CodexSessionDiskCatalog;
    onSessionCatalogChanged?: () => void;
    threadHandoffs?: (sessionId: string) => { summaryText: string }[];
    discoveryClient?: CodexDiscoveryClient;
    desktopTools?: Pick<CodexDesktopTools, "connect"> | null;
    sessionRoot?: string;
    imageStorageRoot?: string;
    rolloutActivityReader?: Pick<CodexRolloutActivityReader, "readMany">;
    rolloutCommentaryReader?: Pick<CodexRolloutCommentaryReader, "read">;
    rolloutUserMessageReader?: CodexRolloutHistoryReader;
    codexExecutable?: string;
    environment?: NodeJS.ProcessEnv;
    homeDir?: string;
    platform?: NodeJS.Platform;
    unavailableError?: string;
    onApprovalResolved?: (questionId: string) => void;
    coreInlineImageBudgetBytes?: number;
    standaloneDiscoveryRestartIntervalMs?: number;
    now?: () => number;
  } = {}) {
    const environmentExecutable = options.environment === undefined
      ? process.env.AGENT_CODEX_BIN
      : options.environment.AGENT_CODEX_BIN;
    this.codexExecutable = options.codexExecutable?.trim()
      || environmentExecutable?.trim()
      || "codex";
    this.unavailableError = options.unavailableError?.trim()
      || options.environment?.AGENT_CODEX_RUNTIME_ERROR?.trim()
      || (options.environment === undefined
        ? process.env.AGENT_CODEX_RUNTIME_ERROR?.trim()
        : undefined);
    this.client = options.client ?? new CodexAppServerClient({
      executable: this.codexExecutable, environment: options.environment,
      hasActiveTurns: () => this.activeTurnIds.size > 0
        || Array.from(this.runUsages.values()).some(run => run.awaitingCompaction && !run.pendingNotifications),
      onDrainReconnect: () => this.freshTodoThreads.clear(),
    });
    this.discoveryClient = options.discoveryClient
      ?? new CodexAppServerClient({ executable: this.codexExecutable, environment: options.environment });
    this.codexHome = resolveCodexHome(options.environment, options.homeDir);
    this.composerPredictions = new CodexComposerPredictions(this.client);
    this.sessionRoot = options.sessionRoot ?? join(this.codexHome, "sessions");
    this.imageStorageRoot = options.imageStorageRoot ?? join(this.codexHome, "agentroam-images");
    this.platform = options.platform ?? process.platform;
    // macOS already continues Desktop threads through its app-server endpoint.
    // The app-tools bridge only compensates for Windows' stdio-only Desktop.
    this.desktopTools = this.platform === "win32"
      ? options.desktopTools === undefined
        ? new CodexDesktopTools({ environment: options.environment, platform: this.platform })
        : options.desktopTools
      : null;
    this.rolloutActivityReader = options.rolloutActivityReader ?? new CodexRolloutActivityReader();
    this.rolloutCommentaryReader = options.rolloutCommentaryReader ?? new CodexRolloutCommentaryReader();
    this.rolloutUserMessageReader = options.rolloutUserMessageReader ?? new CodexRolloutUserMessageReader();
    this.standaloneDiscoveryRestartIntervalMs = Math.max(
      0,
      options.standaloneDiscoveryRestartIntervalMs ?? STANDALONE_DISCOVERY_RESTART_INTERVAL_MS,
    );
    this.now = options.now ?? Date.now;
    this.client.onNotification((message) => this.handleNotification(message));
    this.client.setServerRequestHandler((message) => this.handleServerRequest(message));
    this.client.onExit((error, mode) => {
      this.freshTodoThreads.clear();
      for (const [id, queue] of this.activeQueues) {
        if (this.desktopContinuations.has(id)) continue;
        const turnId = this.activeTurnIds.get(id);
        if (turnId && (mode === "shared" || mode === "desktop") && !this.activeGoalThreads.has(id)) {
          this.restoreTurn(id, turnId, mode, queue);
          continue;
        }
        queue.push({ type: "error", code: "NATIVE_PROTOCOL_ERROR", message: error.message, ...this.runUsageMetadata(id) });
        queue.close();
      }
    });
    this.onApprovalResolved = options.onApprovalResolved;
    this.threadHandoffs = options.threadHandoffs;
    this.coreInlineImageBudgetBytes = options.coreInlineImageBudgetBytes
      ?? CODEX_CORE_INLINE_IMAGE_BUDGET_BYTES;
    if (options.sessionCatalog) {
      this.sessionCompatibility = new CodexSessionCompatibilityService(
        { getSession: nativeSessionId => this.readPrimarySession(nativeSessionId) },
        options.sessionCatalog,
        options.onSessionCatalogChanged,
      );
      this.sessionCompatibility.start();
    }
  }

  private restoreTurn(threadId: string, turnId: string, mode: "desktop" | "shared", queue: AsyncEventQueue<AgentEvent>) {
    const subscription = this.subscriptions.get(threadId) ?? {
      recovery: new RunEventRecovery("Codex", event => queue.push(event)), restoring: false,
    };
    if (subscription.restoring) return;
    this.subscriptions.set(threadId, subscription);
    subscription.restoring = true;
    const current = () => this.activeQueues.get(threadId) === queue && this.activeTurnIds.get(threadId) === turnId;
    void subscription.recovery.restore(async signal => {
      if (!current()) return;
      const { thread } = await this.client.rejoin<{ thread: CodexThread }>(mode, threadId, turnId, signal);
      signal.throwIfAborted();
      if (!current()) return;
      const turn = thread?.id === threadId && thread.turns.find(item => item.id === turnId);
      if (!turn) throw eventDisconnect("Codex");
      if (turn.status === "inProgress" && thread.status?.type === "active") return;
      if (!["completed", "failed", "interrupted"].includes(turn.status)) throw eventDisconnect("Codex");
      this.handleNotification({ method: "turn/completed", params: { threadId, turn } });
    }).catch(error => {
      if (!current() || subscription.recovery.stopped) return;
      queue.push({ type: "error", code: "RUNTIME_UNAVAILABLE", message: error instanceof Error ? error.message : eventDisconnect("Codex").message,
        ...this.runUsageMetadata(threadId) });
      queue.close();
    }).finally(() => { subscription.restoring = false; });
  }

  private readonly onApprovalResolved?: (questionId: string) => void;
  private readonly threadHandoffs?: (sessionId: string) => { summaryText: string }[];
  private readonly coreInlineImageBudgetBytes: number;

  async getCapabilities() {
    return { promptFileAttachments: true };
  }

  async health(): Promise<RuntimeHealth> {
    if (this.unavailableError) {
      return {
        agentType: this.agentType,
        available: false,
        label: "Codex",
        error: this.unavailableError,
      };
    }
    try {
      const { stdout } = await execFileAsync(this.codexExecutable, ["--version"], { encoding: "utf8", timeout: 5000 });
      return {
        agentType: this.agentType, available: true, label: "Codex", version: stdout.trim(),
        capabilities: await this.getCapabilities(),
        connectionMode: this.client.mode ?? this.discoveryClient.mode ?? null,
        connectionEndpoint: this.client.mode ? this.client.endpoint : this.discoveryClient.endpoint ?? null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logGlobal("info", "codex-adapter", "Codex availability probe failed", error, { message });
      return {
        agentType: this.agentType,
        available: false,
        label: "Codex",
        error: message,
      };
    }
  }

  /** Models offered by the connected codex account, as reported by the app-server. */
  async listModels(): Promise<RuntimeModelInfo[]> {
    this.ensureAvailable();
    const response = await this.client.request<{
      data?: Array<{
        id?: string;
        displayName?: string;
        description?: string | null;
        hidden?: boolean;
        supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
      }>;
    }>("model/list", {});
    return (response.data ?? [])
      .filter((model) => typeof model.id === "string" && model.id !== "" && !model.hidden)
      .map((model) => ({
        id: model.id!,
        displayName: model.displayName || model.id!,
        ...(model.description ? { description: model.description } : {}),
        ...(Array.isArray(model.supportedReasoningEfforts) && model.supportedReasoningEfforts.length > 0
          ? {
              reasoningEfforts: model.supportedReasoningEfforts
                .map((entry) => entry.reasoningEffort)
                .filter((effort): effort is NativeReasoningEffort =>
                  effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" || effort === "max",
                ),
            }
          : {}),
      }));
  }

  getComposerCatalog(cwd: string, fileQuery?: string): Promise<NativeComposerCatalog> {
    if (fileQuery === undefined) this.ensureAvailable();
    return loadCodexComposerCatalog(this.client, cwd, fileQuery);
  }

  requestComposerPrediction(nativeSessionId: string, turnId: string): Promise<string | null> {
    return this.composerPredictions.request(nativeSessionId, turnId);
  }

  async discoverSessions(): Promise<UnifiedSessionSummary[]> {
    this.ensureAvailable();
    await this.refreshDiscoveryConnection();
    const openFiles = await listOpenSessionFiles("codex", this.sessionRoot, {
      excludePids: this.ownedClientPids(),
      idleAfterMs: null,
      platform: this.platform,
    });
    const threads: CodexThread[] = [];
    let cursor: string | null = null;
    do {
      const response: {
        data: CodexThread[];
        nextCursor: string | null;
      } = await this.discoveryClient.request("thread/list", {
        cursor,
        limit: 200,
        // Omitting this filter lists only the app-server's configured provider.
        modelProviders: [],
        sortKey: "recency_at",
        sortDirection: "desc",
      });
      threads.push(...response.data);
      cursor = response.nextCursor;
    } while (cursor);
    const rolloutActivities = await this.rolloutActivityReader.readMany(
      this.platform === "win32" ? rolloutPaths(threads, this.platform) : openFiles,
    );
    const primary = threads.map((thread) => this.toSummary(thread, openFiles, rolloutActivities, this.discoveryClient));
    return this.sessionCompatibility?.supplement(primary, rolloutActivities) ?? primary;
  }

  async listWorkspaces(query: WorkspaceQuery = {}): Promise<WorkspacePage<AgentWorkspace>> {
    this.ensureAvailable();
    if (!query.cursor && query.refresh) await this.refreshDiscoveryConnection();
    if (!query.cursor && !query.refresh && this.workspaceSnapshot) return this.workspaceSnapshot;
    try {
      const response = await this.discoveryClient.request<{ data: CodexProject[]; nextCursor: string | null }>(
        "project/list",
        {
          cursor: query.cursor ?? null,
          limit: workspacePageSize(query.limit),
          sortKey: "position",
          sortDirection: "asc",
        },
      );
      const data = response.data.map((project): AgentWorkspace => ({
        agentType: this.agentType,
        workspaceId: project.id,
        name: project.name,
        roots: project.roots.map((root) => root.path),
        order: project.position,
        updatedAt: new Date(project.updatedAt * 1000).toISOString(),
        source: "native",
      }));
      for (const workspace of data) this.workspaces.set(workspace.workspaceId, workspace);
      const page: WorkspacePage<AgentWorkspace> = {
        data,
        nextCursor: response.nextCursor,
        watermark: String(Math.max(0, ...response.data.map((project) => project.updatedAt))),
      };
      if (!query.cursor) this.workspaceSnapshot = page;
      return page;
    } catch (error) {
      if (!query.cursor && this.workspaceSnapshot) return { ...this.workspaceSnapshot, stale: true };
      throw normalizeCodexError(error);
    }
  }

  async listWorkspaceSessions(
    workspaceId: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    this.ensureAvailable();
    if (!query.cursor && query.refresh) await this.refreshDiscoveryConnection();
    const workspace = await this.findWorkspace(
      workspaceId,
      query.refresh === true || Boolean(query.cursor),
    );
    if (workspace.roots.length === 0) {
      return { data: [], nextCursor: null, watermark: workspace.updatedAt ?? null };
    }
    const response = await this.discoveryClient.request<{ data: CodexThread[]; nextCursor: string | null }>(
      "thread/list",
      {
        cursor: query.cursor ?? null,
        limit: workspacePageSize(query.limit),
        modelProviders: [],
        sortKey: "recency_at",
        sortDirection: "desc",
        cwd: workspace.roots,
      },
    );
    const openFiles = await listOpenSessionFiles("codex", this.sessionRoot, {
      excludePids: this.ownedClientPids(),
      idleAfterMs: null,
      platform: this.platform,
    });
    const rolloutActivities = await this.rolloutActivityReader.readMany(
      this.platform === "win32" ? rolloutPaths(response.data, this.platform) : openFiles,
    );
    return {
      data: response.data.map((thread) => this.toSummary(thread, openFiles, rolloutActivities, this.discoveryClient)),
      nextCursor: response.nextCursor,
      watermark: String(Math.max(0, ...response.data.map((thread) => thread.updatedAt))),
    };
  }

  async listWorkspaceSessionsByPath(
    cwd: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    this.ensureAvailable();
    if (!query.cursor && query.refresh) await this.refreshDiscoveryConnection();
    const response = await this.discoveryClient.request<{ data: CodexThread[]; nextCursor: string | null }>(
      "thread/list",
      {
        cursor: query.cursor ?? null,
        limit: workspacePageSize(query.limit),
        modelProviders: [],
        sortKey: "recency_at",
        sortDirection: "desc",
        cwd: [cwd],
      },
    );
    const openFiles = await listOpenSessionFiles("codex", this.sessionRoot, {
      excludePids: this.ownedClientPids(),
      idleAfterMs: null,
      platform: this.platform,
    });
    const rolloutActivities = await this.rolloutActivityReader.readMany(
      this.platform === "win32" ? rolloutPaths(response.data, this.platform) : openFiles,
    );
    return {
      data: response.data.map((thread) => this.toSummary(thread, openFiles, rolloutActivities, this.discoveryClient)),
      nextCursor: response.nextCursor,
      watermark: String(Math.max(0, ...response.data.map((thread) => thread.updatedAt))),
    };
  }

  async getSession(nativeSessionId: string): Promise<UnifiedSessionDetail> {
    if (this.sessionCompatibility?.compressedSummary(nativeSessionId)
      || this.sessionCompatibility?.isSupplemental(nativeSessionId)) {
      return this.sessionCompatibility.readSupplemental(nativeSessionId);
    }
    return this.readPrimarySession(nativeSessionId);
  }

  private async readPrimarySession(nativeSessionId: string): Promise<UnifiedSessionDetail> {
    this.ensureAvailable();
    const response = await this.client.request<{ thread: CodexThread }>("thread/read", {
      threadId: nativeSessionId,
      includeTurns: true,
    });
    this.clearUnconfirmedInterruptionIfTerminal(response.thread);
    this.reconcileAsyncInputs(nativeSessionId, response.thread.turns);
    const openFiles = await listOpenSessionFiles("codex", this.sessionRoot, {
      excludePids: this.ownedClientPids(),
      idleAfterMs: null,
      platform: this.platform,
    });
    const rolloutActivities = await this.rolloutActivityReader.readMany(
      this.platform === "win32" ? rolloutPaths([response.thread], this.platform) : openFiles,
    );
    const turns = await this.withGeneratedImages(
      await this.withCompletionDurations(response.thread.turns, response.thread.path),
      nativeSessionId,
      response.thread.path,
    );
    return {
      ...this.toSummary(response.thread, openFiles, rolloutActivities),
      messages: await codexTurnsToMessages(turns, { nativeSessionId }),
      events: [],
    };
  }

  async getSessionSummary(nativeSessionId: string): Promise<UnifiedSessionSummary> {
    const compressed = this.sessionCompatibility?.compressedSummary(nativeSessionId);
    if (compressed) return compressed;
    this.ensureAvailable();
    const response = await this.client.request<{ thread: CodexThread }>("thread/read", {
      threadId: nativeSessionId,
      includeTurns: false,
    });
    return this.toSummary(response.thread, new Set());
  }

  /**
   * Source-paginated history over the native turn protocol.
   *
   * The ordinal space counts visible user and assistant rows, including the
   * compaction marker. Tool-call carrier messages do not consume ordinals.
   * Every windowed query kind
   * (limit/before/after/anchor) and the query index MUST be served by this
   * path for the session; mixing with the legacy full-read space would
   * misalign cursors and anchors.
   */
  async getSessionPaged(nativeSessionId: string, query: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
    if (this.sessionCompatibility?.requiresLegacyHistory(nativeSessionId)) {
      throw new RuntimeSessionError("Catalog-only Codex history requires full session reading", "OPERATION_NOT_SUPPORTED");
    }
    this.ensureAvailable();
    if (!this.nativePagingSupported) {
      throw new RuntimeSessionError("Codex native history paging is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    const metadata = this.client.request<{ thread: CodexThread }>("thread/read", {
      threadId: nativeSessionId,
      includeTurns: false,
    });
    const occupancy = listOpenSessionFiles("codex", this.sessionRoot, {
      excludePids: this.ownedClientPids(),
      idleAfterMs: null,
      platform: this.platform,
    });
    let meta: { thread: CodexThread };
    let openFiles: Set<string>;
    let ascTurns: CodexTurn[];
    const readHandoffs = this.goalHandoffs(nativeSessionId);
    try {
      // Occupancy inspection is independent of native history. Do not put its
      // process scan between the metadata and summary reads on every click.
      [meta, openFiles, ascTurns] = await Promise.all([
        metadata,
        occupancy,
        metadata.then(({ thread }) => this.loadSummaryTurns(nativeSessionId, thread.path, readHandoffs)),
      ]);
    } catch (error) {
      throw this.normalizePagedError(error);
    }
    const rolloutActivities = await this.rolloutActivityReader.readMany(
      this.platform === "win32" ? rolloutPaths([meta.thread], this.platform) : openFiles,
    );
    let summary = this.toSummary(meta.thread, openFiles, rolloutActivities);

    const isLatestCorePage = query.view === "core" && !query.before && !query.after && !query.anchor;
    if (isLatestCorePage && summary.status === "running" && meta.thread.path) {
      const finalizing = await readCodexRolloutFinalizingAnswer(meta.thread.path, (candidate) => (
        Boolean(candidate.itemId) && ascTurns.find(turn => turn.id === candidate.turnId)?.items.some(item => (
          item.type === "agentMessage" && item.id === candidate.itemId && item.text === candidate.text
          && item.delivery !== "async" && item.phase !== "commentary"
        )) === true
      ));
      if (finalizing) this.finalizingAnswers.set(nativeSessionId, finalizing);
    }
    const reconciliation = this.reconcileFinalizingAnswer(nativeSessionId, ascTurns);
    ascTurns = reconciliation.turns;
    this.reconcileAsyncInputs(nativeSessionId, ascTurns);
    if (reconciliation.latestTurnFinalizing && summary.status === "running") {
      summary = { ...summary, status: "idle" };
    }
    // The skeleton: every visible conversation row in rollout order. This is
    // the entire ordinal space — cheap (tens of KB) and hydration-independent.
    const questionHistory = codexQuestionHistory(ascTurns, nativeSessionId);
    const skeleton: Array<{ turnId: string; role: "user" | "assistant"; compaction?: true }> = [];
    for (const turn of ascTurns) {
      const legacyFinalAgentMessage = codexLegacyFinalAgentMessage(turn);
      let hasFinalAnswer = false;
      const images = codexGeneratedImageTimeline(turn);
      for (const item of turn.items ?? []) {
        if (item.type === "userMessage") {
          if (images.beforeInput(item)) skeleton.push({ turnId: turn.id, role: "assistant" });
          skeleton.push({ turnId: turn.id, role: "user" });
          hasFinalAnswer = false;
        } else if (item.type === "contextCompaction") skeleton.push({ turnId: turn.id, role: "assistant", compaction: true });
        else if (item.id && questionHistory.has(item.id)) {
          skeleton.push(...questionHistory.get(item.id)!.map(() => ({ turnId: turn.id, role: "assistant" as const })));
        } else if (codexPlanText(item)) {
          skeleton.push({ turnId: turn.id, role: "assistant" });
        } else if (codexAsyncNoticeText(item)) {
          skeleton.push({ turnId: turn.id, role: "assistant" });
        } else if (isCodexCoreAgentMessage(item, turn.status, legacyFinalAgentMessage)
          && typeof item.text === "string" && item.text.trim()) {
          skeleton.push({ turnId: turn.id, role: "assistant" });
          hasFinalAnswer = true;
        }
      }
      if (!hasFinalAnswer && images.remaining().paths.length) {
        skeleton.push({ turnId: turn.id, role: "assistant" });
      }
    }
    const skeletonMessages = codexSummaryTurnsToMessages(ascTurns, undefined, nativeSessionId, questionHistory);
    const revision = computeSessionHistoryRevision(skeletonMessages);

    if (query.view === "trace" && query.turnId) {
      if (!query.revision || query.revision !== revision) {
        throw new RuntimeSessionError("Session history changed; reload the core page", "STALE_SESSION_ANCHOR");
      }
      const turn = ascTurns.find((candidate) => candidate.id === query.turnId);
      if (!turn) {
        throw new RuntimeSessionError("Session history turn changed; reload the core page", "STALE_SESSION_ANCHOR");
      }
      await this.hydrateTurnRange(nativeSessionId, ascTurns, turn.id, turn.id, {
        refreshTurnId: ascTurns.at(-1)?.id === turn.id ? turn.id : undefined,
        preserveRefreshedItems: summary.status === "running",
        singleTurnPage: ascTurns.at(-1)?.id === turn.id,
      });
      let hydratedItems = this.pagedTurnItems.get(nativeSessionId)?.turns.get(turn.id) ?? turn.items ?? [];
      if (meta.thread.path) {
        const commentary = await this.rolloutCommentaryReader.read(meta.thread.path, turn.id);
        hydratedItems = mergeCodexRolloutCommentary(hydratedItems, commentary,
          turn.items.filter(item => item.type === "contextCompaction" || codexAsyncNoticeText(item)));
      }
      const hydratedTurn = {
        ...turn,
        items: mergeCodexGoalInput(hydratedItems, turn.items.find(item => item.isGoal === true), readHandoffs),
        generatedImagePaths: undefined,
      };
      if (turn.status === "completed") {
        const index = this.startFileIndex(nativeSessionId, turn.id);
        for (const item of hydratedItems) if (item.type === "fileChange") index.record(item);
      }
      const messages = (await codexTurnsToMessages([hydratedTurn], {
        nativeSessionId,
        noticeAnchors: true,
        toolResultMode: "lazy",
        revision,
        reasoningMaxBytes: 4 * 1024,
        toolArgumentsMaxBytes: 2 * 1024,
      })).filter(isCodexExecutionMessage);
      return {
        ...summary,
        messages,
        events: [],
        history: {
          nextCursor: null,
          hasMore: false,
          pageSize: 0,
          totalItems: skeleton.length,
          kind: "anchored",
          revision,
          delivery: "trace",
        },
      };
    }

    const { start, end, kind } = this.selectNativeRange(skeleton, query, revision);
    const firstTurnId = skeleton[start]?.turnId;
    const lastTurnId = end > start ? skeleton[end - 1].turnId : undefined;
    const idxA = ascTurns.findIndex((turn) => turn.id === firstTurnId);
    const idxB = ascTurns.findIndex((turn) => turn.id === lastTurnId);
    const selectedSummaryTurns = idxA >= 0 && idxB >= idxA
      ? ascTurns.slice(idxA, idxB + 1)
      : [];

    if (query.view === "core") {
      const imageAttachments = await this.loadCoreImageAttachments(selectedSummaryTurns, query.imageView === "source");
      const messages = codexSummaryTurnsToMessages(selectedSummaryTurns, imageAttachments, nativeSessionId, questionHistory);
      // The first input owns the whole turn, including subsequent steered segments.
      for (const message of messages) {
        const trace = message.presentation?.executionTrace;
        if (message.role !== "user" || !trace || trace.segmentIndex) continue;
        const durable = meta.thread.path
          ? this.rolloutUserMessageReader.cachedFileChanges?.(meta.thread.path, trace.turnId) : undefined;
        const changes = durable ?? this.turnFileIndexes.get(JSON.stringify([nativeSessionId, trace.turnId]))?.snapshot();
        if (changes) trace.fileChanges = changes;
      }
      this.assignNativeHistoryIds(messages, skeleton, start, end);
      return {
        ...summary,
        messages,
        events: [],
        history: {
          ...this.nativeHistoryWindow(start, end, skeleton.length, kind, revision),
          delivery: "core",
        },
      };
    }

    if (query.view === "trace" && query.revision && query.revision !== revision) {
      throw new RuntimeSessionError("Session history changed; reload the core page", "STALE_SESSION_ANCHOR");
    }

    if (firstTurnId && lastTurnId) {
      await this.hydrateTurnRange(nativeSessionId, ascTurns, firstTurnId, lastTurnId, {
        refreshTurnId: end === skeleton.length ? lastTurnId : undefined,
        preserveRefreshedItems: summary.status === "running",
      });
    }

    const state = this.pagedTurnItems.get(nativeSessionId);
    // Older Codex versions omit the goal input from full hydration.
    const windowTurns = selectedSummaryTurns.map((turn) => ({
      ...turn,
      items: mergeCodexGoalInput(
        state?.turns.get(turn.id) ?? turn.items ?? [],
        turn.items?.find(item => item.isGoal === true),
        readHandoffs,
      ),
    }));
    const messages = await codexTurnsToMessages(windowTurns, {
      nativeSessionId, questionHistory,
      ...(query.view === "trace" ? {
        toolResultMode: "lazy",
        revision,
        reasoningMaxBytes: 4 * 1024,
        toolArgumentsMaxBytes: 2 * 1024,
      } : {}),
    });
    this.assignNativeHistoryIds(messages, skeleton, start, end);

    return {
      ...summary,
      messages,
      events: [],
      history: {
        ...this.nativeHistoryWindow(start, end, skeleton.length, kind, revision),
        delivery: query.view === "trace" ? "trace" : "legacy-full",
      },
    };
  }

  async getSessionToolResult(
    nativeSessionId: string,
    ref: Pick<SessionToolResultRef, "turnId" | "itemId" | "revision">,
  ): Promise<SessionToolResultBody> {
    this.ensureAvailable();
    if (!this.nativePagingSupported) {
      throw new RuntimeSessionError("Codex native history paging is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    let ascTurns: CodexTurn[];
    try {
      ascTurns = await this.loadSummaryTurns(nativeSessionId);
    } catch (error) {
      throw this.normalizePagedError(error);
    }
    ascTurns = this.reconcileFinalizingAnswer(nativeSessionId, ascTurns).turns;
    const revision = computeSessionHistoryRevision(codexSummaryTurnsToMessages(ascTurns, undefined, nativeSessionId));
    if (revision !== ref.revision) {
      throw new RuntimeSessionError("Session history changed; reload the tool result", "STALE_SESSION_ANCHOR");
    }
    const turn = ascTurns.find((candidate) => candidate.id === ref.turnId);
    if (!turn) throw new RuntimeSessionError("Codex turn not found", "SESSION_NOT_FOUND");
    await this.hydrateTurnRange(nativeSessionId, ascTurns, turn.id, turn.id);
    const item = this.pagedTurnItems.get(nativeSessionId)?.turns.get(turn.id)?.find(
      (candidate) => candidate.id === ref.itemId,
    );
    const result = codexItemToToolResult(item);
    if (!result) throw new RuntimeSessionError("Codex tool result not found", "SESSION_NOT_FOUND");
    return {
      turnId: turn.id,
      itemId: ref.itemId,
      revision,
      byteSize: Buffer.byteLength(result.content, "utf8"),
      ...(result.isError === undefined ? {} : { isError: result.isError }),
      content: result.content,
    };
  }

  /**
   * Query index over the same skeleton space as getSessionPaged, so search
   * pageTokens (anchors) decode against the revision the history pages serve.
   */
  async getQueryIndex(nativeSessionId: string): Promise<SessionQueryIndex | null> {
    if (this.sessionCompatibility?.requiresLegacyHistory(nativeSessionId)) return null;
    this.ensureAvailable();
    if (!this.nativePagingSupported) return null;
    let ascTurns: CodexTurn[];
    try {
      ascTurns = await this.loadSummaryTurns(nativeSessionId);
    } catch (error) {
      throw this.normalizePagedError(error);
    }
    ascTurns = this.reconcileFinalizingAnswer(nativeSessionId, ascTurns).turns;
    const skeletonMessages = codexSummaryTurnsToMessages(ascTurns, undefined, nativeSessionId);
    return buildSessionQueryIndex(
      encodeUnifiedSessionId(this.agentType, nativeSessionId),
      skeletonMessages,
    );
  }

  private nativeHistoryWindow(
    start: number,
    end: number,
    totalItems: number,
    kind: "latest" | "anchored",
    revision: string,
  ): SessionHistoryWindow {
    return {
      nextCursor: start > 0 ? nativeHistoryCursor(start) : null,
      hasMore: start > 0,
      pageSize: Math.max(0, end - start),
      totalItems,
      olderCursor: start > 0 ? nativeHistoryCursor(start) : null,
      newerCursor: end < totalItems ? nativeHistoryCursor(end) : null,
      kind,
      revision,
    };
  }

  /** History pages and the query index need the complete turn list in rollout order. */
  private async loadSummaryTurns(
    nativeSessionId: string,
    knownRolloutPath?: string | null,
    readHandoffs = this.goalHandoffs(nativeSessionId),
  ): Promise<CodexTurn[]> {
    const turns: CodexTurn[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const page: { data?: CodexTurn[]; nextCursor?: string | null } = await this.client.request("thread/turns/list", {
        threadId: nativeSessionId,
        itemsView: "summary",
        limit: 100,
        sortDirection: "desc",
        ...(cursor ? { cursor } : {}),
      });
      turns.push(...(page.data ?? []));
      const nextCursor = page.nextCursor;
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        throw new RuntimeSessionError("Codex history returned a repeated turn cursor", "NATIVE_PROTOCOL_ERROR");
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    turns.reverse();
    let rolloutPath = knownRolloutPath;
    if (rolloutPath === undefined) {
      const detail = await this.client.request<{ thread: CodexThread }>("thread/read", {
        threadId: nativeSessionId,
        includeTurns: false,
      });
      rolloutPath = detail.thread.path;
    }
    if (!rolloutPath) return this.withGeneratedImages(turns, nativeSessionId, rolloutPath);
    const snapshot = await this.rolloutUserMessageReader.readSnapshot?.(rolloutPath);
    const userMessages = snapshot?.userMessages ?? await this.rolloutUserMessageReader.read(rolloutPath);
    const merged = mergeCodexSummaryUserMessages(turns, userMessages, readHandoffs);
    const timelineItems = snapshot?.timelineItems ?? await this.rolloutUserMessageReader.readTimelineItems?.(rolloutPath) ?? [];
    const byTurnId = new Map(merged.map(turn => [turn.id, turn]));
    for (const message of [...timelineItems].reverse()) {
      const turn = byTurnId.get(message.turnId);
      if (!turn) continue;
      const existing = turn.items.findIndex(item => item.id === message.item.id);
      const item = existing >= 0 ? { ...turn.items[existing], ...message.item } : message.item;
      if (existing >= 0) {
        turn.items.splice(existing, 1);
      }
      const userIndex = turn.items.findIndex(item => item.type === "userMessage" && item.id === message.afterUserItemId);
      const lastUserIndex = turn.items.reduce((found, item, index) => item.type === "userMessage" ? index : found, -1);
      const beforeInput = item.type === "contextCompaction" && !message.afterUserItemId;
      turn.items.splice(beforeInput ? 0 : (userIndex >= 0 ? userIndex : lastUserIndex) + 1, 0, item);
    }
    return this.withGeneratedImages(
      await this.withCompletionDurations(merged, rolloutPath, snapshot?.completionDurations),
      nativeSessionId, rolloutPath, snapshot?.generatedImages,
    );
  }

  private async withGeneratedImages(
    turns: CodexTurn[],
    nativeSessionId: string,
    rolloutPath: string | null,
    knownImages?: Awaited<ReturnType<CodexRolloutUserMessageReader["readGeneratedImages"]>>,
  ): Promise<CodexTurn[]> {
    if (!nativeSessionId || basename(nativeSessionId) !== nativeSessionId || nativeSessionId === "." || nativeSessionId === "..") {
      return turns;
    }
    const fromRollout = knownImages ?? (rolloutPath
      ? await this.rolloutUserMessageReader.readGeneratedImages?.(rolloutPath)
      : undefined);
    const pathsByTurn = turns.map((turn) => {
      const images = new Map(fromRollout?.get(turn.id)?.map(({ path, afterUserItemId }) => [path, afterUserItemId]));
      let lastUserItemId: string | undefined;
      for (const item of turn.items ?? []) {
        if (item.type === "userMessage") lastUserItemId = item.id;
        if (item.type === "imageGeneration" && item.status === "completed"
          && typeof item.savedPath === "string" && !images.has(item.savedPath)) {
          images.set(item.savedPath, lastUserItemId);
        }
      }
      return images;
    });
    if (!pathsByTurn.some((paths) => paths.size)) return turns;

    const generatedRoot = join(this.codexHome, "generated_images");
    const threadRoot = join(generatedRoot, nativeSessionId);
    const canonicalRoot = await realpath(generatedRoot).catch(() => null);
    if (!canonicalRoot) return turns;
    const canonicalThreadRoot = join(canonicalRoot, nativeSessionId);
    return Promise.all(turns.map(async (turn, index) => {
      const images = new Map<string | undefined, string[]>();
      const seen = new Set<string>();
      for (const [path, afterUserItemId] of pathsByTurn[index]) {
        if (!isAbsolute(path) || !resolve(path).startsWith(threadRoot + sep)) continue;
        const canonicalPath = await realpath(path).catch(() => null);
        if (canonicalPath?.startsWith(canonicalThreadRoot + sep)
          && !seen.has(canonicalPath) && IMAGE_MIME_TYPES[extname(canonicalPath).toLowerCase()]) {
          const group = images.get(afterUserItemId) ?? [];
          group.push(canonicalPath);
          images.set(afterUserItemId, group);
          seen.add(canonicalPath);
        }
      }
      return images.size ? { ...turn, generatedImagePaths: images } : turn;
    }));
  }

  private goalHandoffs(nativeSessionId: string) {
    let handoffs: { summaryText: string }[] | undefined;
    return () => handoffs ??= this.threadHandoffs?.(encodeUnifiedSessionId(this.agentType, nativeSessionId)) ?? [];
  }

  private async withCompletionDurations(
    turns: CodexTurn[], rolloutPath: string | null, knownDurations?: Map<string, number>,
  ): Promise<CodexTurn[]> {
    const durations = knownDurations ?? (rolloutPath
      ? await this.rolloutUserMessageReader.readCompletionDurations?.(rolloutPath) : undefined);
    if (!durations) return turns;
    return turns.map((turn) => {
      const duration = durations.get(turn.id);
      return duration === undefined ? turn : { ...turn, completionDurationMs: duration };
    });
  }

  /**
   * Inline user-image attachments for a core history page within
   * CODEX_CORE_INLINE_IMAGE_BUDGET_BYTES, newest first. Everything older is
   * reported as an `omitted` attachment so the renderer can keep whatever it
   * already loaded and show a lightweight placeholder for the rest.
   */
  private async loadCoreImageAttachments(turns: CodexTurn[], sourcesOnly = false): Promise<Map<string, MessageAttachment>> {
    const newestFirstPaths: string[] = [];
    const seen = new Set<string>();
    for (const turn of [...turns].reverse()) {
      for (const path of [...(turn.generatedImagePaths?.values() ?? [])].flat().reverse()) {
        if (seen.has(path)) continue;
        seen.add(path);
        newestFirstPaths.push(path);
      }
      for (const item of [...(turn.items ?? [])].reverse()) {
        if (item.type !== "userMessage") continue;
        const entries = item.content as Array<Record<string, unknown>> | undefined;
        for (const path of codexUserImagePaths(entries)) {
          if (seen.has(path)) continue;
          seen.add(path);
          newestFirstPaths.push(path);
        }
      }
    }

    const attachments = new Map<string, MessageAttachment>();
    let remaining = this.coreInlineImageBudgetBytes;
    let inlined = 0;
    const deferred: Array<{ path: string; name: string; size: number }> = [];
    for (const path of newestFirstPaths) {
      const name = basename(path) || "image";
      const mimeType = IMAGE_MIME_TYPES[extname(path).toLowerCase()];
      if (!mimeType) {
        attachments.set(path, { type: "image", name, unavailable: true });
        continue;
      }
      let size = -1;
      try {
        const fileStat = await stat(path);
        size = fileStat.isFile() ? fileStat.size : -1;
      } catch {
        size = -1;
      }
      if (size < 0 || size > MAX_LOCAL_IMAGE_BYTES) {
        attachments.set(path, { type: "image", name, unavailable: true });
        continue;
      }
      if (sourcesOnly) {
        attachments.set(path, { type: "image", name, localImagePath: path });
        continue;
      }
      if (size > remaining) {
        deferred.push({ path, name, size });
        continue;
      }
      remaining -= size;
      inlined += 1;
      attachments.set(path, await loadCodexImageAttachment(path));
    }
    // Always show the newest reasonably-sized image even when it alone
    // exceeds the budget — it is the one users are most likely discussing.
    if (inlined === 0) {
      const fallback = deferred.find(({ size }) => size <= CODEX_CORE_INLINE_IMAGE_MAX_SINGLE_BYTES);
      if (fallback) {
        attachments.set(fallback.path, await loadCodexImageAttachment(fallback.path));
        deferred.splice(deferred.indexOf(fallback), 1);
      }
    }
    for (const { path, name } of deferred) {
      attachments.set(path, { type: "image", name, omitted: true });
    }
    return attachments;
  }

  private reconcileFinalizingAnswer(
    nativeSessionId: string,
    turns: CodexTurn[],
  ): { turns: CodexTurn[]; latestTurnFinalizing: boolean } {
    const finalizing = this.finalizingAnswers.get(nativeSessionId);
    if (!finalizing) return { turns, latestTurnFinalizing: false };
    const turnIndex = turns.findIndex((turn) => turn.id === finalizing.turnId);
    if (turnIndex < 0) {
      if (turns.length > 0 && turns.at(-1)?.id !== finalizing.turnId) {
        this.finalizingAnswers.delete(nativeSessionId);
      }
      return { turns, latestTurnFinalizing: false };
    }
    const turn = turns[turnIndex];
    const items = turn.items ?? [];
    const existingIndex = items.findIndex((item) => (
      item.type === "agentMessage"
      && (
        (finalizing.itemId && item.id === finalizing.itemId)
        || item.text === finalizing.text
      )
    ));
    if (
      existingIndex >= 0
      && items[existingIndex].text === finalizing.text
      && items[existingIndex].phase === "final_answer"
    ) {
      this.finalizingAnswers.delete(nativeSessionId);
      return { turns, latestTurnFinalizing: turnIndex === turns.length - 1 };
    }
    const nextItems = [...items];
    const reconciledItem: CodexItem = {
      type: "agentMessage",
      ...(finalizing.itemId ? { id: finalizing.itemId } : {}),
      text: finalizing.text,
      phase: "final_answer",
    };
    if (existingIndex >= 0) nextItems[existingIndex] = reconciledItem;
    else nextItems.push(reconciledItem);
    const nextTurns = [...turns];
    nextTurns[turnIndex] = { ...turn, items: nextItems };
    return {
      turns: nextTurns,
      latestTurnFinalizing: turnIndex === turns.length - 1,
    };
  }

  private selectNativeRange(
    skeleton: Array<{ turnId: string; role: "user" | "assistant" }>,
    query: SessionHistoryQuery,
    revision: string,
  ): { start: number; end: number; kind: "latest" | "anchored" } {
    const total = skeleton.length;
    const pageSize = normalizeNativePageSize(query.limit);
    const boundaryEnd = (start: number, size: number): number => {
      let end = Math.min(total, start + size);
      while (
        end < total
        && end > 0
        && skeleton[end]?.turnId === skeleton[end - 1]?.turnId
      ) end += 1;
      return end;
    };
    const boundaryStart = (nominal: number): number => {
      if (nominal <= 0 || nominal >= total) return Math.max(0, nominal);
      const turnId = skeleton[nominal]?.turnId;
      let start = nominal;
      while (start > 0 && skeleton[start - 1]?.turnId === turnId) start -= 1;
      return start;
    };
    if (query.anchor) {
      const target = decodeSessionHistoryAnchor(query.anchor, revision);
      if (target >= total || skeleton[target]?.role !== "user") {
        throw new StaleSessionAnchorError();
      }
      const nominalStart = Math.max(0, target - Math.floor(pageSize / 2));
      const start = boundaryStart(nominalStart);
      const requiredPageSize = Math.max(pageSize, target - start + 1);
      return { start, end: boundaryEnd(start, requiredPageSize), kind: "anchored" };
    }
    if (query.after) {
      const start = boundaryStart(decodeNativeHistoryCursor(query.after, total));
      return { start, end: boundaryEnd(start, pageSize), kind: "anchored" };
    }
    const end = decodeNativeHistoryCursor(query.before, total);
    const nominalStart = Math.max(0, end - pageSize);
    return { start: boundaryStart(nominalStart), end, kind: "latest" };
  }

  /**
   * Fetch full items for the window's turns. The walk always starts at the
   * rollout tail (desc) and resumes from the stored cursor for deeper pages;
   * newly appended turns reset the cursor so the fresh tail is re-walked.
   */
  private async hydrateTurnRange(
    nativeSessionId: string,
    ascTurns: CodexTurn[],
    firstTurnId: string,
    lastTurnId: string,
    options: { refreshTurnId?: string; preserveRefreshedItems?: boolean; singleTurnPage?: boolean } = {},
  ): Promise<void> {
    let state = this.pagedTurnItems.get(nativeSessionId);
    if (!state) {
      state = { turns: new Map<string, CodexItem[]>(), statuses: new Map(), walkCursor: undefined, exhausted: false };
      this.pagedTurnItems.set(nativeSessionId, state);
    }
    const cached = state;
    // A queued turn can start before the previous running snapshot is read
    // once more. Invalidate that snapshot even when it is no longer the tail.
    for (const turn of ascTurns) {
      const cachedStatus = cached.statuses.get(turn.id);
      if (cachedStatus !== undefined && cachedStatus !== turn.status) {
        cached.turns.delete(turn.id);
        cached.statuses.delete(turn.id);
        cached.walkCursor = undefined;
        cached.exhausted = false;
      }
    }
    if (ascTurns.length > 0 && !cached.turns.has(ascTurns[ascTurns.length - 1].id)) {
      cached.walkCursor = undefined;
      cached.exhausted = false;
    }
    const wanted = new Set<string>();
    let collecting = false;
    for (const turn of ascTurns) {
      if (turn.id === firstTurnId) collecting = true;
      if (collecting) wanted.add(turn.id);
      if (turn.id === lastTurnId) break;
    }
    const previousRefreshedItems = options.refreshTurnId && wanted.has(options.refreshTurnId)
      ? cached.turns.get(options.refreshTurnId)
      : undefined;
    if (options.refreshTurnId && wanted.has(options.refreshTurnId)) {
      // The latest turn keeps the same id while it grows and when it changes
      // from running to completed. Always refresh it so the final answer does
      // not remain stuck behind the last running snapshot.
      cached.turns.delete(options.refreshTurnId);
      cached.walkCursor = undefined;
      cached.exhausted = false;
    }
    if ([...wanted].every((turnId) => cached.turns.has(turnId))) return;
    let pages = 0;
    let cursor = cached.walkCursor;
    while (pages < 400) {
      const stillMissing = [...wanted].some((turnId) => !cached.turns.has(turnId));
      if ((!stillMissing && cached.walkCursor) || cached.exhausted) break;
      const page = await this.client.request<{ data?: CodexTurn[]; nextCursor?: string | null }>("thread/turns/list", {
        threadId: nativeSessionId,
        itemsView: "full",
        limit: options.singleTurnPage ? 1 : 5,
        sortDirection: "desc",
        ...(cursor ? { cursor } : {}),
      });
      const pageTurns = page.data ?? [];
      for (const turn of pageTurns) {
        if (cached.turns.has(turn.id)) continue;
        const items = turn.id === options.refreshTurnId
          && options.preserveRefreshedItems
          && previousRefreshedItems
          ? mergeGrowingCodexTurnItems(previousRefreshedItems, turn.items ?? [])
          : turn.items ?? [];
        cached.turns.set(turn.id, items);
        cached.statuses.set(turn.id, turn.status);
      }
      pages += 1;
      const next = page.nextCursor ?? undefined;
      if (!next || pageTurns.length === 0) {
        cached.exhausted = true;
        break;
      }
      cursor = next;
      cached.walkCursor = next;
    }
    if (cached.turns.size > 800) {
      this.pagedTurnItems.delete(nativeSessionId);
    }
  }

  /**
   * Ordinals follow the visible conversation rows in the skeleton. Compaction
   * markers keep their event identity. Tool-call and reasoning carriers take no ordinal.
   */
  private assignNativeHistoryIds(
    messages: Message[],
    skeleton: Array<{ role: "user" | "assistant"; compaction?: true }>,
    start: number,
    end: number,
  ): void {
    let pointer = start;
    for (const message of messages) {
      if (pointer >= end) break;
      const role = message.role;
      if (role !== "user" && role !== "assistant") continue;
      if (role === "assistant" && (
        message.toolCalls?.length
        || message.presentation?.reasoning
        || message.presentation?.agentMessagePhase === "commentary"
      )) continue;
      if (skeleton[pointer]?.role !== role) continue;
      const isCompaction = message.name === "__compaction_checkpoint__";
      if (Boolean(skeleton[pointer].compaction) !== isCompaction) continue;
      if (!isCompaction) message.historyId = sessionHistoryMessageId(pointer, message);
      pointer += 1;
    }
  }

  private normalizePagedError(error: unknown): RuntimeSessionError {
    if (error instanceof RuntimeSessionError && error.code !== "NATIVE_PROTOCOL_ERROR") {
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    const pagingCapabilityMissing = (
      /unknown method|method not found|unknown variant [`'"](?:thread\/(?:read|turns\/list)|summary|full|notLoaded)[`'"]|(?:^|\D)-32601(?:\D|$)/i
    ).test(message);
    if (pagingCapabilityMissing) {
      this.nativePagingSupported = false;
      return new RuntimeSessionError(
        `Codex native history paging failed: ${message}`,
        "OPERATION_NOT_SUPPORTED",
      );
    }

    const requestCannotPage = (
      /invalid (?:request|params?)|expected one of|failed to deserialize|thread (?:not loaded|not found)|(?:^|\D)-3260(?:0|2)(?:\D|$)/i
    ).test(message);
    if (requestCannotPage) {
      return new RuntimeSessionError(
        `Codex native history paging failed for this request: ${message}`,
        "OPERATION_NOT_SUPPORTED",
      );
    }
    return error instanceof RuntimeSessionError
      ? error
      : new RuntimeSessionError(message, "NATIVE_PROTOCOL_ERROR");
  }

  async getSessionWatchPath(nativeSessionId: string): Promise<string | null> {
    this.ensureAvailable();
    const response = await this.client.request<{ thread: CodexThread }>("thread/read", {
      threadId: nativeSessionId,
      includeTurns: false,
    });
    const candidate = response.thread.path;
    if (!candidate || !isAbsolute(candidate)) return null;
    try {
      const [rootPath, transcriptPath, transcriptStat] = await Promise.all([
        realpath(this.sessionRoot),
        realpath(candidate),
        stat(candidate),
      ]);
      const fromRoot = relative(resolve(rootPath), resolve(transcriptPath));
      if (transcriptStat.isFile() && fromRoot !== "" && !fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot)) {
        return transcriptPath;
      }
    } catch {
      // The native runtime can briefly report a path before the transcript exists.
    }
    return null;
  }

  async create(options: CreateRuntimeSessionOptions): Promise<UnifiedSessionSummary> {
    this.ensureAvailable();
    const injection = options.todoMcp ? codexTodoMcpConfiguration(options.todoMcp) : undefined;
    const response = await this.client.request<{ thread: CodexThread }>("thread/start", {
      cwd: options.cwd,
      threadSource: "customer-agent",
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(injection ? { config: injection.config } : {}),
    });
    if (injection && options.todoMcp) {
      if (options.todoMcp.readiness !== "background") {
        try { await assertCodexTodoMcpReady(this.client, response.thread.id, injection.serverName, undefined, runtimeMcpExpectedTools(options.todoMcp)); }
        catch (error) {
          await this.client.request("thread/unsubscribe", { threadId: response.thread.id }).catch(() => undefined);
          throw error;
        }
      }
      this.todoMcp.set(response.thread.id, { ...options.todoMcp, args: [...options.todoMcp.args], env: { ...options.todoMcp.env } });
      // A never-sent native thread may not have a rollout yet. Keep its
      // resident subscribed until the first real user turn. Optional MCPs
      // initialize natively without holding up creation or the first send.
      this.freshTodoThreads.add(response.thread.id);
    }
    await this.client.request("thread/name/set", {
      threadId: response.thread.id,
      name: options.title,
    }).catch(() => undefined);
    if (!injection) await this.client.request("thread/unsubscribe", { threadId: response.thread.id }).catch(() => undefined);
    this.sessionCompatibility?.registerPrimary(response.thread.id);
    return this.toSummary(
      { ...response.thread, name: options.title, projectId: response.thread.projectId ?? options.projectId },
      new Set(),
    );
  }

  async renameSession(nativeSessionId: string, title: string): Promise<void> {
    this.ensureAvailable();
    await this.client.request("thread/name/set", {
      threadId: nativeSessionId,
      name: title,
    });
  }

  async fork(nativeSessionId: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    this.ensureAvailable();
    const sourceResponse = await this.client.request<{ thread: CodexThread }>("thread/read", {
      threadId: nativeSessionId,
      includeTurns: Boolean(point),
    });
    if (point) {
      if (!point.turnId) throw new RuntimeSessionError("Codex Fork 需要已完成轮次 ID", "INVALID_SESSION_ID");
      const turn = sourceResponse.thread.turns.find((candidate) => candidate.id === point.turnId);
      if (!turn || turn.status !== "completed") {
        throw new RuntimeSessionError("该轮次不存在或尚未完成，请刷新会话后重试", "INVALID_SESSION_ID");
      }
    }
    const response = await this.client.request<{ thread: CodexThread }>("thread/fork", {
      threadId: nativeSessionId,
      ...(point ? { lastTurnId: point.turnId } : {}),
    });
    if (point) {
      const index = sourceResponse.thread.turns.findIndex((turn) => turn.id === point.turnId);
      const futureIds = new Set(sourceResponse.thread.turns.slice(index + 1).map((turn) => turn.id));
      if (response.thread.turns.some((turn) => futureIds.has(turn.id))) {
        await this.client.request("thread/archive", { threadId: response.thread.id });
        throw new RuntimeSessionError("当前 Codex 不支持按轮次 Fork，请升级运行时", "OPERATION_NOT_SUPPORTED");
      }
    }
    const sourceTitle = (
      sourceResponse.thread.name
      || sourceResponse.thread.preview
      || "Codex session"
    ).trim();
    const title = `${sourceTitle}（副本）`;
    await this.client.request("thread/name/set", {
      threadId: response.thread.id,
      name: title,
    });
    this.sessionCompatibility?.registerPrimary(response.thread.id);
    return this.toSummary({ ...response.thread, name: title }, new Set());
  }

  async archiveSession(nativeSessionId: string): Promise<void> {
    this.ensureAvailable();
    try {
      await this.client.request("thread/archive", { threadId: nativeSessionId });
    } catch (error) {
      // A stale thread can survive in the index after its rollout disappears.
      // It has no file to archive, but the caller can still hide the list entry.
      if (!(error instanceof RuntimeSessionError
        && error.code === "NATIVE_PROTOCOL_ERROR"
        && error.message === `no rollout found for thread id ${nativeSessionId}`)) throw error;
    }
  }

  async *run(
    nativeSessionId: string,
    input: string,
    images?: string[],
    _agentIds?: string[],
    _agentName?: string,
    options?: RuntimeRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (this.activeQueues.has(nativeSessionId)) {
      throw new RuntimeSessionError("Codex session is already running", "SESSION_ALREADY_RUNNING");
    }
    this.composerPredictions.clear(nativeSessionId);
    // The occupancy marker is advisory (lsof says the rollout file is open
    // elsewhere); the app-server writer lock is the authority. Attempt the
    // takeover so a stale marker does not block the send, and let a genuine
    // second writer fail the resume with SESSION_OCCUPIED below.
    const detail = await this.readPrimarySession(nativeSessionId);
    const compact = !options?.goal && /^\/compact$/i.test(input.trim());
    const review = options?.goal ? null : parseCodexReviewTarget(input);
    if ((compact || review) && detail.status === "running") {
      throw new RuntimeSessionError("请等待当前 Codex 回合结束", "SESSION_OCCUPIED");
    }
    if ((compact || review) && (images?.length || options?.attachments?.length)) {
      throw new RuntimeSessionError("请先移除附件，再执行 Codex 指令", "OPERATION_NOT_SUPPORTED");
    }
    const mountedMcp = this.todoMcp.get(nativeSessionId);
    const requestedMcp = options?.todoMcp ?? mountedMcp;
    // A never-sent thread already mounted its switch-scoped history tool at
    // creation. Keep that resident even if the host adds per-run Todo hints.
    const todoMcp = this.freshTodoThreads.has(nativeSessionId) && mountedMcp?.env.AGENTROAM_HISTORY_THREAD_KEY
      && mountedMcp.env.AGENTROAM_HISTORY_RECORD_ID === requestedMcp?.env.AGENTROAM_HISTORY_RECORD_ID
      ? mountedMcp : requestedMcp;
    const requiresTodoMcp = Boolean(todoMcp && todoMcp.readiness !== "background");
    if (requiresTodoMcp && detail.status === "running") {
      throw new RuntimeSessionError("Codex 会话正在运行，不能替换该会话的待办工具配置。", "SESSION_OCCUPIED");
    }
    const parsedImages = parseImageDataUrls(images);

    const queue = new AsyncEventQueue<AgentEvent>();
    const permissionMode = normalizeToolPermissionMode(options?.permissionMode);
    const todoPreparation = requiresTodoMcp ? new AbortController() : undefined;
    let imageDirectory: string | null = null;
    let imageDirectoryReferencedByTurn = false;
    let files: Awaited<ReturnType<typeof persistCodexFiles>> = null;
    let filesReferencedByTurn = false;
    let compactionStartTimer: ReturnType<typeof setTimeout> | undefined;
    this.activeQueues.set(nativeSessionId, queue);
    if (todoPreparation) this.pendingTodoRuns.set(nativeSessionId, todoPreparation);
    this.activePermissionModes.set(nativeSessionId, permissionMode);
    this.ownedThreads.add(nativeSessionId);
    if (options?.brokerRunId) this.activeBrokerRunIds.set(nativeSessionId, options.brokerRunId);
    try {
      files = await persistCodexFiles(options?.attachments, this.codexHome);
      let resumed: CodexThreadRunSettings | undefined;
      try {
        if (todoMcp) {
          if (this.freshTodoThreads.has(nativeSessionId)) {
            if (requiresTodoMcp) await assertCodexTodoMcpReady(this.client, nativeSessionId, codexTodoMcpConfiguration(todoMcp).serverName, todoPreparation?.signal, runtimeMcpExpectedTools(todoMcp));
          } else if (requiresTodoMcp) {
            await resumeCodexThreadWithTodo(this.client, nativeSessionId, todoMcp, todoPreparation?.signal);
          } else {
            // Cold threads pick up optional tools during their normal resume.
            // Loaded threads retain native rejoin semantics: no unsubscribe,
            // forced rebuild, readiness wait or background mutation races.
            resumed = await this.client.request<CodexThreadRunSettings>("thread/resume", {
              threadId: nativeSessionId, excludeTurns: true, config: codexTodoMcpConfiguration(todoMcp).config,
            });
          }
          this.todoMcp.set(nativeSessionId, { ...todoMcp, args: [...todoMcp.args], env: { ...todoMcp.env } });
        } else {
          resumed = await this.client.request<CodexThreadRunSettings>("thread/resume", { threadId: nativeSessionId, excludeTurns: true });
        }
      } catch (error) {
        if (requiresTodoMcp) throw error;
        if (!(error instanceof RuntimeSessionError) || error.code !== "SESSION_OCCUPIED" || !this.desktopTools) throw error;
        const connection = await this.desktopTools.connect(nativeSessionId, detail.cwd);
        if (!connection) throw new RuntimeSessionError(
          "原客户端仍持有此会话，且当前无法连接 Codex 桌面端。请保持桌面端运行后在原会话重试。", "SESSION_OCCUPIED",
        );
        if (parsedImages.length || options?.goal || options?.codexMode || compact || review || permissionMode !== "full-access") {
          connection.close();
          throw new RuntimeSessionError(
            "原会话由 Codex 桌面端执行：当前支持文字追问，并沿用原客户端权限。图片、目标任务或单独的审批模式请在原客户端处理。", "OPERATION_NOT_SUPPORTED",
          );
        }
        const continuation = new CodexDesktopContinuation(connection);
        this.desktopContinuations.set(nativeSessionId, continuation);
        // The desktop bridge can lose the receipt after sending. Keep the files
        // available to the original thread once we start the handoff.
        filesReferencedByTurn = files !== null;
        yield* continuation.run(codexPromptWithFiles(input, files?.references), options);
        return;
      }
      if ((compact || review) && resumed?.thread?.status?.type === "active") {
        throw new RuntimeSessionError("请等待当前 Codex 回合结束", "SESSION_OCCUPIED");
      }
      todoPreparation?.signal.throwIfAborted();
      if (options?.goal) {
        await this.client.request("thread/goal/set", {
          threadId: nativeSessionId,
          objective: options.goal.objective,
          status: "active",
        });
        this.activeGoalThreads.add(nativeSessionId);
      }
      const imageInputs = parsedImages.length > 0
        ? await persistCodexImages(parsedImages, this.imageStorageRoot).then((result) => {
            imageDirectory = result.directory;
            return result.inputs;
          })
        : [];
      const skillInvocation = review ? null : parseExplicitSkillInvocation(input);
      const skillPath = skillInvocation
        ? await this.resolveSkillPath(detail.cwd, skillInvocation.name)
        : null;
      const text = skillInvocation ? codexSkillPrompt(skillInvocation) : input;
      const runUsage: CodexRunUsage = {
        completedTurnIds: new Set(),
        startedTurnIds: new Set(),
        inputTurnIds: new Set(),
        pendingNotifications: [],
        ...(compact ? { awaitingCompaction: true } : {}),
        partial: false,
      };
      this.runUsages.set(nativeSessionId, runUsage);
      todoPreparation?.signal.throwIfAborted();
      if (this.pendingTodoRuns.get(nativeSessionId) === todoPreparation) this.pendingTodoRuns.delete(nativeSessionId);
      let turnId: string | undefined;
      if (compact) {
        await this.client.request("thread/compact/start", { threadId: nativeSessionId });
        compactionStartTimer = setTimeout(() => {
          if (runUsage.initialTurnId) return;
          queue.push({ type: "error", code: "NATIVE_PROTOCOL_ERROR", message: "Codex 未确认上下文压缩已开始" });
          queue.close();
        }, 10_000);
      } else if (review) {
        const response = await this.client.request<{ turn: { id: string } }>("review/start", {
          threadId: nativeSessionId, target: review, delivery: "inline",
        });
        turnId = response.turn.id;
      } else {
        let collaborationMode;
        if (options?.codexMode) {
          resumed ??= await this.client.request<CodexThreadRunSettings>("thread/resume", { threadId: nativeSessionId, excludeTurns: true });
          const model = options.model?.id || resumed?.model;
          if (!model) throw new RuntimeSessionError("请选择 Codex 模型后再切换计划模式", "OPERATION_NOT_SUPPORTED");
          collaborationMode = {
            mode: options.codexMode,
            settings: { model, reasoning_effort: options.reasoningEffort ?? resumed?.reasoningEffort ?? null, developer_instructions: null },
          };
        }
        const response = await this.client.request<{ turn: { id: string } }>("turn/start", {
          threadId: nativeSessionId,
          input: [
            { type: "text", text: codexPromptWithFiles(text, files?.references), text_elements: [] },
            ...(skillInvocation && skillPath ? [{ type: "skill", name: skillInvocation.name, path: skillPath }] : []),
            ...imageInputs,
          ],
          ...(options?.model?.id ? { model: options.model.id } : {}),
          ...(options?.reasoningEffort ? { effort: options.reasoningEffort } : {}),
          ...(collaborationMode ? { collaborationMode } : {}),
          ...codexTurnPermissionOptions(permissionMode, detail.cwd),
        }, undefined, requiresTodoMcp ? undefined : {
          threadId: nativeSessionId,
          excludeTurns: true,
          ...(todoMcp ? { config: codexTodoMcpConfiguration(todoMcp).config } : {}),
        });
        turnId = response.turn.id;
      }
      imageDirectoryReferencedByTurn = imageDirectory !== null;
      filesReferencedByTurn = files !== null;
      this.freshTodoThreads.delete(nativeSessionId);
      if (turnId) {
        runUsage.initialTurnId = turnId;
        runUsage.startedTurnIds.add(turnId);
      }
      // Notifications can precede the turn/start response. Replay only once the
      // response binds them to this run, so a late prior turn cannot settle it.
      const pendingNotifications = runUsage.pendingNotifications ?? [];
      runUsage.pendingNotifications = undefined;
      for (const notification of pendingNotifications) this.handleNotification(notification);
      if (turnId && !this.activeTurnIds.has(nativeSessionId) && !runUsage.completedTurnIds.has(turnId)) {
        this.activeTurnIds.set(nativeSessionId, turnId);
      }
      for await (const event of queue) yield event;
    } catch (error) {
      if (todoPreparation?.signal.aborted) {
        if (this.activeGoalThreads.has(nativeSessionId)) {
          await this.client.request("thread/goal/clear", { threadId: nativeSessionId }).catch(() => undefined);
        }
        yield { type: "turn_aborted" };
        return;
      }
      const normalized = normalizeCodexError(error);
      logGlobal("error", "codex-adapter", "codex turn failed", error, {
        nativeSessionId,
        code: normalized.code,
        message: normalized.message,
      });
      yield { type: "error", message: normalized.message, code: normalized.code, ...this.runUsageMetadata(nativeSessionId) };
    } finally {
      clearTimeout(compactionStartTimer);
      if (this.pendingTodoRuns.get(nativeSessionId) === todoPreparation) this.pendingTodoRuns.delete(nativeSessionId);
      this.desktopContinuations.get(nativeSessionId)?.close();
      this.desktopContinuations.delete(nativeSessionId);
      this.clearAsyncInputs(nativeSessionId);
      this.activeTurnIds.delete(nativeSessionId);
      this.emittedInstantToolItems.delete(nativeSessionId);
      this.runUsages.delete(nativeSessionId);
      this.clearLocalInterruptionTimer(nativeSessionId);
      this.locallyInterruptedTurnIds.delete(nativeSessionId);
      this.subscriptions.get(nativeSessionId)?.recovery.stop();
      this.subscriptions.delete(nativeSessionId);
      this.activeQueues.delete(nativeSessionId);
      this.activePermissionModes.delete(nativeSessionId);
      this.ownedThreads.delete(nativeSessionId);
      this.activeBrokerRunIds.delete(nativeSessionId);
      this.activeGoalThreads.delete(nativeSessionId);
      this.completedGoalTurns.delete(nativeSessionId);
      this.lastGoalTurnText.delete(nativeSessionId);
      this.goalTerminalStates.delete(nativeSessionId);
      if (!this.freshTodoThreads.has(nativeSessionId)) {
        await this.client.request("thread/unsubscribe", { threadId: nativeSessionId }).catch(() => undefined);
      }
      if (imageDirectory && !imageDirectoryReferencedByTurn) {
        await rm(imageDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
      if (files && !filesReferencedByTurn) {
        await rm(files.directory, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async steer(nativeSessionId: string, input: string, _messageId?: string, images?: string[], attachments?: RuntimeRunOptions["attachments"]): Promise<boolean> {
    const turnId = this.activeTurnIds.get(nativeSessionId);
    if (!turnId || (!input.trim() && !images?.length && !attachments?.length)) return false;
    const parsedImages = parseImageDataUrls(images);
    const persisted = parsedImages.length ? await persistCodexImages(parsedImages, this.imageStorageRoot) : null;
    let files: Awaited<ReturnType<typeof persistCodexFiles>> = null;
    try {
      files = await persistCodexFiles(attachments, this.codexHome);
      const text = codexPromptWithFiles(input, files?.references);
      await this.client.request("turn/steer", {
        threadId: nativeSessionId,
        expectedTurnId: turnId,
        input: [
          ...(text.trim() ? [{ type: "text", text, text_elements: [] }] : []),
          ...(persisted?.inputs ?? []),
        ],
      });
      return true;
    } catch (error) {
      if (persisted) await rm(persisted.directory, { recursive: true, force: true }).catch(() => undefined);
      if (files) await rm(files.directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async abort(nativeSessionId: string): Promise<void> {
    this.pendingTodoRuns.get(nativeSessionId)?.abort();
    if (this.desktopContinuations.has(nativeSessionId)) {
      throw new RuntimeSessionError("原会话由 Codex 桌面端执行，请在原客户端停止；手机仍会同步执行结果。", "OPERATION_NOT_SUPPORTED");
    }
    const activeTurnId = this.activeTurnIds.get(nativeSessionId);
    const turnId = activeTurnId ?? this.unconfirmedInterruptedTurnIds.get(nativeSessionId);
    const requests: Array<{ kind: "interrupt" | "goal"; promise: Promise<unknown> }> = [];
    if (turnId) {
      if (activeTurnId === turnId) this.locallyInterruptedTurnIds.set(nativeSessionId, turnId);
      requests.push({
        kind: "interrupt",
        promise: this.client.request("turn/interrupt", { threadId: nativeSessionId, turnId }),
      });
    }
    if (this.activeGoalThreads.has(nativeSessionId)) {
      requests.push({
        kind: "goal",
        promise: this.client.request("thread/goal/clear", { threadId: nativeSessionId }),
      });
    }
    const results = await Promise.allSettled(requests.map(({ promise }) => promise));
    const interruptIndex = requests.findIndex(({ kind }) => kind === "interrupt");
    const interruptResult = interruptIndex >= 0 ? results[interruptIndex] : undefined;
    if (
      interruptResult?.status === "rejected"
      && this.locallyInterruptedTurnIds.get(nativeSessionId) === turnId
    ) {
      this.clearLocalInterruptionTimer(nativeSessionId, turnId);
      this.locallyInterruptedTurnIds.delete(nativeSessionId);
    } else if (
      interruptResult?.status === "fulfilled"
      && turnId
      && this.activeTurnIds.get(nativeSessionId) === turnId
      && this.locallyInterruptedTurnIds.get(nativeSessionId) === turnId
    ) {
      this.scheduleLocalInterruptionConfirmation(nativeSessionId, turnId);
    }
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  async release(nativeSessionId: string): Promise<void> {
    this.ensureAvailable();
    this.composerPredictions.clear(nativeSessionId);
    await this.client.request("thread/unsubscribe", { threadId: nativeSessionId });
    this.unconfirmedInterruptedTurnIds.delete(nativeSessionId);
  }

  async answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    const asyncInput = this.pendingAsyncInputs.get(questionId);
    if (asyncInput) {
      if (this.answeringAsyncInputs.has(questionId) || this.submittedAsyncInputs.has(questionId)) return false;
      const value = answer.answer.trim();
      if (!value || this.activeTurnIds.get(asyncInput.threadId) !== asyncInput.turnId) {
        throw new RuntimeSessionError("问题已结束或回答为空，请刷新会话后重试。", "QUESTION_ANSWER_FAILED");
      }
      this.answeringAsyncInputs.add(questionId);
      try {
        await this.client.request("turn/steer", {
          threadId: asyncInput.threadId,
          expectedTurnId: asyncInput.turnId,
          input: [{ type: "text", text: `关于“${asyncInput.question}”的回答：\n${value}`, text_elements: [] }],
        });
      } catch (error) {
        // Keep the card retryable; a failed steer must not terminate the run
        // or silently enqueue the answer for a different turn.
        throw new RuntimeSessionError(
          error instanceof Error ? error.message : "回答发送失败，请重试。",
          "QUESTION_ANSWER_FAILED",
        );
      } finally {
        this.answeringAsyncInputs.delete(questionId);
      }
      this.submittedAsyncInputs.add(questionId);
      this.pendingAsyncInputs.delete(questionId);
      this.onApprovalResolved?.(questionId);
      return true;
    }
    if (parseCodexAsyncQuestionId(questionId)) return this.answerHistoryQuestion(questionId, answer);
    const pending = this.pendingApprovals.get(questionId);
    if (!pending) return false;
    this.pendingApprovals.delete(questionId);
    const value = answer.answer.trim();
    if (pending.method === "item/tool/requestUserInput") {
      const questions = pending.params.questions as Array<{ id: string }> | undefined;
      this.client.respond(pending.requestId, {
        answers: Object.fromEntries((questions ?? []).map((question) => [
          question.id,
          { answers: [value] },
        ])),
      });
      return true;
    }

    this.client.respond(pending.requestId, codexApprovalResponse(pending, value));
    return true;
  }

  private async answerHistoryQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    const identity = parseCodexAsyncQuestionId(questionId)!;
    const value = answer.answer.trim();
    if (!value || this.answeringAsyncInputs.has(questionId) || this.submittedAsyncInputs.has(questionId)) return false;
    this.answeringAsyncInputs.add(questionId);
    try {
      // Re-read before writing: Desktop may have answered since the phone loaded.
      const { thread } = await this.client.request<{ thread: CodexThread }>("thread/read", {
        threadId: identity.threadId, includeTurns: true,
      });
      if (thread.id !== identity.threadId) return false;
      const card = codexQuestionHistory(thread.turns, identity.threadId).get(identity.itemId)
        ?.find(message => message.presentation?.question?.questionId === questionId)?.presentation?.question;
      if (!card || card.status !== "pending") return false;
      const input = [{ type: "text", text: codexQuestionReply(questionId, card.question, value), text_elements: [] }];
      const activeTurn = [...thread.turns].reverse().find(turn => turn.status === "inProgress");
      if (activeTurn) {
        await this.client.request("turn/steer", { threadId: identity.threadId, expectedTurnId: activeTurn.id, input });
      } else {
        if (thread.status.type === "active") throw new Error("会话状态正在同步，请刷新后重试。");
        await this.client.request("thread/resume", { threadId: identity.threadId, excludeTurns: true });
        await this.client.request("turn/start", { threadId: identity.threadId, input });
      }
      this.submittedAsyncInputs.add(questionId);
      this.onApprovalResolved?.(questionId);
      return true;
    } catch (error) {
      throw new RuntimeSessionError(error instanceof Error ? error.message : "回答发送失败，请重试。", "QUESTION_ANSWER_FAILED");
    } finally {
      this.answeringAsyncInputs.delete(questionId);
    }
  }

  async dispose(): Promise<void> {
    for (const { recovery } of this.subscriptions.values()) recovery.stop();
    this.turnFileIndexes.clear();
    this.sessionCompatibility?.dispose();
    for (const preparation of this.pendingTodoRuns.values()) preparation.abort();
    this.pendingTodoRuns.clear();
    for (const continuation of this.desktopContinuations.values()) continuation.close();
    this.desktopContinuations.clear();
    this.emittedInstantToolItems.clear();
    await Promise.all([...this.freshTodoThreads].map(threadId => this.client.request("thread/unsubscribe", { threadId }).catch(() => undefined)));
    this.freshTodoThreads.clear();
    this.todoMcp.clear();
    const clients = new Set<CodexDiscoveryClient>([this.client, this.discoveryClient]);
    await Promise.all([...clients].map((client) => client.dispose()));
  }

  private ensureAvailable(): void {
    if (this.unavailableError) {
      throw new RuntimeSessionError(this.unavailableError, "RUNTIME_UNAVAILABLE");
    }
  }

  private async refreshDiscoveryConnection(): Promise<void> {
    this.workspaceSnapshot = null;
    this.workspaces.clear();
    if (this.discoveryClient.mode !== "standalone") return;
    if (this.discoveryRefreshPromise) return this.discoveryRefreshPromise;
    const now = this.now();
    if (
      now - this.lastStandaloneDiscoveryRestartAt
      < this.standaloneDiscoveryRestartIntervalMs
    ) return;
    this.lastStandaloneDiscoveryRestartAt = now;
    const refresh = this.discoveryClient.restart().finally(() => {
      if (this.discoveryRefreshPromise === refresh) this.discoveryRefreshPromise = null;
    });
    this.discoveryRefreshPromise = refresh;
    await refresh;
  }

  private ownedClientPids(): number[] {
    return [...new Set([this.client.pid, this.discoveryClient.pid].filter(
      (pid): pid is number => typeof pid === "number",
    ))];
  }

  private async resolveSkillPath(cwd: string, name: string): Promise<string | null> {
    const localCandidates = [
      join(this.codexHome, "skills", name, "SKILL.md"),
      join(homedir(), ".agent", "skills", name, "SKILL.md"),
      ...(cwd ? [
        join(cwd, ".codex", "skills", name, "SKILL.md"),
        join(cwd, ".agent", "skills", name, "SKILL.md"),
      ] : []),
    ];
    for (const candidate of localCandidates) {
      try {
        if ((await stat(candidate)).isFile()) return candidate;
      } catch {
        // Continue through the native app-server catalog.
      }
    }
    try {
      const skills = await listCodexSkills(this.client, cwd);
      return skills.find(skill => skill.name === name)?.path ?? null;
    } catch {
      // `$skill-name` remains a valid native hint when an older app-server
      // cannot enumerate skill paths.
      return null;
    }
  }

  private toSummary(
    thread: CodexThread,
    openFiles: Set<string>,
    rolloutActivities: ReadonlyMap<string, CodexRolloutActivity> = new Map(),
    sourceClient: CodexDiscoveryClient = this.client,
  ): UnifiedSessionSummary {
    const ownedByUs = this.ownedThreads.has(thread.id);
    const heldOpen = Boolean(thread.path && openFiles.has(thread.path));
    // Shared transports expose backend-wide loaded state. Their proxy PID is
    // not the writer PID, so lsof also sees files held by our own backend.
    // notLoaded/unknown states still need the external-writer guard.
    const loadedBySharedBackend = (sourceClient.mode === "shared" || sourceClient.mode === "desktop")
      && ["idle", "active", "systemError"].includes(thread.status?.type);
    const rolloutRunning = Boolean(
      thread.path && rolloutActivities.get(thread.path) === "running",
    );
    const externallyOccupied = !loadedBySharedBackend
      && (this.platform === "win32" ? rolloutRunning : heldOpen);
    const occupancy = ownedByUs
      ? "owned-by-customer-agent" as const
      : externallyOccupied
        ? "owned-externally" as const
        : "available" as const;
    return {
      id: encodeUnifiedSessionId(this.agentType, thread.id),
      agentType: this.agentType,
      nativeSessionId: thread.id,
      title: codexSessionTitle(thread),
      cwd: thread.cwd,
      projectId: thread.projectId ?? undefined,
      parentSessionId: thread.parentThreadId
        ? encodeUnifiedSessionId(this.agentType, thread.parentThreadId)
        : undefined,
      created: new Date(thread.createdAt * 1000).toISOString(),
      updated: new Date(thread.updatedAt * 1000).toISOString(),
      status: codexThreadStatusToSessionStatus(
        thread.status?.type,
        ownedByUs,
        !loadedBySharedBackend && (this.platform === "win32" ? rolloutRunning : heldOpen && rolloutRunning),
      ),
      occupancy,
      sourceLabel: codexSourceLabel(thread.source),
      canResume: occupancy !== "owned-externally",
      canDelete: false,
    };
  }

  private startFileIndex(threadId: string, turnId: string): CodexTurnFileIndex {
    const key = JSON.stringify([threadId, turnId]);
    const index = new CodexTurnFileIndex();
    this.turnFileIndexes.delete(key);
    this.turnFileIndexes.set(key, index);
    if (this.turnFileIndexes.size > 128) this.turnFileIndexes.delete(this.turnFileIndexes.keys().next().value!);
    return index;
  }

  private handleNotification(message: RpcNotification): void {
    const params = message.params ?? {};
    if (message.method === "project/changed") {
      this.workspaceSnapshot = null;
      return;
    }
    if (message.method === "serverRequest/resolved") {
      const requestId = params.requestId ?? params.id;
      for (const [questionId, pending] of this.pendingApprovals) {
        if (String(pending.requestId) !== String(requestId)) continue;
        this.pendingApprovals.delete(questionId);
        this.onApprovalResolved?.(questionId);
        break;
      }
      return;
    }
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    const notificationTurnId = typeof params.turnId === "string"
      ? params.turnId
      : typeof (params.turn as { id?: unknown } | undefined)?.id === "string"
        ? (params.turn as { id: string }).id
        : undefined;
    if ((message.method === "turn/completed" || message.method === "turn/interrupt")
      && notificationTurnId === this.unconfirmedInterruptedTurnIds.get(threadId)) {
      this.unconfirmedInterruptedTurnIds.delete(threadId);
    }
    const subscription = this.subscriptions.get(threadId);
    if (subscription && notificationTurnId && notificationTurnId === this.activeTurnIds.get(threadId)) subscription.recovery.progress();
    const runUsage = this.runUsages.get(threadId);
    if (runUsage?.pendingNotifications) {
      runUsage.pendingNotifications.push(message);
      return;
    }
    // Observe native events even when no renderer is subscribed to the run.
    if (notificationTurnId && message.method === "turn/started") {
      this.startFileIndex(threadId, notificationTurnId);
    } else if (notificationTurnId && message.method === "item/completed") {
      const item = asRecord(params.item);
      if (item.type === "fileChange") {
        this.turnFileIndexes.get(JSON.stringify([threadId, notificationTurnId]))?.record(item);
      }
    }
    if (message.method === "turn/started") {
      if (!runUsage || !notificationTurnId || runUsage.completedTurnIds.has(notificationTurnId)) return;
      if (runUsage.awaitingCompaction && !runUsage.initialTurnId) runUsage.initialTurnId = notificationTurnId;
      if (!this.activeGoalThreads.has(threadId) && notificationTurnId !== runUsage.initialTurnId) return;
    } else if (message.method === "turn/completed" || message.method === "turn/interrupt") {
      if (!runUsage || !notificationTurnId || !runUsage.startedTurnIds.has(notificationTurnId)
        || runUsage.completedTurnIds.has(notificationTurnId)) return;
    }
    const replyItem = params.item as CodexItem | undefined;
    if ((message.method === "item/started" || message.method === "item/completed")
      && replyItem?.type === "userMessage") {
      if (notificationTurnId) runUsage?.inputTurnIds.add(notificationTurnId);
      this.resolveAsyncInputReply(threadId, notificationTurnId, replyItem);
    }
    if (message.method === "turn/completed") {
      const completedTurnId = notificationTurnId;
      if (completedTurnId === this.unconfirmedInterruptedTurnIds.get(threadId)) {
        this.unconfirmedInterruptedTurnIds.delete(threadId);
      }
      const cached = this.pagedTurnItems.get(threadId);
      if (cached && typeof completedTurnId === "string") {
        cached.turns.delete(completedTurnId);
        cached.statuses.delete(completedTurnId);
        cached.walkCursor = undefined;
        cached.exhausted = false;
      }
      const activeTurnId = this.activeTurnIds.get(threadId);
      if (completedTurnId && activeTurnId && completedTurnId !== activeTurnId) return;
      this.clearAsyncInputs(threadId);
    } else if (message.method === "turn/interrupt") {
      if (notificationTurnId === this.unconfirmedInterruptedTurnIds.get(threadId)) {
        this.unconfirmedInterruptedTurnIds.delete(threadId);
      }
      const activeTurnId = this.activeTurnIds.get(threadId);
      if (notificationTurnId && activeTurnId && notificationTurnId !== activeTurnId) return;
    }
    const queue = this.activeQueues.get(threadId);
    if (!queue) return;

    if (message.method === "thread/goal/updated" && this.activeGoalThreads.has(threadId)) {
      const status = readCodexGoalStatus(params.goal);
      if (status && status !== "active") {
        this.goalTerminalStates.set(threadId, { status });
        if (!this.activeTurnIds.has(threadId)) this.completedGoalTurns.add(threadId);
        this.finishGoalQueueIfReady(threadId, queue);
      }
      return;
    }
    if (message.method === "thread/goal/cleared" && this.activeGoalThreads.has(threadId)) {
      this.goalTerminalStates.set(threadId, { status: "cleared" });
      if (!this.activeTurnIds.has(threadId)) this.completedGoalTurns.add(threadId);
      this.finishGoalQueueIfReady(threadId, queue);
      return;
    }
    if (message.method === "turn/started") {
      const turn = params.turn as { id?: unknown } | undefined;
      if (typeof turn?.id === "string") {
        this.activeTurnIds.set(threadId, turn.id);
        runUsage?.startedTurnIds.add(turn.id);
      }
      this.completedGoalTurns.delete(threadId);
    }
    const eventTurnId = notificationTurnId ?? this.activeTurnIds.get(threadId);

    if (message.method === "turn/plan/updated" && Array.isArray(params.plan)) {
      const activeTurnId = this.activeTurnIds.get(threadId);
      if (notificationTurnId && activeTurnId && notificationTurnId !== activeTurnId) return;
      queue.push({
        type: "todo_update",
        todos: params.plan.flatMap((value, index) => {
          const item = asRecord(value);
          if (typeof item.step !== "string" || !item.step.trim()) return [];
          return [{
            id: `plan-${index}`,
            title: item.step,
            status: item.status === "completed" ? "completed" as const
              : item.status === "inProgress" || item.status === "in_progress" ? "in-progress" as const : "pending" as const,
          }];
        }),
      });
      return;
    }

    const progressEvent = codexProgressNotificationToEvent(message);
    if (progressEvent) queue.push(eventTurnId && (message.method === "turn/started"
      || (progressEvent.progressId === CONTEXT_COMPACTION_PROGRESS_ID && runUsage?.inputTurnIds.has(eventTurnId)))
      ? { ...progressEvent, turnId: eventTurnId } : progressEvent);
    const notificationItem = params.item as CodexItem | undefined;
    if (
      (message.method === "item/started" || message.method === "item/completed")
      && notificationItem?.type === "agentMessage"
      && notificationItem.delivery === "async"
      && notificationItem.id
      && eventTurnId
    ) {
      const itemKey = `${threadId}:${notificationItem.id}`;
      this.asyncInputItems.add(itemKey);
      // The completed item carries the full question list. Some runtimes
      // send an empty list at item/started, so wait for completion.
      if (message.method === "item/completed") {
        if (this.asyncInputItems.has(`${itemKey}:completed`)) return;
        this.asyncInputItems.add(`${itemKey}:completed`);
        const notice = codexAsyncNoticeText(notificationItem);
        if (notice) {
          queue.push({ type: "text_chunk", text: notice, itemId: notificationItem.id, turnId: eventTurnId, isAsyncNotice: true,
            nativeMessageId: codexTraceHistoryId(eventTurnId, "agent", notificationItem.id) });
          return;
        }
        const questions = Array.isArray(notificationItem.questions) ? notificationItem.questions : [];
        questions.forEach((value, index) => {
          const question = asRecord(value);
          if (typeof question.title !== "string" || !question.title.trim()) return;
          const questionId = codexAsyncQuestionId(threadId, notificationItem.id!, index);
          if (this.pendingAsyncInputs.has(questionId)) return;
          this.pendingAsyncInputs.set(questionId, { threadId, turnId: eventTurnId, question: question.title });
          queue.push({
            type: "ask_user",
            questionId,
            question: question.title,
            options: Array.isArray(question.options)
              ? question.options.flatMap((label) => typeof label === "string" ? [{ label, description: "" }] : [])
              : undefined,
          });
        });
      }
      return;
    }
    if (
      message.method === "item/started"
      && notificationItem?.type === "agentMessage"
      && typeof notificationItem.id === "string"
    ) {
      const phase = codexAgentMessagePhase(notificationItem.phase);
      if (phase) this.agentMessagePhases.set(`${threadId}:${notificationItem.id}`, phase);
    }
    const reasoningEvent = codexReasoningNotificationToEvent(message);
    if (reasoningEvent) {
      queue.push(eventTurnId ? { ...reasoningEvent, turnId: eventTurnId } : reasoningEvent);
      return;
    }
    if (message.method === "item/reasoning/textDelta") return;

    if (message.method === "item/plan/delta" && typeof params.delta === "string") {
      queue.push({ type: "text_chunk", text: params.delta, messagePhase: "final_answer",
        ...(typeof params.itemId === "string" ? { itemId: params.itemId } : {}),
        ...(eventTurnId ? { turnId: eventTurnId } : {}),
      });
      return;
    }

    if (message.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
      if (itemId && this.asyncInputItems.has(`${threadId}:${itemId}`)) return;
      const messagePhase = itemId
        ? this.agentMessagePhases.get(`${threadId}:${itemId}`)
        : undefined;
      queue.push({
        type: "text_chunk",
        text: params.delta,
        ...(eventTurnId ? { turnId: eventTurnId } : {}),
        ...(itemId ? { itemId } : {}),
        ...(eventTurnId && itemId ? { nativeMessageId: codexTraceHistoryId(eventTurnId, "agent", itemId) } : {}),
        ...(messagePhase ? { messagePhase } : {}),
      });
      return;
    }
    if (message.method === "item/started") {
      const toolCall = codexItemToToolCall(params.item as CodexItem | undefined);
      if (toolCall) {
        if (isCodexInstantToolItem(notificationItem)) {
          const emitted = this.emittedInstantToolItems.get(threadId) ?? new Set<string>();
          const key = `${eventTurnId ?? ""}:${toolCall.id}`;
          if (emitted.has(key)) return;
          emitted.add(key);
          this.emittedInstantToolItems.set(threadId, emitted);
        }
        queue.push({ type: "tool_call", toolCall, ...(eventTurnId ? { turnId: eventTurnId } : {}) });
      }
      return;
    }
    if (message.method === "item/completed") {
      if (runUsage && eventTurnId === runUsage.initialTurnId && notificationItem?.type === "plan") {
        runUsage.completedPlanText = codexPlanText(notificationItem);
      }
      if (notificationItem?.type === "exitedReviewMode" && typeof notificationItem.review === "string" && notificationItem.review.trim()) {
        queue.push({ type: "text_chunk", text: notificationItem.review, messagePhase: "final_answer",
          ...(notificationItem.id ? { itemId: notificationItem.id } : {}),
          ...(eventTurnId ? { turnId: eventTurnId } : {}),
        });
        return;
      }
      if (notificationItem?.type === "agentMessage" && typeof notificationItem.id === "string") {
        this.agentMessagePhases.delete(`${threadId}:${notificationItem.id}`);
      }
      if (isCodexInstantToolItem(notificationItem) && notificationItem?.id) {
        const emitted = this.emittedInstantToolItems.get(threadId) ?? new Set<string>();
        const key = `${eventTurnId ?? ""}:${notificationItem.id}`;
        if (emitted.has(`${key}:completed`)) return;
        // Instantaneous tools can arrive with only item/completed.
        // A result without its call has no visible execution row in the client.
        const toolCall = codexItemToToolCall(notificationItem);
        if (!emitted.has(key) && toolCall) {
          queue.push({ type: "tool_call", toolCall, ...(eventTurnId ? { turnId: eventTurnId } : {}) });
          emitted.add(key);
        }
        emitted.add(`${key}:completed`);
        this.emittedInstantToolItems.set(threadId, emitted);
      }
      const result = codexItemToToolResult(notificationItem);
      if (result) queue.push({ type: "tool_result", result, ...(eventTurnId ? { turnId: eventTurnId } : {}) });
      return;
    }
    if (message.method === "turn/completed") {
      const turn = params.turn as CodexTurn | undefined;
      this.recordTurnUsage(threadId, notificationTurnId!, turn);
      const metadata = this.runUsageMetadata(threadId);
      const locallyInterrupted = this.consumeLocalInterruption(threadId, turn?.id);
      this.activeTurnIds.delete(threadId);
      this.emittedInstantToolItems.delete(threadId);
      for (const key of this.agentMessagePhases.keys()) {
        if (key.startsWith(`${threadId}:`)) this.agentMessagePhases.delete(key);
      }
      if (turn?.status === "interrupted" && locallyInterrupted) {
        queue.push({ type: "done", finalText: lastCodexAgentText(turn.items ?? []), ...metadata });
        queue.close();
        return;
      }
      if (this.activeGoalThreads.has(threadId)) {
        if (turn?.status === "failed") {
          queue.push({ type: "error", message: readCodexErrorMessage(turn.error) ?? "Codex turn failed", ...metadata });
          queue.close();
        } else if (turn?.status === "interrupted") {
          queue.push({
            type: "error",
            code: "NATIVE_PROTOCOL_ERROR",
            message: "Codex turn was interrupted.",
            ...metadata,
          });
          queue.close();
        } else {
          this.lastGoalTurnText.set(threadId, lastCodexAgentText(turn?.items ?? []));
          this.completedGoalTurns.add(threadId);
          this.finishGoalQueueIfReady(threadId, queue);
        }
        return;
      }
      if (turn?.status === "failed") {
        queue.push({ type: "error", message: readCodexErrorMessage(turn.error) ?? "Codex turn failed", ...metadata });
      } else if (turn?.status === "interrupted") {
        queue.push({
          type: "error",
          code: "NATIVE_PROTOCOL_ERROR",
          message: "Codex turn was interrupted.",
          ...metadata,
        });
      } else {
        const finalText = runUsage?.completedPlanText ?? lastCodexAgentText(turn?.items ?? []);
        const completedTurnId = turn?.status === "completed" && finalText.trim() ? turn.id : undefined;
        if (completedTurnId) this.composerPredictions.completed(threadId, completedTurnId);
        const contextUsage = codexContextUsageEvent(turn, ++this.contextUsageRequestIndex);
        if (contextUsage) queue.push(contextUsage);
        queue.push({ type: "done", finalText, ...metadata, ...(completedTurnId ? { forkPoint: { turnId: completedTurnId } } : {}) });
      }
      queue.close();
      return;
    }
    if (message.method === "turn/interrupt") {
      this.recordTurnUsage(threadId, notificationTurnId!, undefined);
      const metadata = this.runUsageMetadata(threadId);
      if (this.consumeLocalInterruption(threadId, params.turnId)) {
        this.activeTurnIds.delete(threadId);
        queue.push({ type: "done", finalText: "", ...metadata });
        queue.close();
        return;
      }
      queue.push({
        type: "error",
        code: "NATIVE_PROTOCOL_ERROR",
        message: "Codex turn was interrupted.",
        ...metadata,
      });
      queue.close();
      return;
    }
    if (message.method === "error") {
      if (params.willRetry === true) return;
      queue.push({
        type: "error",
        message: readCodexErrorMessage(params.error)
          ?? readCodexErrorMessage(params.message)
          ?? "Codex runtime error",
        ...this.runUsageMetadata(threadId),
      });
      queue.close();
    }
  }

  private recordTurnUsage(threadId: string, turnId: string, turn: unknown): void {
    const run = this.runUsages.get(threadId);
    if (!run || run.completedTurnIds.has(turnId)) return;
    run.completedTurnIds.add(turnId);
    const usage = codexTurnUsage(turn);
    if (!usage) {
      run.partial = true;
      return;
    }
    if (!run.usage) {
      run.usage = usage;
      return;
    }
    const inputTokens = run.usage.inputTokens + usage.inputTokens;
    const outputTokens = run.usage.outputTokens + usage.outputTokens;
    const totalTokens = inputTokens + outputTokens;
    if (!Number.isSafeInteger(totalTokens)) {
      run.partial = true;
      return;
    }
    const cacheReadTokens = run.usage.cacheReadTokens !== undefined || usage.cacheReadTokens !== undefined
      ? (run.usage.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0)
      : undefined;
    run.usage = {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      source: "runtime",
      coverage: "complete",
    };
  }

  private runUsageMetadata(threadId: string): { usage?: TokenUsage } {
    const run = this.runUsages.get(threadId);
    if (!run?.usage) return {};
    const partial = run.partial || [...run.startedTurnIds].some((id) => !run.completedTurnIds.has(id));
    return { usage: { ...run.usage, coverage: partial ? "partial" : "complete" } };
  }

  private consumeLocalInterruption(threadId: string, turnId: unknown): boolean {
    const expectedTurnId = this.locallyInterruptedTurnIds.get(threadId);
    if (!expectedTurnId) return false;
    if (typeof turnId !== "string" || expectedTurnId !== turnId) return false;
    this.clearLocalInterruptionTimer(threadId, turnId);
    this.locallyInterruptedTurnIds.delete(threadId);
    return true;
  }

  private scheduleLocalInterruptionConfirmation(threadId: string, turnId: string): void {
    this.clearLocalInterruptionTimer(threadId);
    const reconcileTimer = setTimeout(() => {
      void this.reconcileLocalInterruption(threadId, turnId);
    }, CODEX_INTERRUPT_RECONCILE_MS);
    const timeoutTimer = setTimeout(() => {
      if (!this.isLocalInterruptionPending(threadId, turnId)) return;
      this.clearLocalInterruptionTimer(threadId, turnId);
      this.locallyInterruptedTurnIds.delete(threadId);
      this.activeTurnIds.delete(threadId);
      this.unconfirmedInterruptedTurnIds.set(threadId, turnId);
      const queue = this.activeQueues.get(threadId);
      if (!queue) return;
      queue.push({
        type: "error",
        code: "CANCEL_CONFIRMATION_TIMEOUT",
        message: "停止确认超时；Codex 可能仍在结束当前任务。请重试停止或释放会话。",
        ...this.runUsageMetadata(threadId),
      });
      queue.close();
    }, CODEX_INTERRUPT_TIMEOUT_MS);
    reconcileTimer.unref?.();
    timeoutTimer.unref?.();
    this.localInterruptionTimers.set(threadId, {
      turnId,
      reconcileTimer,
      timeoutTimer,
      retriedInterrupt: false,
    });
  }

  private async reconcileLocalInterruption(threadId: string, turnId: string): Promise<void> {
    if (!this.isLocalInterruptionPending(threadId, turnId)) return;
    try {
      const response = await this.client.request<{ thread: CodexThread }>("thread/read", {
        threadId,
        includeTurns: true,
      });
      if (!this.isLocalInterruptionPending(threadId, turnId)) return;
      const turn = response.thread.turns.find((candidate) => candidate.id === turnId);
      if (turn && ["completed", "failed", "interrupted"].includes(turn.status)) {
        this.settleReconciledLocalInterruption(threadId, turn);
        return;
      }
      if (!turn) {
        this.scheduleLocalInterruptionReconcileRetry(threadId, turnId);
        return;
      }
      const pending = this.localInterruptionTimers.get(threadId);
      if (!pending || pending.turnId !== turnId || pending.retriedInterrupt) return;
      pending.retriedInterrupt = true;
      await this.client.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
    } catch {
      this.scheduleLocalInterruptionReconcileRetry(threadId, turnId);
    }
  }

  private scheduleLocalInterruptionReconcileRetry(threadId: string, turnId: string): void {
    const pending = this.localInterruptionTimers.get(threadId);
    if (!pending || pending.turnId !== turnId || !this.isLocalInterruptionPending(threadId, turnId)) return;
    pending.reconcileTimer = setTimeout(() => {
      void this.reconcileLocalInterruption(threadId, turnId);
    }, CODEX_INTERRUPT_RECONCILE_RETRY_MS);
    pending.reconcileTimer.unref?.();
  }

  private settleReconciledLocalInterruption(threadId: string, turn: CodexTurn): void {
    if (!this.consumeLocalInterruption(threadId, turn.id)) return;
    this.activeTurnIds.delete(threadId);
    const queue = this.activeQueues.get(threadId);
    if (!queue) return;
    this.recordTurnUsage(threadId, turn.id, turn);
    const metadata = this.runUsageMetadata(threadId);
    if (turn.status === "failed") {
      queue.push({ type: "error", message: readCodexErrorMessage(turn.error) ?? "Codex turn failed", ...metadata });
    } else {
      queue.push({ type: "done", finalText: lastCodexAgentText(turn.items ?? []), ...metadata });
    }
    queue.close();
  }

  private isLocalInterruptionPending(threadId: string, turnId: string): boolean {
    return this.localInterruptionTimers.get(threadId)?.turnId === turnId
      && this.activeTurnIds.get(threadId) === turnId
      && this.locallyInterruptedTurnIds.get(threadId) === turnId;
  }

  private clearLocalInterruptionTimer(threadId: string, turnId?: string): void {
    const pending = this.localInterruptionTimers.get(threadId);
    if (!pending || (turnId && pending.turnId !== turnId)) return;
    clearTimeout(pending.reconcileTimer);
    clearTimeout(pending.timeoutTimer);
    this.localInterruptionTimers.delete(threadId);
  }

  private clearUnconfirmedInterruptionIfTerminal(thread: CodexThread): void {
    const turnId = this.unconfirmedInterruptedTurnIds.get(thread.id);
    if (!turnId) return;
    const turn = thread.turns.find((candidate) => candidate.id === turnId);
    if (
      (turn && ["completed", "failed", "interrupted"].includes(turn.status))
      || thread.status?.type !== "active"
    ) {
      this.unconfirmedInterruptedTurnIds.delete(thread.id);
    }
  }

  private reconcileAsyncInputs(threadId: string, turns: CodexTurn[]): void {
    if (![...this.pendingAsyncInputs.values()].some((pending) => pending.threadId === threadId)) return;
    for (const turn of turns) {
      for (const item of turn.items ?? []) {
        if (item.type === "userMessage") this.resolveAsyncInputReply(threadId, turn.id, item);
      }
    }
  }

  private resolveAsyncInputReply(threadId: string, turnId: string | undefined, item: CodexItem): void {
    const entries = Array.isArray(item.content) ? item.content : [];
    const content = entries.flatMap((entry) => {
      const value = asRecord(entry);
      return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
    }).join("\n");
    for (const reply of parsePersistedQuestionReplies(content)) {
      for (const [questionId, pending] of this.pendingAsyncInputs) {
        if (pending.threadId !== threadId || (turnId && pending.turnId !== turnId)
          || !questionReplyMatches(reply, questionId, pending.question)) continue;
        this.pendingAsyncInputs.delete(questionId);
        this.onApprovalResolved?.(questionId);
        break;
      }
    }
  }

  private clearAsyncInputs(threadId: string): void {
    for (const [questionId, pending] of this.pendingAsyncInputs) {
      if (pending.threadId !== threadId) continue;
      this.pendingAsyncInputs.delete(questionId);
      this.onApprovalResolved?.(questionId);
    }
    for (const key of this.asyncInputItems) {
      if (key.startsWith(`${threadId}:`)) this.asyncInputItems.delete(key);
    }
  }

  private async findWorkspace(
    workspaceId: string,
    discoveryConnectionReady = false,
  ): Promise<AgentWorkspace> {
    const cached = this.workspaces.get(workspaceId);
    if (cached) return cached;
    let cursor: string | null = null;
    do {
      const page = await this.listWorkspaces({
        cursor,
        limit: 200,
        refresh: !discoveryConnectionReady && cursor === null,
      });
      const found = page.data.find((workspace) => workspace.workspaceId === workspaceId);
      if (found) return found;
      cursor = page.nextCursor;
    } while (cursor);
    throw new RuntimeSessionError(`Codex workspace not found: ${workspaceId}`, "SESSION_NOT_FOUND");
  }

  private finishGoalQueueIfReady(threadId: string, queue: AsyncEventQueue<AgentEvent>): void {
    if (!this.completedGoalTurns.has(threadId)) return;
    const terminal = this.goalTerminalStates.get(threadId);
    if (!terminal) return;
    const metadata = this.runUsageMetadata(threadId);
    if (terminal.status === "complete") {
      queue.push({ type: "done", finalText: this.lastGoalTurnText.get(threadId) ?? "", ...metadata });
    } else {
      queue.push({
        type: "error",
        code: "NATIVE_PROTOCOL_ERROR",
        message: codexGoalTerminalMessage(terminal.status),
        ...metadata,
      });
    }
    queue.close();
  }

  private handleServerRequest(message: RpcServerRequest): void {
    const params = message.params ?? {};
    if (message.method === "currentTime/read") {
      this.client.respond(message.id, { currentTime: new Date().toISOString() });
      return;
    }
    const threadId = typeof params.threadId === "string"
      ? params.threadId
      : typeof params.conversationId === "string"
        ? params.conversationId
        : undefined;
    const queue = threadId ? this.activeQueues.get(threadId) : undefined;
    if (!queue) {
      this.client.respondError(message.id, -32601, `Unsupported server request: ${message.method}`);
      return;
    }

    const brokerRunId = threadId ? this.activeBrokerRunIds.get(threadId) : undefined;
    const questionId = brokerRunId
      ? `native:${brokerRunId}:${String(message.id)}`
      : `codex:${String(message.id)}`;
    const pending: PendingApproval = {
      requestId: message.id,
      method: message.method,
      params,
      questionId,
    };

    if (message.method === "item/tool/requestUserInput") {
      this.pendingApprovals.set(questionId, pending);
      const questions = params.questions as Array<{
        question?: string;
        options?: Array<{ label: string; description?: string }> | null;
      }> | undefined;
      const first = questions?.[0];
      queue.push({
        type: "ask_user",
        questionId,
        question: first?.question ?? "Codex needs additional input",
        options: first?.options?.map((option) => ({
          label: option.label,
          description: option.description ?? "",
        })),
      });
      return;
    }

    const approvalMethods = new Set([
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
      "applyPatchApproval",
      "execCommandApproval",
    ]);
    if (!approvalMethods.has(message.method)) {
      this.client.respondError(message.id, -32601, `Unsupported server request: ${message.method}`);
      return;
    }

    if (threadId && this.activePermissionModes.get(threadId) === "full-access") {
      this.client.respond(message.id, codexApprovalResponse(pending, "允许一次"));
      return;
    }

    this.pendingApprovals.set(questionId, pending);

    const command = typeof params.command === "string"
      ? params.command
      : Array.isArray(params.command)
        ? params.command.join(" ")
        : undefined;
    const reason = typeof params.reason === "string" ? params.reason : undefined;
    const permissionSummary = message.method === "item/permissions/requestApproval"
      ? describeCodexPermissionRequest(params)
      : undefined;
    queue.push({
      type: "ask_user",
      questionId,
      question: reason || permissionSummary || (command ? `Codex requests permission to run: ${command}` : "Codex requests permission to modify files"),
      options: [
        { label: "允许一次", description: "Allow this operation once" },
        { label: "本会话允许", description: "Allow equivalent operations for this session" },
        { label: "拒绝", description: "Decline this operation" },
        { label: "取消", description: "Cancel the current operation" },
      ],
    });
  }
}
