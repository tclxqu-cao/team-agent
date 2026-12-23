import { join, resolve } from "node:path";
import { configuredMemoryService, memoryRuntimeEnvironment, openVikingExtractionQueue, type ExtractionQueue } from "@agent/memory-providers";
import { roleModel } from "../execution/role-model.js";
import { nativeTodoMcpConfiguration } from "../execution/runtime-tool-injection.js";
import { nativeMemoryMessages, projectSessionDetail, projectSessionSummary, type SessionProjectionOptions } from "./session-projection.js";
import { canStartSessionRun } from "../execution/session-run-admission.js";
import { randomUUID } from "node:crypto";
import {
  type SessionForkPoint,
  paginateSessionHistory,
  sessionHistoryMessageId,
  sessionQueueItemKind,
  EngineSwitchDelivery,
  EngineThreadHistoryRecall,
  renderContextHandoff,
  scopedHistory,
  SessionQueryIndexCache,
  SQLiteMemoryStore,
  SessionFileChangeCache,
  type Message,
  type SessionGoal,
  type SessionGoalState,
  type SessionMessagePayload,
  type SessionHistoryQuery,
  type SessionQueryIndex,
  type SessionToolResultBody,
  type SessionToolResultRef,
  type ToolPermissionMode,
  logGlobal,
} from "@agent/core";
import { normalizeAgentWorkspacePath, workspacePageSize } from "../workspace/agent-workspace-index.js";
import { supportsContextFork } from "../session/context-session-fork.js";
import {
  parseNativeGoalMutation,
  type NativeGoalMutation,
  type NativeSessionGoal,
} from "../execution/native-session-goal.js";
import { resolveNativeRuntimeSocketPath } from "./socket-server.js";
import {
  prepareTodoInjection,
  withSessionHistoryMcp,
  TODO_MCP_UNAVAILABLE_EVENT,
  type RuntimeTodoContext,
} from "../execution/runtime-tool-injection";
import { parseHostedCaId } from "../customer-agent/hosted-ca-protocol.js";
import { decodeUnifiedSessionId } from "../session/session-id.js";
import {
  type AgentType,
  type AgentWorkspace,
  type CreateRuntimeSessionOptions,
  type EngineThreadSessionSummary,
  type ImportAgentWorkspaceResult,
  type NativeComposerCatalog,
  type NativeRunOverrides,
  type RuntimeHealth,
  type RuntimeBackgroundJob,
  type RuntimeBackgroundJobOutput,
  type RuntimeBackgroundJobStopResult,
  type RuntimeModelInfo,
  type RuntimeQuestionAnswer,
  type RuntimeRunOptions,
  type UnifiedSessionDetail,
  type UnifiedSessionSummary,
  type WorkspacePage,
  type WorkspaceQuery,
  type WorkspaceSessionQuery,
  RuntimeSessionError,
} from "../types.js";
import { shouldReuseSessionDetailCache, type UnifiedSessionService } from "../session/unified-session-service.js";
import { isZCodeMissingSession } from "../zcode/zcode-session-errors.js";
import type {
  NativeAgentType,
  NativeRuntimeController,
  NativeRuntimeAbortOptions,
  BrokerRunEvent,
  BrokerRunStart,
  BrokerGoalEnqueueResult,
  BrokerMessageSteerResult,
  BrokerQueuedMessageInput,
  NativeRuntimeBrokerSnapshot,
  BrokerRunRecord,
  BrokerSubscription,
} from "./contracts.js";
import { restoreHarnessPagedInputIdentity, restoreHarnessInputQueryIdentity } from "./session-projection.js";
import {
  mergePendingSessionContext,
  isMaterializedPendingSession,
  supportsPersistedDraft,
  isTerminalEvent,
} from "./session-state.js";
import type { BrokerState } from "./state.js";

const ABORT_FALLBACK_MS = 3_000;
const RELEASE_SETTLE_TIMEOUT_MS = ABORT_FALLBACK_MS + 1_000;

interface LocalBrokerSubscription extends BrokerSubscription {
  listener: (event: BrokerRunEvent) => void;
}

function activityMetadata(session: UnifiedSessionSummary): UnifiedSessionSummary {
  return { id: session.id, agentType: session.agentType, nativeSessionId: session.nativeSessionId,
    title: session.title, cwd: session.cwd, projectId: session.projectId, parentSessionId: session.parentSessionId,
    created: session.created, updated: session.updated, completedAt: session.completedAt, status: session.status, occupancy: session.occupancy,
    sourceLabel: session.sourceLabel, canResume: session.canResume, canDelete: session.canDelete,
    readOnly: session.readOnly, compatibility: session.compatibility };
}

interface ForkHistoryFiles {
  materialize(input: { id: string; messages: Message[]; workStateText: string }): Promise<string>;
  remove(id: string): void;
}

export class RuntimeCoordinator {
  private memoryExtraction?: ExtractionQueue;
  private memoryExtractionFingerprint?: string;
  private readonly memoryRefresh: ReturnType<typeof setInterval>;
  private readonly fileChanges = new SessionFileChangeCache();
  private readonly runtime: UnifiedSessionService;
  private readonly activeExecutions = new Map<string, Promise<void>>();
  private readonly hostedCaStarts = new Map<string, AbortController>();
  private readonly goalSteers = new Map<string, { goalId: string; promise: Promise<BrokerMessageSteerResult> }>();
  private readonly queueAdmissions = new Map<
    string,
    { itemId: string; promise: Promise<BrokerRunStart | undefined> }
  >();
  private readonly localSubscribers = new Set<LocalBrokerSubscription>();
  private readonly pendingCreations = new Map<string, UnifiedSessionSummary>();
  private readonly recentRunSessions = new Map<string, UnifiedSessionSummary>();
  private readonly cancellationConfirmationTimeouts = new Set<string>();
  private readonly queryIndexCache = new SessionQueryIndexCache();
  private stopped = false;
  private readonly abortFallbackTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly state: BrokerState,
    runtime: UnifiedSessionService | ((onApprovalResolved: (questionId: string) => void) => UnifiedSessionService),
    private readonly publishSocketEvent: (sessionId: string, event: BrokerRunEvent) => void,
    private readonly forkHistoryFiles: ForkHistoryFiles,
    private readonly runtimeDirectory: string,
  ) {
    this.runtime = typeof runtime === "function"
      ? runtime(questionId => this.handleApprovalResolved(questionId))
      : runtime;
    const pendingSessions = this.state.listPendingSessions();
    for (const pending of pendingSessions) this.pendingCreations.set(pending.id, pending);
    this.runtime.restoreDrafts?.(pendingSessions);
    this.refreshMemoryExtraction();
    this.memoryRefresh = setInterval(() => this.refreshMemoryExtraction(), 15_000);
    this.memoryRefresh.unref();
  }

  private refreshMemoryExtraction(): ExtractionQueue | undefined {
    const dataDir = process.env.AGENT_DATA_DIR;
    const env = dataDir ? memoryRuntimeEnvironment(dataDir) : process.env;
    const fingerprint = JSON.stringify([
      env.AGENTROAM_MEMORY_ENGINE, env.AGENTROAM_OPENVIKING_URL, env.AGENTROAM_OPENVIKING_API_KEY,
      env.AGENTROAM_OPENVIKING_AUTO_EXTRACT, env.AGENTROAM_OPENVIKING_SCOPED, env.AGENTROAM_OPENVIKING_INSTANCE,
    ]);
    if (fingerprint === this.memoryExtractionFingerprint) return this.memoryExtraction;
    this.memoryExtractionFingerprint = fingerprint;
    this.memoryExtraction?.stop();
    this.memoryExtraction = openVikingExtractionQueue(join(this.runtimeDirectory, "memory-jobs"), async source => {
      const snapshot = this.state.memoryRun?.(source.sessionId, source.runId);
      return snapshot ? nativeMemoryMessages(snapshot.run, snapshot.events) : null;
    }, () => logGlobal("warn", "native-broker", "OpenViking extraction will retry"), env);
    this.memoryExtraction?.start();
    return this.memoryExtraction;
  }

  protected recoverInterruptedRuns(endInterruptedGoals?: boolean): void {
    this.state.recoverInterruptedRuns(endInterruptedGoals);
    this.resumeQueues();
  }

  resumeHostedCaQueues(scope: string): void {
    this.resumeQueues(scope);
  }

  private resumeQueues(scope?: string): void {
    // Registration must not promote another host's queue. Reuse the same
    // active-run and steering checks as normal session reconciliation.
    for (const sessionId of this.state.listPendingQueueSessionIds()) {
      if (hostedCaScope(sessionId) !== scope) continue;
      void this.getGoals(sessionId).catch(error => {
        logGlobal("error", "native-broker", "queue recovery failed", error, { sessionId });
      });
    }
  }

  protected beginStop(): void {
    this.stopped = true;
    clearInterval(this.memoryRefresh);
    this.memoryExtraction?.stop();
    for (const timer of this.abortFallbackTimers) clearTimeout(timer);
    this.abortFallbackTimers.clear();
    this.localSubscribers.clear();
  }

  protected async dispose(): Promise<void> {
    try {
      // Closing the reverse socket settles in-flight CA callbacks. Let the
      // corresponding runs persist their interruption before closing SQLite.
      const hosted = [...this.hostedCaStarts.keys()].map(id => this.activeExecutions.get(id));
      await Promise.allSettled(hosted);
      await this.runtime.dispose();
    } finally {
      this.state.close();
    }
  }

  async bindTodoContext(sessionId: string, context: RuntimeTodoContext): Promise<{ ok: true }> {
    await this.state.todoOutbox.bind(sessionId, context, () => {
      const queue = this.state.getGoalState(sessionId);
      return !this.activeExecutions.has(sessionId) && !this.state.activeRun(sessionId) && !queue.active && queue.queued.length === 0;
    });
    return { ok: true };
  }

  private projectSummary(summary: UnifiedSessionSummary, options?: { includeQueue?: boolean }): UnifiedSessionSummary {
    return projectSessionSummary(summary, this.state.readSummaryFacts(summary, options?.includeQueue !== false));
  }

  private projectDetail(detail: UnifiedSessionDetail, options: SessionProjectionOptions = {}): UnifiedSessionDetail {
    const facts = this.state.readHistoryFacts(detail, options);
    return projectSessionDetail(detail, this.projectSummary(detail), facts, options);
  }

  async health(): Promise<RuntimeHealth[]> {
    return this.runtime.health();
  }

  async list(projectId?: string): Promise<UnifiedSessionSummary[]> {
    return this.state
      .filterHiddenSessions(this.mergePending(await this.runtime.list(projectId), projectId))
      .map((session) => this.projectSummary(session));
  }

  async liveSessions(): Promise<{ sessions: UnifiedSessionSummary[]; agentTypes: AgentType[] }> {
    const live = await this.runtime.liveSessions();
    const rows = new Map([...live.sessions, ...this.pendingCreations.values()].map(session => [session.id, session]));
    for (const [id, remembered] of this.recentRunSessions) {
      const activity = this.state.sessionRunActivity(id);
      const row = rows.get(id) ?? remembered;
      // Another client of the shared Codex app-server can run a turn without an external writer lock.
      const nativeRunning = live.sessions.some(session => session.id === id && session.status === "running"
        && (session.occupancy === "owned-externally" || (session.agentType === "codex" && session.occupancy === "available")));
      if (!activity) continue;
      // Shared Codex and Harness turns can finish without a new broker run.
      const newerSharedActivity = (row.agentType === "codex" || row.agentType === "deepseek-harness")
        && row.updated > activity.updated;
      const status = newerSharedActivity ? row.status : remembered.status === "running" ? "idle" : remembered.status;
      rows.set(id, { ...row, updated: activity.updated > row.updated ? activity.updated : row.updated,
        status: activity.active || nativeRunning ? "running" : status });
    }
    const recent = Date.now() - 60_000;
    const sessions = this.state.filterHiddenSessions([...rows.values()].filter(session => session.status === "running"
      || this.pendingCreations.has(session.id) || this.recentRunSessions.has(session.id)
      || Date.parse(session.created) >= recent || Date.parse(session.updated) >= recent));
    return { sessions: sessions.map(session => this.projectSummary(activityMetadata(session), { includeQueue: false })), agentTypes: live.agentTypes };
  }

  listWorkspaces(agentType: NativeAgentType, query?: WorkspaceQuery): Promise<WorkspacePage<AgentWorkspace>> {
    return this.runtime.listWorkspaces(agentType, query);
  }

  importWorkspace(
    agentType: NativeAgentType,
    path: string,
    name?: string,
  ): Promise<ImportAgentWorkspaceResult> {
    return this.runtime.importWorkspace(agentType, path, name);
  }

  async listWorkspaceSessions(
    agentType: NativeAgentType,
    workspaceId: string,
    query?: WorkspaceSessionQuery,
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    const limit = workspacePageSize(query?.limit);
    const discovered: UnifiedSessionSummary[] = [];
    const seenSessionIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor = query?.cursor ?? null;
    let nextCursor: string | null = cursor;
    let watermark: string | null = null;
    let stale = false;
    let refreshing = false;
    let firstPage = true;

    while (firstPage || (nextCursor && this.state.filterHiddenSessions(discovered).length < limit)) {
      if (cursor) {
        if (seenCursors.has(cursor)) {
          throw new RuntimeSessionError("Workspace pagination cursor did not advance", "NATIVE_PROTOCOL_ERROR");
        }
        seenCursors.add(cursor);
      }
      const visibleCount = this.state.filterHiddenSessions(discovered).length;
      const page = await this.runtime.listWorkspaceSessions(agentType, workspaceId, {
        ...query,
        cursor,
        limit: Math.max(1, limit - visibleCount),
        refresh: firstPage && query?.refresh === true,
      });
      if (firstPage) watermark = page.watermark;
      stale ||= page.stale === true;
      refreshing ||= page.refreshing === true;
      for (const session of page.data) {
        if (seenSessionIds.has(session.id)) continue;
        seenSessionIds.add(session.id);
        discovered.push(session);
      }
      nextCursor = page.nextCursor;
      cursor = nextCursor;
      firstPage = false;
    }

    const imported = this.state.findImportedWorkspace(agentType, workspaceId);
    return {
      nextCursor,
      watermark,
      ...(stale ? { stale: true } : {}),
      ...(refreshing ? { refreshing: true } : {}),
      data: this.state.filterHiddenSessions(this.mergePending(
        discovered,
        undefined,
        (session) => session.agentType === agentType && (
          session.projectId === workspaceId
          || Boolean(imported && session.cwd && normalizeAgentWorkspacePath(session.cwd) === imported.normalizedPath)
        ),
      )).map((session) => this.projectSummary(session)),
    };
  }

  async refresh(projectId?: string): Promise<UnifiedSessionSummary[]> {
    return this.state
      .filterHiddenSessions(this.mergePending(await this.runtime.refresh(projectId), projectId))
      .map((session) => this.projectSummary(session));
  }

  async create(options: CreateRuntimeSessionOptions & { agentType: AgentType }): Promise<UnifiedSessionSummary> {
    const c = options.todoContext;
    if (!c?.executionId) return this.createRuntimeSession(options);
    const previous = this.state.todoOutbox.sessionForExecution(c);
    if (previous) return this.getSummary(previous);
    const key = `${c.serviceId}:${c.ownerId}:${c.executionId}`;
    const existing = this.todoDraftCreations.get(key); if (existing) return existing;
    const operation = this.createRuntimeSession(options); this.todoDraftCreations.set(key, operation);
    try { return await operation; } finally { this.todoDraftCreations.delete(key); }
  }
  private readonly todoDraftCreations = new Map<string, Promise<UnifiedSessionSummary>>();
  private async createRuntimeSession(options: CreateRuntimeSessionOptions & { agentType: AgentType }): Promise<UnifiedSessionSummary> {
    console.log(`[broker-host ${new Date().toISOString().slice(11,23)}] create enter: agentType=${options.agentType} cwd=${options.cwd}`);
    try {
      const injection = options.todoContext && options.agentType !== "customer-agent" ? await prepareTodoInjection(options.todoContext, options.agentType).catch(error => { if (options.todoContext?.executionId) throw error; return undefined; }) : undefined;
      if (options.todoContext?.executionId && injection?.status !== "configured") throw new Error("Scheduled Todo MCP injection is unavailable for this Agent");
      const configured = injection?.status === "configured" ? injection.configuration : options.todoMcp;
      const todoMcp = options.historyThreadKey && options.historyRecordId && options.agentType !== "customer-agent" && !options.todoContext?.executionId
        ? withSessionHistoryMcp(configured, options.historyThreadKey, options.historyRecordId, this.runtimeDirectory) : configured;
      const created = await this.runtime.create({ ...options, ...(todoMcp ? { todoMcp } : {}) });
      if (options.todoContext) this.state.todoOutbox.set(created.id, options.todoContext);
      console.log(`[broker-host ${new Date().toISOString().slice(11,23)}] create exit: ${created.id}`);
      this.pendingCreations.set(created.id, created);
      if (supportsPersistedDraft(created.agentType)) this.state.savePendingSession(created);
      this.state.trackPendingAutoTitle(created.id, options.title);
      return this.projectSummary(created);
    } catch (error) {
      console.log(`[broker-host] create failed:`, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async fork(id: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    this.state.assertSessionVisible(id);
    if (supportsContextFork(decodeNativeSessionId(id).agentType)) return this.forkFromHistory(id, point);
    const forked = point ? await this.runtime.fork(id, point) : await this.runtime.fork(id);
    this.pendingCreations.set(forked.id, forked);
    return this.projectSummary(forked);
  }

  private async forkFromHistory(id: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    const source = await this.get(id);
    const agentType = decodeNativeSessionId(id).agentType;
    const messageId = point?.messageId;
    let end = source.messages.length - 1;
    for (; end >= 0; end--) {
      const message = source.messages[end];
      const candidate = message.presentation?.forkPoint?.messageId;
      if (!candidate) continue;
      if (!point || messageId === candidate || (messageId && messageId === message.historyId)) break;
      // Clients opened before ZCode began preserving native IDs still hold synthetic fork points.
      if (agentType === "zcode" && messageId === sessionHistoryMessageId(end, message)) break;
    }
    if (end < 0) throw new RuntimeSessionError("该轮次不存在或尚未完成，请刷新会话后重试", "INVALID_SESSION_ID");
    if (!source.cwd) throw new RuntimeSessionError("源会话没有本地工作目录", "OPERATION_NOT_SUPPORTED");
    const handoffId = randomUUID();
    const inherited = scopedHistory(source.messages.slice(0, end + 1), handoffId).map(message => {
      if (message.presentation?.question?.status !== "pending") return message;
      return { ...message, presentation: { ...message.presentation, question: { ...message.presentation.question, status: "cancelled" as const } } };
    });
    const workStateText = `工作目录：${source.cwd}`;
    let target: UnifiedSessionSummary | undefined;
    try {
      const historyFile = await this.forkHistoryFiles.materialize({ id: handoffId, messages: inherited, workStateText });
      const rendered = renderContextHandoff(inherited, source.title, agentType, { purpose: "fork", historyFile, workStateText });
      target = await this.createRuntimeSession({
        agentType, cwd: source.cwd, projectId: source.projectId, title: `${source.title}（副本）`,
      });
      if (target.id === source.id || target.agentType !== agentType) {
        throw new RuntimeSessionError("引擎未返回独立的副本会话", "NATIVE_PROTOCOL_ERROR");
      }
      this.state.engineSwitch.handoffs.insert({
        id: handoffId, threadKey: `fork:${target.id}`, fromSessionId: id, fromAgentType: agentType,
        toSessionId: target.id, toAgentType: agentType, strategy: "full", status: "pending",
        createdBy: "user", created: new Date().toISOString(), consumedAt: null,
        historyFile, forkHistory: inherited, ...rendered,
      });
      return target;
    } catch (error) {
      if (target && target.id !== source.id) {
        this.pendingCreations.delete(target.id);
        this.state.hideSession(target.id);
      }
      this.forkHistoryFiles.remove(handoffId);
      throw error;
    }
  }

  private async restoreMissingZCodeFork(id: string, error: unknown): Promise<UnifiedSessionSummary | undefined> {
    const { agentType, nativeSessionId } = decodeNativeSessionId(id);
    if (agentType !== "zcode") return;
    if (!isZCodeMissingSession(error, nativeSessionId)
      && !(error instanceof RuntimeSessionError && error.code === "SESSION_NOT_FOUND")) return;
    const handoff = this.state.forkHandoffForSession(id);
    if (handoff?.status !== "pending") return;
    const source = await this.runtime.getRunSummary(handoff.fromSessionId).catch(() => null);
    if (!source?.cwd) return;
    this.state.assertSessionVisible(id);
    const restored = this.pendingCreations.get(id);
    if (restored) return restored;
    const draft: UnifiedSessionSummary = {
      id, agentType, nativeSessionId, title: `${source.title}（副本）`, cwd: source.cwd,
      projectId: source.projectId, created: handoff.created, updated: handoff.created,
      status: "idle", occupancy: "available", sourceLabel: "ZCode", canResume: true, canDelete: false,
    };
    this.runtime.restoreDrafts([draft]);
    this.state.savePendingSession(draft);
    this.pendingCreations.set(id, draft);
    return draft;
  }

  async delete(sessionId: string): Promise<void> {
    if (this.state.isSessionHidden(sessionId)) return;
    this.state.assertSessionCanHide(sessionId);
    if (decodeUnifiedSessionId(sessionId).agentType === "codex") {
      await this.runtime.archive(sessionId);
    }
    this.state.hideSession(sessionId);
    this.pendingCreations.delete(sessionId);
    this.runtime.invalidate(sessionId);
  }

  async get(id: string, query?: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
    const detail = await this.readHistory(id, query);
    const messages = this.fileChanges.project(id, detail.messages, detail.cwd);
    return messages === detail.messages ? detail : { ...detail, messages };
  }

  recallSessionHistory(threadKey: string, recordId: string, input: unknown, expectedSessionId?: string) {
    const thread = this.state.engineSwitch.threads.get(threadKey);
    const record = this.state.engineSwitch.records.list(threadKey, false).find(item => item.id === recordId);
    if (!thread || !record || record.toSessionId !== thread.currentSessionId || (expectedSessionId && thread.currentSessionId !== expectedSessionId)) throw new RuntimeSessionError("History tool belongs to another engine phase", "STALE_THREAD");
    return new EngineThreadHistoryRecall(this.state.engineSwitch, sessionId => this.get(sessionId)).lookup(thread.currentSessionId, input);
  }

  private async readHistory(id: string, query?: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
    this.state.assertSessionVisible(id);
    if (query) {
      // Adapter-native windowed read (Codex turn paging): skips the full
      // transcript read and serves one self-consistent ordinal space for
      // cursors, historyIds and anchors. Only tail-inclusive pages merge the
      // retained run — the merge anchors on the run's user message and would
      // append the whole live turn to an older page that lacks it.
      // The service returns null when paging is unsupported. Stale cursors and
      // runtime failures must reach the caller, which can recover its window.
      const native = await this.runtime.getPagedDetail?.(id, query);
      if (native) {
        const progressiveDelivery = native.history?.delivery === "core"
          || native.history?.delivery === "trace";
        return this.projectDetail(native, {
          windowed: true,
          mergeProjection: !progressiveDelivery && native.history?.newerCursor == null,
          // Restore only actionable cards before advancing the SSE cursor.
          // Tool/commentary history must remain in the lazy trace path.
          includePendingQuestions: native.history?.delivery === "core" && native.history.newerCursor == null,
        });
      }
    }
    try {
      // Reconcile retained run events against the complete transcript before
      // paging, otherwise the run input can be projected once per page.
      const detail = await this.runtime.getUnpaginated(id, shouldReuseSessionDetailCache(query));
      const projected = this.projectDetail(detail);
      this.queryIndexCache.getOrCreate(id, projected.messages);
      return restoreHarnessPagedInputIdentity(query
        ? { ...projected, ...paginateSessionHistory(projected.messages, projected.events, query, {
            includePendingQuestions: true,
          }) }
        : projected);
    } catch (error) {
      const pending = this.pendingCreations.get(id) ?? await this.restoreMissingZCodeFork(id, error);
      if (!pending) throw error;
      const projected = this.projectDetail({ ...pending, messages: [], events: [] });
      return restoreHarnessPagedInputIdentity(query
        ? { ...projected, ...paginateSessionHistory(projected.messages, projected.events, query, {
            includePendingQuestions: true,
          }) }
        : projected);
    }
  }

  async getSummary(id: string): Promise<EngineThreadSessionSummary> {
    this.state.assertSessionVisible(id);
    const summary = this.projectSummary(await this.getRunSummary(id));
    const { messages: _messages, events: _events, ...metadata } = summary as UnifiedSessionSummary & Partial<UnifiedSessionDetail>;
    return metadata;
  }

  async getQueryIndex(id: string): Promise<SessionQueryIndex> {
    this.state.assertSessionVisible(id);
    // Adapter-native ordinal space (e.g. Codex turn paging) wins when present;
    // cursors and anchors must not mix with the legacy full-read space.
    const native = await this.runtime.getQueryIndexNative?.(id).catch(() => null);
    if (native) return native;
    try {
      const detail = await this.runtime.getUnpaginated(id, true);
      const projected = this.projectDetail(detail);
      const index = this.queryIndexCache.getOrCreate(id, projected.messages);
      return projected.agentType === "deepseek-harness" ? restoreHarnessInputQueryIdentity(index, projected.messages) : index;
    } catch (error) {
      const pending = this.pendingCreations.get(id) ?? await this.restoreMissingZCodeFork(id, error);
      if (!pending) throw error;
      const projected = this.projectDetail({ ...pending, messages: [], events: [] });
      const index = this.queryIndexCache.getOrCreate(id, projected.messages);
      return projected.agentType === "deepseek-harness" ? restoreHarnessInputQueryIdentity(index, projected.messages) : index;
    }
  }

  async getSessionToolResult(
    id: string,
    ref: Pick<SessionToolResultRef, "turnId" | "itemId" | "revision">,
  ): Promise<SessionToolResultBody> {
    this.state.assertSessionVisible(id);
    return this.runtime.getSessionToolResult(id, ref);
  }

  async getSessionWatchPath(id: string): Promise<string | null> {
    this.state.assertSessionVisible(id);
    return this.runtime.getSessionWatchPath(id);
  }

  private async getRunSummary(id: string): Promise<UnifiedSessionSummary> {
    try {
      return await this.runtime.getRunSummary(id);
    } catch (error) {
      const draft = await this.restoreMissingZCodeFork(id, error);
      if (!draft) throw error;
      return draft;
    }
  }

  async startRun(
    sessionId: string,
    input: string,
    images?: string[],
    controller: NativeRuntimeController = "web",
    goalId?: string,
    agentIds?: string[],
    agentName?: string,
    runOverrides?: NativeRunOverrides,
    admissionOptions: { deferIfNativeBusy?: boolean } = {},
  ): Promise<BrokerRunStart> {
    this.state.assertSessionVisible(sessionId);
    const settlingExecution = this.activeExecutions.get(sessionId);
    if (settlingExecution && !this.state.activeRun(sessionId)) {
      await settlingExecution;
    }
    const decoded = decodeNativeSessionId(sessionId);
    if (runOverrides?.attachments?.length) await this.runtime.assertPromptFileAttachments(decoded.agentType);
    let runSummary: UnifiedSessionSummary;
    try {
      const detail = await this.getRunSummary(sessionId);
      runSummary = detail;
      if (this.cancellationConfirmationTimeouts.has(sessionId)) {
        if (detail.status === "running") {
          throw new RuntimeSessionError("Codex session is still stopping", "SESSION_ALREADY_RUNNING");
        }
        this.cancellationConfirmationTimeouts.delete(sessionId);
      }
      const admissionMode = this.runtime.runAdmissionMode?.(decoded.agentType);
      if (
        admissionOptions.deferIfNativeBusy
        && admissionMode === "adapter-writer-lock"
        && detail.status === "running"
      ) {
        throw new RuntimeSessionError("Codex session is already running", "SESSION_ALREADY_RUNNING");
      }
      if (!canStartSessionRun(detail, admissionMode)) {
        this.state.recordExplicitExternalOwnership(sessionId);
        throw new RuntimeSessionError("Session is currently owned by another client", "SESSION_OCCUPIED");
      }
    } catch (error) {
      if (error instanceof RuntimeSessionError && error.code === "SESSION_OCCUPIED") {
        this.state.recordExplicitExternalOwnership(sessionId);
      }
      throw error;
    }
    const admission = this.state.admit({
      sessionId,
      agentType: decoded.agentType,
      nativeSessionId: decoded.nativeSessionId,
      message: input,
      controller,
      goalId,
    });
    this.recentRunSessions.delete(sessionId);
    if (!hostedCaScope(sessionId)) this.recentRunSessions.set(sessionId, activityMetadata(runSummary!));
    if (this.recentRunSessions.size > 256) this.recentRunSessions.delete(this.recentRunSessions.keys().next().value!);
    this.state.clearStopIntent(sessionId);
    if (decoded.agentType === "codex" && admission.autoTitle) {
      await this.runtime.rename(sessionId, admission.autoTitle).catch(() => undefined);
    }
    const run = admission.run;
    const hostedCa = hostedCaScope(sessionId) ? new AbortController() : undefined;
    if (hostedCa) this.hostedCaStarts.set(sessionId, hostedCa);
    const execution = this.executeRun(run, images, agentIds, agentName, runOverrides, hostedCa?.signal, runSummary.cwd);
    this.activeExecutions.set(sessionId, execution);
    const clearExecution = () => {
      if (this.activeExecutions.get(sessionId) === execution) {
        this.activeExecutions.delete(sessionId);
        this.hostedCaStarts.delete(sessionId);
      }
    };
    void execution.then(clearExecution, clearExecution);
    return {
      runId: run.runId,
      snapshotRevision: run.nextSequence,
      permissionMode: run.permissionMode,
    };
  }

  async listModels(agentType: NativeAgentType): Promise<RuntimeModelInfo[]> {
    return this.runtime.listModels(agentType);
  }

  getCodexComposerCatalog(cwd: string, fileQuery?: string): Promise<NativeComposerCatalog> {
    return this.runtime.getCodexComposerCatalog(cwd, fileQuery);
  }

  requestComposerPrediction(sessionId: string, turnId: string): Promise<string | null> {
    this.state.assertSessionVisible(sessionId);
    if (this.state.activeRun(sessionId)) return Promise.resolve(null);
    return this.runtime.requestComposerPrediction(sessionId, turnId);
  }

  async getGoals(
    sessionId: string,
    controller: NativeRuntimeController = "web",
    resume = true,
  ): Promise<SessionGoalState> {
    let state = this.state.getGoalState(sessionId);
    if (!resume || this.goalSteers.has(sessionId)) return state;
    if (!state.active && state.queued.length > 0 && !this.state.activeRun(sessionId)) {
      state = this.state.promoteNextItem(sessionId);
    }
    if (state.active && !this.state.activeRun(sessionId)) {
      if (!await this.canResumeTimedOutQueue(sessionId)) return this.state.deferMessageAdmission(sessionId, state.active.id);
      await this.startQueueItemAfterSettling(state.active, controller);
    }
    return this.state.getGoalState(sessionId);
  }

  async enqueueGoal(
    sessionId: string,
    objective: string,
    sourceMessageId?: string,
    controller: NativeRuntimeController = "web",
  ): Promise<BrokerGoalEnqueueResult> {
    decodeNativeSessionId(sessionId);
    const hadActive = Boolean(this.state.getGoalState(sessionId).active);
    const state = this.state.enqueueGoal(sessionId, objective, sourceMessageId);
    if (hadActive || !state.active) return { state };
    if (!await this.canResumeTimedOutQueue(sessionId)) return { state };
    const started = await this.startQueueItemAfterSettling(state.active, controller);
    return {
      state: this.state.getGoalState(sessionId),
      ...(started ? { started } : {}),
    };
  }

  reorderGoals(sessionId: string, orderedIds: readonly string[]): SessionGoalState {
    decodeNativeSessionId(sessionId);
    return this.state.reorderGoals(sessionId, orderedIds);
  }

  updateGoal(sessionId: string, goalId: string, objective: string): SessionGoalState {
    this.state.assertSessionVisible(sessionId);
    decodeNativeSessionId(sessionId);
    this.state.assertEngineThreadRunnable(sessionId);
    if (this.goalSteers.get(sessionId)?.goalId === goalId) {
      throw new RuntimeSessionError("目标正在插入，请稍后再编辑", "SESSION_ALREADY_RUNNING");
    }
    return this.state.updateGoal(sessionId, goalId, objective);
  }

  async enqueueMessage(
    sessionId: string,
    input: BrokerQueuedMessageInput,
    controller: NativeRuntimeController = "web",
  ): Promise<BrokerGoalEnqueueResult> {
    const { agentType } = decodeNativeSessionId(sessionId);
    if (input.messagePayload?.runOptions?.attachments?.length) await this.runtime.assertPromptFileAttachments(agentType);
    const state = this.state.enqueueMessage(sessionId, input);
    if (this.state.startedMessage(sessionId, input.sourceMessageId)) return { state };
    if (!state.active || this.state.activeRun(sessionId)) return { state };
    if (!await this.canResumeTimedOutQueue(sessionId)) return {
      state: this.state.deferMessageAdmission(sessionId, state.active.id),
    };
    if (this.state.startedMessage(sessionId, input.sourceMessageId)) return { state: this.state.enqueueMessage(sessionId, input) };
    const started = await this.startQueueItemAfterSettling(state.active, controller);
    return {
      state: this.state.getGoalState(sessionId),
      ...(started ? { started } : {}),
    };
  }

  reorderMessages(sessionId: string, orderedIds: readonly string[]): SessionGoalState {
    decodeNativeSessionId(sessionId);
    return this.state.reorderMessages(sessionId, orderedIds);
  }

  async updateMessage(
    sessionId: string,
    messageId: string,
    content: string,
    messagePayload?: SessionMessagePayload,
  ): Promise<SessionGoalState> {
    const { agentType } = decodeNativeSessionId(sessionId);
    if (messagePayload?.runOptions?.attachments?.length) await this.runtime.assertPromptFileAttachments(agentType);
    return this.state.updateMessage(sessionId, messageId, content, messagePayload);
  }

  cancelMessage(sessionId: string, messageId: string): SessionGoalState {
    decodeNativeSessionId(sessionId);
    return this.state.cancelMessage(sessionId, messageId);
  }

  async steerMessage(sessionId: string, messageId: string, kind?: "goal"): Promise<BrokerMessageSteerResult> {
    if (kind === "goal") return this.steerQueuedGoal(sessionId, messageId);
    const native = decodeNativeSessionId(sessionId);
    const item = this.state.queuedMessages(sessionId).find((message) => message.id === messageId);
    if (!item) {
      return { steered: true, state: this.state.getGoalState(sessionId) };
    }
    if (native.agentType === "zcode" && item.messagePayload?.images?.length) {
      throw new RuntimeSessionError("ZCode 暂不支持插入图片消息，原消息已保留在队列中", "OPERATION_NOT_SUPPORTED");
    }
    const durableSteering = native.agentType === "copilot" || native.agentType === "zcode" || native.agentType === "claude-code";
    const run = this.state.activeRun(sessionId);
    const { images, runOptions } = item.messagePayload ?? {};
    const steered = runOptions?.attachments?.length
      ? await this.runtime.steer(sessionId, item.objective, durableSteering ? messageId : undefined, images, runOptions.attachments)
      : images?.length
      ? await this.runtime.steer(sessionId, item.objective, durableSteering ? messageId : undefined, images)
      : durableSteering
      ? await this.runtime.steer(sessionId, item.objective, messageId)
      : await this.runtime.steer(sessionId, item.objective);
    return {
      steered,
      state: steered
        ? durableSteering
          ? this.state.completeSteeredMessage(sessionId, messageId, run)
          : this.state.cancelMessage(sessionId, messageId)
        : this.state.getGoalState(sessionId),
    };
  }

  private async steerQueuedGoal(sessionId: string, goalId: string): Promise<BrokerMessageSteerResult> {
    this.state.assertSessionVisible(sessionId);
    this.state.assertEngineThreadRunnable(sessionId);
    const pending = this.goalSteers.get(sessionId);
    if (pending) {
      if (pending.goalId === goalId) return pending.promise;
      throw new RuntimeSessionError("已有目标正在插入", "SESSION_ALREADY_RUNNING");
    }
    const state = this.state.getGoalState(sessionId);
    if (state.history.some(goal => goal.id === goalId && goal.lastReason === "steered")) return { steered: true, state };
    const goal = state.queued.find(item => item.id === goalId && sessionQueueItemKind(item) === "goal");
    const run = this.state.activeRun(sessionId);
    // A ZCode guide is ordinary text. Only startQueueItem can run a verified native goal.
    if (!goal || !run || run.agentType === "zcode") return { steered: false, state };
    const promise = Promise.resolve().then(async () => {
      const messageId = run.agentType === "copilot" || run.agentType === "claude-code" ? goal.id : undefined;
      const steered = await this.runtime.steer(sessionId, goal.objective, messageId);
      return { steered, state: steered
        ? this.state.completeSteeredGoal(sessionId, goal, run) : this.state.getGoalState(sessionId) };
    });
    this.goalSteers.set(sessionId, { goalId, promise });
    try { return await promise; }
    finally { this.goalSteers.delete(sessionId); }
  }

  async cancelGoal(
    sessionId: string,
    goalId: string,
    controller: NativeRuntimeController = "web",
  ): Promise<SessionGoalState> {
    decodeNativeSessionId(sessionId);
    if (this.goalSteers.has(sessionId)) {
      throw new RuntimeSessionError("目标正在插入，请稍后再删除", "SESSION_ALREADY_RUNNING");
    }
    const wasActive = this.state.getGoalState(sessionId).active?.id === goalId;
    const activeRun = this.state.activeRun(sessionId);
    const state = this.state.cancelGoal(sessionId, goalId);
    if (wasActive && activeRun?.goalId === goalId) {
      await this.runtime.abort(sessionId).catch(() => undefined);
      if (!this.state.activeRun(sessionId) && state.active) void this.startQueueItem(state.active, controller);
    } else if (wasActive && !activeRun && state.active) {
      void this.startQueueItem(state.active, controller);
    }
    return state;
  }

  subscribe(sessionId: string, afterSequence: number, listener: (event: BrokerRunEvent) => void): () => void {
    const snapshot = this.state.getSnapshot(sessionId, afterSequence);
    for (const event of snapshot.events) listener(event);
    const subscription: LocalBrokerSubscription = {
      sessionId,
      runId: snapshot.runId,
      afterSequence: snapshot.snapshotRevision,
      listener,
    };
    this.localSubscribers.add(subscription);
    return () => this.localSubscribers.delete(subscription);
  }

  snapshot(sessionId: string, afterSequence = 0): NativeRuntimeBrokerSnapshot {
    return this.state.getSnapshot(sessionId, afterSequence);
  }
  messageSnapshot(sessionId: string, sourceMessageId: string, afterSequence = 0, queueItemId?: string) {
    return this.state.messageSnapshot(sessionId, sourceMessageId, afterSequence, queueItemId);
  }

  async answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    const route = this.runtime.questionRoute?.(questionId);
    if (route) {
      const resolved = await this.runtime.answerQuestion(questionId, answer);
      if (resolved && route === "native-with-receipt") this.handleApprovalResolved(questionId);
      return resolved;
    }
    const run = this.state.claimApproval(questionId);
    if (!run) return false;
    try {
      const resolved = await this.runtime.answerQuestion(questionId, answer);
      if (resolved) {
        this.handleApprovalResolved(questionId);
        return true;
      }
    } catch (error) {
      if (error instanceof RuntimeSessionError && error.code === "QUESTION_ANSWER_FAILED") {
        this.state.restoreApproval(questionId);
        throw error;
      }
      // The app-server request can disappear after a native runtime restart.
      // Treat that as an interrupted turn rather than leaving a claimed card
      // that can no longer be answered after a page refresh.
    }

    const terminal = this.state.appendTerminal(run.runId, {
      type: "error",
      code: "APPROVAL_EXPIRED",
      message: "This approval request is no longer active; the native turn was interrupted. You can send again.",
    });
    if (terminal) this.broadcast(terminal);
    throw new RuntimeSessionError(
      "This approval request is no longer active; the native turn was interrupted.",
      "APPROVAL_EXPIRED",
    );
  }

  async abort(sessionId?: string, options: NativeRuntimeAbortOptions = {}): Promise<void> {
    if (!sessionId) return;
    const run = this.state.activeRun(sessionId);
    const currentRunId = run?.runId ?? this.state.getSnapshot(sessionId).runId;
    if (options.expectedRunId && options.expectedRunId !== currentRunId) {
      logGlobal("warn", "native-broker", "ignored stop for a different native run", undefined, {
        sessionId, runId: currentRunId, ...options,
      });
      throw new RuntimeSessionError("当前会话已进入新一轮，请确认当前任务后再停止", "STALE_SESSION_ANCHOR");
    }
    logGlobal("warn", "native-broker", "native stop requested", undefined, {
      sessionId, runId: currentRunId, controller: run?.controller, pid: process.pid,
      source: options.source ?? "broker-client", trigger: options.trigger ?? "api",
      expectedRunId: options.expectedRunId,
    });
    this.state.recordStopIntent(sessionId);
    this.hostedCaStarts.get(sessionId)?.abort();
    await this.runtime.abort(sessionId);
    // Codex confirms cancellation through its turn lifecycle. Keeping that run
    // authoritative also keeps immediate follow-ups durably queued while the
    // native turn is still stopping instead of exposing a false idle window.
    if (run && !this.stopped && decodeNativeSessionId(sessionId).agentType !== "codex") {
      const timer = setTimeout(() => {
        this.abortFallbackTimers.delete(timer);
        if (this.stopped) return;
        const terminal = this.state.appendTerminal(run.runId, {
          type: "error",
          code: "NATIVE_PROTOCOL_ERROR",
          message: "Native turn was interrupted before the runtime confirmed completion.",
        });
        if (terminal) this.broadcast(terminal);
      }, ABORT_FALLBACK_MS);
      this.abortFallbackTimers.add(timer);
      timer.unref?.();
    }
  }

  async release(sessionId: string): Promise<void> {
    const decoded = decodeNativeSessionId(sessionId);
    if (decoded.agentType !== "codex") {
      throw new RuntimeSessionError(
        "Only Codex sessions can be released to the native client",
        "OPERATION_NOT_SUPPORTED",
      );
    }

    const queue = this.state.getGoalState(sessionId);
    for (const item of queue.queued) {
      if (sessionQueueItemKind(item) === "message") this.state.cancelMessage(sessionId, item.id);
      else this.state.cancelGoal(sessionId, item.id);
    }
    if (queue.active) this.state.cancelGoal(sessionId, queue.active.id);

    const settlingExecution = this.activeExecutions.get(sessionId);
    if (this.state.activeRun(sessionId)) await this.abort(sessionId);
    if (settlingExecution) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, RELEASE_SETTLE_TIMEOUT_MS);
        void settlingExecution.then(
          () => { clearTimeout(timer); resolve(); },
          (error) => { clearTimeout(timer); reject(error); },
        );
      });
    }
    if (this.state.activeRun(sessionId)) {
      throw new RuntimeSessionError("Codex session is still stopping", "SESSION_ALREADY_RUNNING");
    }
    await this.runtime.release(sessionId);
    this.cancellationConfirmationTimeouts.delete(sessionId);
  }

  steer(sessionId: string, input: string): Promise<boolean> {
    const { agentType } = decodeUnifiedSessionId(sessionId);
    if (agentType !== "copilot" && agentType !== "claude-code") return this.runtime.steer(sessionId, input);
    const run = this.state.activeRun(sessionId);
    if (!run) return this.runtime.steer(sessionId, input);
    const id = randomUUID();
    return this.runtime.steer(sessionId, input, id).then(accepted => {
      if (accepted) this.state.recordDirectSteer(run, id, input);
      return accepted;
    });
  }

  async setNativeMode(sessionId: string, preset: string): Promise<UnifiedSessionSummary> {
    this.state.assertSessionVisible(sessionId);
    // Native adapters own whether their permission writer may run during a turn.
    return this.projectSummary(await this.runtime.setNativeMode(sessionId, preset));
  }

  async setNativePermissionPreset(sessionId: string, preset: string): Promise<UnifiedSessionSummary> {
    this.state.assertSessionVisible(sessionId);
    // Native adapters own whether their permission writer may run during a turn.
    return this.projectSummary(await this.runtime.setNativePermissionPreset(sessionId, preset));
  }

  async getNativeGoal(sessionId: string): Promise<NativeSessionGoal | null> {
    this.state.assertSessionVisible(sessionId);
    return this.runtime.getNativeGoal(sessionId);
  }

  async listBackgroundJobs(sessionId: string): Promise<RuntimeBackgroundJob[]> {
    this.state.assertSessionVisible(sessionId);
    return this.runtime.listBackgroundJobs(sessionId);
  }

  async getBackgroundJobOutput(sessionId: string, jobId: string): Promise<RuntimeBackgroundJobOutput> {
    this.state.assertSessionVisible(sessionId);
    return this.runtime.getBackgroundJobOutput(sessionId, jobId);
  }

  async stopBackgroundJob(sessionId: string, jobId: string): Promise<RuntimeBackgroundJobStopResult> {
    this.state.assertSessionVisible(sessionId);
    return this.runtime.stopBackgroundJob(sessionId, jobId);
  }

  async mutateNativeGoal(sessionId: string, mutation: NativeGoalMutation): Promise<NativeSessionGoal | null> {
    this.state.assertSessionVisible(sessionId);
    return this.runtime.mutateNativeGoal(sessionId, parseNativeGoalMutation(mutation));
  }

  setPermissionMode(sessionId: string, permissionMode: ToolPermissionMode): UnifiedSessionSummary {
    const { agentType, nativeSessionId } = decodeNativeSessionId(sessionId);
    if (agentType === "deepseek-harness" || agentType === "grok" || agentType === "agy") {
      throw new RuntimeSessionError(`${agentType} uses its native permission presets`, "OPERATION_NOT_SUPPORTED");
    }
    const run = this.state.activeRun(sessionId);
    const mode = this.state.setPermissionMode(sessionId, permissionMode);
    const base: UnifiedSessionSummary = {
      id: sessionId,
      agentType,
      nativeSessionId,
      title: "Native session",
      cwd: "",
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      status: run ? "running" : "idle",
      occupancy: run ? "owned-by-customer-agent" : "available",
      sourceLabel: "Native runtime broker",
      canResume: true,
      canDelete: false,
      permissionMode: mode,
    };
    return this.projectSummary(base);
  }

  handoff(sessionId: string, controller: NativeRuntimeController): NativeRuntimeBrokerSnapshot {
    return this.state.changeController(sessionId, controller);
  }

  private async executeRun(
    run: BrokerRunRecord,
    images?: string[],
    agentIds?: string[],
    agentName?: string,
    runOverrides?: NativeRunOverrides,
    hostedCaSignal?: AbortSignal,
    workspace?: string,
  ): Promise<void> {
    let terminalSeen = false;
    let completed = false;
    try {
      const delivery = new EngineSwitchDelivery(this.state.engineSwitch).prepare(run.sessionId, run.input, images);
      const activeItem = run.goalId ? this.state.getGoalState(run.sessionId).active : null;
      const options: RuntimeRunOptions = {
        permissionMode: run.permissionMode,
        brokerRunId: run.runId,
        ...(hostedCaSignal ? { hostedCaSignal } : {}),
        ...(runOverrides?.hostedCaRunToken ? { hostedCaRunToken: runOverrides.hostedCaRunToken } : {}),
        ...(runOverrides?.profileId ? { profileId: runOverrides.profileId } : {}),
        ...(runOverrides?.model ? { model: runOverrides.model } : {}),
        ...(runOverrides?.reasoningEffort ? { reasoningEffort: runOverrides.reasoningEffort } : {}),
        ...(run.agentType === "codex" && runOverrides?.codexMode ? { codexMode: runOverrides.codexMode } : {}),
        ...(runOverrides?.attachments?.length ? { attachments: runOverrides.attachments } : {}),
        ...(run.goalId && activeItem?.id === run.goalId && sessionQueueItemKind(activeItem) === "goal" ? {
          goal: {
            id: run.goalId,
            objective: activeItem.objective,
          },
        } : {}),
      };
      const sessionTodoContext = this.state.todoOutbox.get(run.sessionId);
      const todoContext = this.state.todoContextForRun(run, sessionTodoContext);
      // OpenCode must use this turn's scoped credentials when the broker owns the Todo context.
      if (sessionTodoContext && run.agentType === "opencode") options.todoMcp = null;
      if (sessionTodoContext?.executionId && !todoContext && run.agentType === "zcode") options.todoMcp = null;
      if (todoContext && run.agentType !== "customer-agent") {
        await this.state.todoOutbox.bindRun(todoContext, run.runId);
        if (todoContext.executionId && run.permissionMode === "full-access") options.scheduledFullAccess = true;
        const roleIds = runOverrides?.roleIds ?? agentIds ?? [];
        const engine = run.agentType;
        if (roleIds.length && !todoContext.executionId) {
          const model = await roleModel(todoContext.descriptorPath, roleIds, () => this.runtime.listModels(engine));
          if (model) options.model = model;
        }
        let todoInjectionUnavailable = false;
        try {
          const injection = await prepareTodoInjection(todoContext, run.agentType);
          if (injection.status !== "configured" && todoContext.executionId) throw new Error(injection.reason);
          const config = injection.status === "configured" ? injection.configuration : nativeTodoMcpConfiguration(todoContext);
          if (!todoContext.executionId) {
            if (workspace) config.env.AGENTROAM_WORKSPACE = workspace;
            if (roleIds.length) config.env.AGENTROAM_ROLE_IDS = JSON.stringify(roleIds);
            if (runOverrides?.allowBotTools !== undefined) {
              config.env.AGENTROAM_BOT_TOOLS = runOverrides.allowBotTools === false ? "0" : runOverrides.allowBotTools;
              if (runOverrides.botMemoryId) config.env.AGENTROAM_BOT_MEMORY_ID = runOverrides.botMemoryId;
            }
          }
          options.todoMcp = config;
        } catch (error) {
          if (todoContext.executionId) throw error;
          todoInjectionUnavailable = true;
        }
        if (todoInjectionUnavailable) {
          const warning = this.state.appendEvent(run.runId, TODO_MCP_UNAVAILABLE_EVENT);
          if (warning) this.broadcast(warning);
        }
        const modelId = todoContext.model;
        if (modelId && !options.model) {
          options.model = { id: modelId };
          if (run.agentType === "zcode") {
            // Native model IDs can contain "/", so resolve the provider from the catalog.
            const models = await this.runtime.listModels(run.agentType);
            const providers = new Set(models
              .filter(model => model.id === modelId)
              .map(model => model.providerID)
              .filter(Boolean));
            const [providerID] = providers;
            if (!providerID) {
              throw new RuntimeSessionError(`Scheduled ZCode model "${modelId}" is no longer available`, "NATIVE_PROTOCOL_ERROR");
            }
            if (providers.size > 1) {
              throw new RuntimeSessionError(`Scheduled ZCode model "${modelId}" matches multiple providers`, "NATIVE_PROTOCOL_ERROR");
            }
            options.model.providerID = providerID;
          }
        }
      }
      const historyThreadKey = this.state.engineSwitch.records.threadOfSession(run.sessionId);
      if (!todoContext?.executionId && historyThreadKey
        && this.state.engineSwitch.threads.get(historyThreadKey)?.currentSessionId === run.sessionId) {
        const record = this.state.engineSwitch.records.list(historyThreadKey, false).find(item => item.toSessionId === run.sessionId);
        if (record && run.agentType !== "customer-agent") {
          options.todoMcp = withSessionHistoryMcp(options.todoMcp, historyThreadKey, record.id, this.runtimeDirectory);
        } else if (record) {
          options.historyRecall = { socketPath: resolveNativeRuntimeSocketPath(this.runtimeDirectory), threadKey: historyThreadKey, recordId: record.id };
        }
      }
      const observeFileChanges = this.fileChanges.startRun(run.sessionId, workspace);
      const botTools = runOverrides?.allowBotTools;
      const isNativeConversation = run.agentType !== "customer-agent" && botTools !== "self" && botTools !== "delegate";
      let runtimeInput = delivery.input;
      const dataDir = process.env.AGENT_DATA_DIR;
      const memoryEnv = dataDir ? memoryRuntimeEnvironment(dataDir) : undefined;
      const botMemoryId = runOverrides?.botMemoryId;
      if ((isNativeConversation || botMemoryId) && dataDir && workspace && memoryEnv?.AGENTROAM_MEMORY_ENGINE && !runtimeInput.startsWith("/")) {
        try {
          const memory = configuredMemoryService(new SQLiteMemoryStore(dataDir), memoryEnv);
          const context = await memory.generateContext(run.input, 800, { scopes: [
            { scope: "project", scopeId: resolve(workspace) },
            ...(botMemoryId ? [botMemoryId] : runOverrides?.roleIds ?? agentIds ?? []).map(scopeId => ({ scope: "agent" as const, scopeId })),
            { scope: "global", scopeId: "" },
          ] });
          if (context) runtimeInput = `[AgentRoam historical reference]
${context}
[/AgentRoam historical reference]

${runtimeInput}`;
        } catch { logGlobal("warn", "native-broker", "Memory recall skipped for this turn"); }
      }
      for await (const event of this.runtime.run(run.sessionId, runtimeInput, delivery.images, agentIds, agentName, options)) {
        try { delivery.confirm(event); }
        catch (error) { logGlobal("warn", "native-broker", "Failed to persist context delivery; retained for retry", error, { runId: run.runId }); }
        if (event.type === "error" && event.code === "CANCEL_CONFIRMATION_TIMEOUT") {
          this.cancellationConfirmationTimeouts.add(run.sessionId);
        }
        const recorded = this.state.appendEvent(run.runId, event);
        if (recorded) {
          observeFileChanges(event);
          this.broadcast(recorded);
        }
        // Adapters surface many startup failures as terminal AgentEvents rather
        // than throwing. Preserve a confirmed external owner after the local
        // run is finalized, otherwise discovery can incorrectly show this
        // session as available until its next debounced scan.
        if (event.type === "error" && event.code === "SESSION_OCCUPIED") {
          this.state.recordExplicitExternalOwnership(run.sessionId);
        }
        if (recorded && isTerminalEvent(recorded.event)) {
          terminalSeen = true;
          completed = recorded.event.type === "done";
          if (completed && recorded.event.result?.status === "completed" && isNativeConversation && workspace) {
            await this.refreshMemoryExtraction()?.enqueue({ sessionId: run.sessionId, runId: run.runId }, {
              scope: "project", scopeId: resolve(workspace),
            }).catch(() => logGlobal("warn", "native-broker", "Could not queue OpenViking extraction"));
          }
        }
      }
      if (!terminalSeen) {
        logGlobal("error", "native-broker", "native run ended without a terminal event", undefined, {
          sessionId: run.sessionId,
          runId: run.runId,
        });
        const recorded = this.state.appendTerminal(run.runId, {
          type: "error",
          code: "NATIVE_PROTOCOL_ERROR",
          message: "Native runtime stopped without a terminal event.",
        });
        if (recorded) this.broadcast(recorded);
      } else if (completed) {
        this.pendingCreations.delete(run.sessionId);
        this.state.deletePendingSession(run.sessionId);
      }
    } catch (error) {
      const externallyOwned = error instanceof RuntimeSessionError && error.code === "SESSION_OCCUPIED";
      logGlobal("error", "native-broker", "native run failed", error, {
        sessionId: run.sessionId,
        runId: run.runId,
        externallyOwned,
      });
      const recorded = this.state.appendTerminal(run.runId, {
        type: "error",
        code: error instanceof RuntimeSessionError ? error.code : "NATIVE_PROTOCOL_ERROR",
        message: error instanceof Error ? error.message : "Native runtime failed",
      });
      if (recorded) this.broadcast(recorded);
      // appendTerminal releases this broker-owned run first. Only then can an
      // app-server writer-lock failure become an authoritative external lock.
      if (externallyOwned) this.state.recordExplicitExternalOwnership(run.sessionId);
    } finally {
      if (this.stopped && hostedCaSignal) return;
      // Give acknowledgement a chance to consume the queued goal before the
      // same item could be promoted and started as a separate run.
      const goalSteer = this.goalSteers.get(run.sessionId);
      if (goalSteer) await goalSteer.promise.catch(() => undefined);
      if (this.cancellationConfirmationTimeouts.has(run.sessionId)) {
        if (run.goalId) {
          this.state.finishGoal(
            run.sessionId,
            run.goalId,
            "failed",
            "Codex cancellation confirmation timed out.",
          );
        }
        return;
      }
      if (run.goalId) {
        const snapshot = this.state.getSnapshot(run.sessionId);
        const terminal = [...snapshot.events].reverse().find(({ event }) => isTerminalEvent(event))?.event;
        const outcome = terminal?.type === "done" ? "completed" : "failed";
        const reason = terminal?.type === "error" ? terminal.message : undefined;
        // An edit to the active goal takes effect after the admitted run settles.
        const executedObjective = snapshot.manuallyStopped || terminal?.type === "turn_aborted" ? undefined : run.input;
        const next = this.state.finishGoal(run.sessionId, run.goalId, outcome, reason, executedObjective).active;
        if (next && !this.state.activeRun(run.sessionId)) void this.startQueueItem(next, run.controller);
      } else {
        let pendingItem = this.state.getGoalState(run.sessionId).active;
        if (!pendingItem && !this.state.activeRun(run.sessionId)) {
          pendingItem = this.state.promoteNextItem(run.sessionId).active;
        }
        if (pendingItem && !this.state.activeRun(run.sessionId)) void this.startQueueItem(pendingItem, run.controller);
      }
    }
  }

  private async startQueueItemAfterSettling(
    item: SessionGoal,
    controller: NativeRuntimeController,
  ): Promise<BrokerRunStart | undefined> {
    const settlingExecution = this.activeExecutions.get(item.sessionId);
    if (settlingExecution && !this.state.activeRun(item.sessionId)) {
      // executeRun owns queue admission while its adapter is still cleaning
      // up. Waiting here lets its finally block start the item exactly once.
      await settlingExecution;
      return undefined;
    }
    return this.startQueueItem(item, controller);
  }

  private async canResumeTimedOutQueue(sessionId: string): Promise<boolean> {
    if (!this.cancellationConfirmationTimeouts.has(sessionId)) return true;
    try {
      const detail = await this.runtime.get(sessionId);
      if (detail.status === "running") return false;
      this.cancellationConfirmationTimeouts.delete(sessionId);
      return true;
    } catch {
      // A failed status read cannot prove that Codex released the old turn.
      return false;
    }
  }

  private async startQueueItem(
    item: SessionGoal,
    controller: NativeRuntimeController,
  ): Promise<BrokerRunStart | undefined> {
    if (this.stopped || this.state.activeRun(item.sessionId) || this.goalSteers.has(item.sessionId)) return undefined;
    if (!await this.canResumeTimedOutQueue(item.sessionId)) {
      this.state.deferMessageAdmission(item.sessionId, item.id);
      return undefined;
    }
    const existing = this.queueAdmissions.get(item.sessionId);
    if (existing) {
      if (existing.itemId === item.id) return existing.promise;
      await existing.promise;
      if (this.state.activeRun(item.sessionId)) return undefined;
      return this.startQueueItem(item, controller);
    }

    const admission = (async () => {
      try {
        return await this.startRun(
          item.sessionId,
          item.objective,
          item.messagePayload?.images,
          controller,
          item.id,
          item.messagePayload?.agentIds,
          item.messagePayload?.agentName,
          item.messagePayload?.runOptions,
          { deferIfNativeBusy: true },
        );
      } catch (error) {
        if (error instanceof RuntimeSessionError && error.code === "SESSION_ALREADY_RUNNING") {
          // A shared Codex app-server can keep the native turn alive across a
          // broker restart. Retain this durable queue item until the next
          // reconciliation observes the native turn as idle.
          this.state.deferMessageAdmission(item.sessionId, item.id);
          return undefined;
        }
        if (hostedCaScope(item.sessionId) && error instanceof RuntimeSessionError && error.code === "RUNTIME_UNAVAILABLE") {
          // The gateway can reconnect while the Broker stays online. Keep
          // unadmitted work durable until that session host is registered.
          this.state.deferMessageAdmission(item.sessionId, item.id);
          return undefined;
        }
        logGlobal("error", "native-broker", "goal queue run failed", error, {
          sessionId: item.sessionId,
          goalId: item.id,
        });
        const state = this.state.finishGoal(
          item.sessionId,
          item.id,
          "failed",
          error instanceof Error ? error.message : String(error),
        );
        if (state.active) void this.startQueueItem(state.active, controller);
        return undefined;
      }
    })();
    this.queueAdmissions.set(item.sessionId, { itemId: item.id, promise: admission });
    const clearAdmission = () => {
      if (this.queueAdmissions.get(item.sessionId)?.promise === admission) {
        this.queueAdmissions.delete(item.sessionId);
      }
    };
    void admission.then(clearAdmission, clearAdmission);
    return admission;
  }

  private handleApprovalResolved(questionId: string): void {
    const event = this.state.resolveApproval(questionId);
    if (event) this.broadcast(event);
  }

  private mergePending(
    discovered: UnifiedSessionSummary[],
    projectId?: string,
    pendingFilter: (session: UnifiedSessionSummary) => boolean = () => true,
  ): UnifiedSessionSummary[] {
    const seen = new Set(discovered.map((session) => session.id));
    const reconciled = discovered.map((session) => {
      const pending = this.pendingCreations.get(session.id);
      const materialized = pending && isMaterializedPendingSession(session);
      // ZCode discovery includes empty residents whose first input is not persisted yet.
      if (materialized && session.agentType !== "zcode") {
        this.pendingCreations.delete(session.id);
        this.state.deletePendingSession(session.id);
      }
      if (!pending) return session;
      return materialized
        ? mergePendingSessionContext(session, pending)
        : mergePendingSessionContext(pending, session);
    });
    const pending = [...this.pendingCreations.values()].filter((session) => (
        !seen.has(session.id) && pendingFilter(session)
      )).sort((left, right) => right.updated.localeCompare(left.updated));
    const merged = [...pending, ...reconciled];
    return projectId === undefined
      ? merged
      : merged.filter((session) => session.projectId === projectId);
  }

  private broadcast(event: BrokerRunEvent): void {
    const sessionId = this.state.sessionIdForRun(event.runId);
    if (!sessionId) return;
    if (["done", "error", "turn_aborted"].includes(event.event.type)) {
      const remembered = this.recentRunSessions.get(sessionId);
      const activity = this.state.sessionRunActivity(sessionId);
      if (remembered && activity?.runId === event.runId && !activity.active) {
        const terminal = event.event;
        this.recentRunSessions.set(sessionId, { ...remembered, updated: activity.updated,
          status: terminal.type === "error" ? "failed"
            : terminal.type === "done" && (!terminal.result || terminal.result.status === "completed") ? "completed" : "idle" });
      }
    }
    this.publishSocketEvent(sessionId, event);
    for (const subscription of this.localSubscribers) {
      if (subscription.sessionId !== sessionId) continue;
      if (subscription.runId !== event.runId) {
        subscription.runId = event.runId;
        subscription.afterSequence = 0;
      }
      if (event.sequence <= subscription.afterSequence) continue;
      subscription.afterSequence = event.sequence;
      subscription.listener(event);
    }
  }
}

function hostedCaScope(id: string): string | undefined {
  if (!id.startsWith("runtime:customer-agent:")) return undefined;
  return parseHostedCaId(decodeNativeSessionId(id).nativeSessionId)?.scope;
}

function decodeNativeSessionId(id: string): { agentType: AgentType; nativeSessionId: string } {
  let decoded: { agentType: AgentType; nativeSessionId: string };
  try {
    decoded = decodeUnifiedSessionId(id);
  } catch (error) {
    if (error instanceof RuntimeSessionError) throw error;
    throw new RuntimeSessionError(`Invalid native session id: ${id}`, "INVALID_SESSION_ID");
  }
  if (!id.startsWith("runtime:")) throw new RuntimeSessionError("A runtime session ID is required", "INVALID_SESSION_ID");
  return decoded;
}
