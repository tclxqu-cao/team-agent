import type { SessionForkPoint } from "@agent/core";
import type { RuntimeBackgroundJob, RuntimeBackgroundJobOutput, RuntimeBackgroundJobStopResult } from "@agent/native-runtime";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve, sep, win32 } from "node:path";
import { resolveExternalCli } from "./external-cli-probe";
import { serverLogger } from "../host/global-logger";
import { WorkspaceSessionCache } from "../sessions/workspace-session-cache";
import {
  CODEX_MINIMUM_VERSION,
  type ExternalCliResolution,
  SQLiteProjectStore,
  type AgentEvent,
  type SessionHistoryQuery,
  type SessionQueryIndex,
  type SessionMessagePayload,
  type SessionToolResultBody,
  type SessionToolResultRef,
  type ToolPermissionMode,
} from "@agent/core";
import {
  RuntimeSessionError,
  createNativeRuntimeBrokerClient,
  parseHostedCaId,
  type HostedCaHandler,
  startDetachedNativeRuntimeHost,
  decodeUnifiedSessionId,
  type AgentType,
  type AgentWorkspace,
  type BrokerRunEvent,
  type BrokerRunStart,
  type CreateRuntimeSessionOptions,
  type EngineThreadSessionSummary,
  type ImportAgentWorkspaceResult,
  type NativeComposerCatalog,
  type NativeRunOverrides,
  type NativeGoalMutation,
  type NativeSessionGoal,
  type NativeRuntimeBrokerSnapshot,
  type NativeRuntimeController,
  type NativeRuntimeAbortOptions,
  type RuntimeHealth,
  type RuntimeModelInfo,
  type RuntimeQuestionAnswer,
  type RuntimeTodoContext,
  type UnifiedSessionDetail,
  type UnifiedSessionSummary,
  type WorkspacePage,
  type WorkspaceQuery,
  type WorkspaceSessionQuery,
} from "@agent/native-runtime";
import type { SessionGoalState } from "@agent/core";
import { getServerBaseDir } from "../host/server-data-dir";

const globalWithService = globalThis as typeof globalThis & {
  __nativeRuntimeService?: NativeRuntimeService;
};

interface ProjectLike {
  id: string;
  description: string;
}

// The agentroam launchd job starts this server with PATH=/usr/bin:/bin:/usr/sbin:/sbin,
// which lacks the directories where codex/claude CLIs are installed — spawning them
// fails with ENOENT. Append the usual install locations (existing PATH wins).
function ensureNativeCliPath(): void {
  const candidates = [
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const current = (process.env.PATH ?? "").split(delimiter);
  const missing = candidates.filter((dir) => existsSync(dir) && !current.includes(dir));
  if (missing.length > 0) {
    process.env.PATH = [...current, ...missing].join(delimiter);
  }
}

export type { NativeRunOverrides } from "@agent/native-runtime";

/** Operations the web application needs from a native runtime host. */
export interface NativeRuntimePort {
  connectHostedCa?(scope: string, handler: HostedCaHandler): Promise<{ closed: Promise<void>; close(): void }>;
  bindTodoContext?(id: string, context: import("@agent/native-runtime").RuntimeTodoContext): Promise<void>;
  health(): Promise<RuntimeHealth[]>;
  listModels(agentType: Exclude<AgentType, "customer-agent">): Promise<RuntimeModelInfo[]>;
  getCodexComposerCatalog?(cwd: string, fileQuery?: string): Promise<NativeComposerCatalog>;
  requestComposerPrediction?(id: string, turnId: string): Promise<string | null>;
  listWorkspaces(agentType: Exclude<AgentType, "customer-agent">, query?: WorkspaceQuery): Promise<WorkspacePage<AgentWorkspace>>;
  listWorkspaceSessions(
    agentType: Exclude<AgentType, "customer-agent">,
    workspaceId: string,
    query?: WorkspaceSessionQuery,
  ): Promise<WorkspacePage<UnifiedSessionSummary>>;
  importWorkspace?(
    agentType: Exclude<AgentType, "customer-agent">,
    path: string,
    name?: string,
  ): Promise<ImportAgentWorkspaceResult>;
  list(projectId?: string): Promise<UnifiedSessionSummary[]>;
  liveSessions?(): Promise<{ sessions: UnifiedSessionSummary[]; agentTypes: AgentType[] }>;
  refresh(projectId?: string): Promise<UnifiedSessionSummary[]>;
  create(options: CreateRuntimeSessionOptions & { agentType: AgentType }): Promise<UnifiedSessionSummary>;
  fork(id: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary>;
  delete(id: string): Promise<void>;
  get(id: string, query?: SessionHistoryQuery): Promise<UnifiedSessionDetail>;
  getSummary?(id: string): Promise<EngineThreadSessionSummary>;
  getSessionToolResult(
    id: string,
    ref: Pick<SessionToolResultRef, "turnId" | "itemId" | "revision">,
  ): Promise<SessionToolResultBody>;
  getQueryIndex?(id: string): Promise<SessionQueryIndex>;
  getSessionWatchPath(id: string): Promise<string | null>;
  run(id: string, input: string, images?: string[], agentIds?: string[], agentName?: string, controller?: NativeRuntimeController, overrides?: NativeRunOverrides): AsyncIterable<AgentEvent>;
  steer(id: string, input: string): Promise<boolean>;
  abort(id?: string, options?: NativeRuntimeAbortOptions): Promise<void>;
  release?(id: string): Promise<void>;
  answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean>;
  startRun?(
    id: string,
    input: string,
    images?: string[],
    controller?: NativeRuntimeController,
    runOverrides?: NativeRunOverrides,
  ): Promise<BrokerRunStart>;
  subscribe?(
    id: string,
    afterSequence: number,
    listener: (event: BrokerRunEvent) => void,
    options?: { afterRunId?: string | null; onDisconnect?: () => void; pinned?: boolean },
  ): Promise<() => void>;
  snapshot?(id: string, afterSequence?: number): Promise<NativeRuntimeBrokerSnapshot>;
  messageSnapshot?(id: string, sourceMessageId: string, afterSequence?: number, queueItemId?: string): Promise<{
    item: import("@agent/core").SessionGoal | null; runId: string | null; runStatus: string | null; events: BrokerRunEvent[];
  }>;
  setPermissionMode?(id: string, mode: ToolPermissionMode): Promise<UnifiedSessionSummary>;
  setNativeMode?(id: string, preset: string): Promise<UnifiedSessionSummary>;
  setNativePermissionPreset?(id: string, preset: string): Promise<UnifiedSessionSummary>;
  getNativeGoal?(id: string): Promise<NativeSessionGoal | null>;
  listBackgroundJobs?(id: string): Promise<RuntimeBackgroundJob[]>;
  getBackgroundJobOutput?(id: string, jobId: string): Promise<RuntimeBackgroundJobOutput>;
  stopBackgroundJob?(id: string, jobId: string): Promise<RuntimeBackgroundJobStopResult>;
  mutateNativeGoal?(id: string, mutation: NativeGoalMutation): Promise<NativeSessionGoal | null>;
  handoff?(id: string, controller: NativeRuntimeController): Promise<NativeRuntimeBrokerSnapshot>;
  getGoals?(id: string, controller?: NativeRuntimeController, resume?: boolean): Promise<SessionGoalState>;
  enqueueGoal?(
    id: string,
    objective: string,
    sourceMessageId?: string,
    controller?: NativeRuntimeController,
  ): Promise<{ state: SessionGoalState; started?: BrokerRunStart }>;
  updateGoal?(id: string, goalId: string, objective: string): Promise<SessionGoalState>;
  reorderGoals?(id: string, orderedIds: readonly string[]): Promise<SessionGoalState>;
  cancelGoal?(id: string, goalId: string, controller?: NativeRuntimeController): Promise<SessionGoalState>;
  enqueueMessage?(
    id: string,
    input: { sourceMessageId: string; content: string; messagePayload?: SessionMessagePayload },
    controller?: NativeRuntimeController,
  ): Promise<{ state: SessionGoalState; started?: BrokerRunStart }>;
  reorderMessages?(id: string, orderedIds: readonly string[]): Promise<SessionGoalState>;
  updateMessage?(
    id: string,
    messageId: string,
    content: string,
    messagePayload?: SessionMessagePayload,
  ): Promise<SessionGoalState>;
  cancelMessage?(id: string, messageId: string): Promise<SessionGoalState>;
  steerMessage?(
    id: string,
    messageId: string,
    kind?: "goal",
  ): Promise<{ steered: boolean; state: SessionGoalState }>;
}

/**
 * Application service over the domain's UnifiedSessionService.
 *
 * Owns one piece of web-specific domain state: sessions this server created
 * that the native runtime cannot discover yet. Codex `thread/list` hides
 * threads until their first turn runs, so a freshly created session would
 * vanish from listings (and from the client's selection) until then. Pending
 * creations are projected into this client's project catalog, merged into
 * listings, and promoted out of the registry once real discovery returns them.
 */
export class NativeRuntimeService implements NativeRuntimePort {
  private readonly pendingCreations = new Map<string, UnifiedSessionSummary>();
  private readonly workspaceSessions = new WorkspaceSessionCache();

  constructor(
    private readonly runtime: Pick<NativeRuntimePort, keyof NativeRuntimePort>,
    private readonly listProjects: () => Promise<ProjectLike[]> = async () => [],
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  connectHostedCa(scope: string, handler: HostedCaHandler) {
    if (!this.runtime.connectHostedCa) throw new RuntimeSessionError("CA 宿主接入不可用", "RUNTIME_UNAVAILABLE");
    return this.runtime.connectHostedCa(scope, handler);
  }

  health(): Promise<RuntimeHealth[]> {
    return this.runtime.health();
  }

  listModels(agentType: Exclude<AgentType, "customer-agent">): Promise<RuntimeModelInfo[]> {
    return this.runtime.listModels(agentType);
  }

  async getCodexComposerCatalog(cwd: string, fileQuery?: string): Promise<NativeComposerCatalog> {
    return await this.runtime.getCodexComposerCatalog?.(cwd, fileQuery) ?? { skills: [], files: [] };
  }

  async requestComposerPrediction(id: string, turnId: string): Promise<string | null> {
    return await this.runtime.requestComposerPrediction?.(id, turnId) ?? null;
  }

  listWorkspaces(
    agentType: Exclude<AgentType, "customer-agent">,
    query?: WorkspaceQuery,
  ): Promise<WorkspacePage<AgentWorkspace>> {
    return this.runtime.listWorkspaces(agentType, query);
  }

  async importWorkspace(
    agentType: Exclude<AgentType, "customer-agent">,
    path: string,
    name?: string,
  ): Promise<ImportAgentWorkspaceResult> {
    if (!this.runtime.importWorkspace) {
      throw new RuntimeSessionError("Native workspace import is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    const imported = await this.runtime.importWorkspace(agentType, path, name);
    this.workspaceSessions.clear();
    return imported;
  }

  async listWorkspaceSessions(
    agentType: Exclude<AgentType, "customer-agent">,
    workspaceId: string,
    query?: WorkspaceSessionQuery,
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    const key = JSON.stringify([agentType, workspaceId, query?.limit ?? 50]);
    const page = await this.workspaceSessions.read(key, query ?? {},
      options => this.runtime.listWorkspaceSessions(agentType, workspaceId, options));
    if (query?.cursor) return page;
    const discoveredIds = new Set(page.data.map((session) => session.id));
    const data = page.data.map((session) => {
      const pending = this.pendingCreations.get(session.id);
      if (!pending) return session;
      this.pendingCreations.delete(session.id);
      return mergePendingSessionContext(session, pending);
    });
    for (const pending of this.pendingCreations.values()) {
      if (
        pending.agentType === agentType
        && pending.projectId === workspaceId
        && !discoveredIds.has(pending.id)
      ) data.unshift(pending);
    }
    return { ...page, data };
  }

  async list(projectId?: string): Promise<UnifiedSessionSummary[]> {
    const [discovered, projects] = await Promise.all([
      this.runtime.list(),
      this.listProjects(),
    ]);
    return filterByProject(
      this.withPendingCreations(discovered).map((session) => associateLocalProject(session, projects, this.platform)),
      projectId,
    );
  }

  async refresh(projectId?: string): Promise<UnifiedSessionSummary[]> {
    const [discovered, projects] = await Promise.all([
      this.runtime.refresh(),
      this.listProjects(),
    ]);
    return filterByProject(
      this.withPendingCreations(discovered).map((session) => associateLocalProject(session, projects, this.platform)),
      projectId,
    );
  }

  async liveSessions(): Promise<{ sessions: UnifiedSessionSummary[]; agentTypes: AgentType[] }> {
    const [live, projects] = await Promise.all([
      this.runtime.liveSessions?.() ?? Promise.resolve({ sessions: [], agentTypes: [] }),
      this.listProjects(),
    ]);
    return { ...live, sessions: this.withPendingCreations(live.sessions)
      .map(session => associateLocalProject(session, projects, this.platform)) };
  }

  async create({ botTools, ...options }: CreateRuntimeSessionOptions & { agentType: AgentType; botTools?: "self" | "delegate" }): Promise<UnifiedSessionSummary> {
    if (this.runtime.bindTodoContext && !options.todoContext) {
      const { createRuntimeTodoContext } = await import("../todo/runtime-todo-context");
      const context = createRuntimeTodoContext();
      options = { ...options, todoContext: botTools ? { ...context, botTools } : context };
    }
    const projects = await this.listProjects();
    const localProject = projects.find(project => project.id === options.projectId);
    // Local project IDs are UI associations, not Codex project registry IDs.
    // Native workspace IDs still pass through when no local project owns them.
    const { projectId: _localProjectId, ...withoutProjectId } = options;
    const nativeOptions = options.agentType === "codex" && localProject ? withoutProjectId : options;
    const associated = associateLocalProject(
      await this.runtime.create(nativeOptions),
      projects,
      this.platform,
    );
    const created = options.projectId ? { ...associated, projectId: options.projectId } : associated;
    this.pendingCreations.set(created.id, created);
    this.workspaceSessions.clear();
    if (this.runtime.bindTodoContext && options.todoContext) {
      await this.prepareTodoContext(created.id, options.todoContext);
    }
    return created;
  }

  async fork(id: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    if (!isNativeSessionId(id)) {
      throw new RuntimeSessionError(
        "Customer Agent sessions do not support native forks",
        "OPERATION_NOT_SUPPORTED",
      );
    }
    const forked = associateLocalProject(
      point ? await this.runtime.fork(id, point) : await this.runtime.fork(id),
      await this.listProjects(),
      this.platform,
    );
    this.pendingCreations.set(forked.id, forked);
    this.workspaceSessions.clear();
    return forked;
  }

  async delete(id: string): Promise<void> {
    await this.runtime.delete(id);
    this.pendingCreations.delete(id);
    this.workspaceSessions.clear();
  }

  async get(id: string, query?: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
    let detail: UnifiedSessionDetail;
    try {
      detail = await this.runtime.get(id, query);
    } catch (error) {
      const pending = this.pendingCreations.get(id);
      if (!pending) throw error;
      return query ? {
        ...pending,
        messages: [],
        events: [],
        history: { nextCursor: null, hasMore: false, pageSize: 0, totalItems: 0 },
      } : { ...pending, messages: [], events: [] };
    }
    return associateLocalProject(detail, await this.listProjects(), this.platform);
  }

  async getSummary(id: string): Promise<EngineThreadSessionSummary> {
    if (this.runtime.getSummary) return this.runtime.getSummary(id);
    const { messages: _messages, events: _events, ...metadata } = await this.get(id, { limit: 1 });
    return metadata;
  }

  async getQueryIndex(id: string): Promise<SessionQueryIndex> {
    if (this.runtime.getQueryIndex) return this.runtime.getQueryIndex(id);
    const detail = await this.runtime.get(id);
    const { buildSessionQueryIndex } = await import("@agent/core");
    return buildSessionQueryIndex(id, detail.messages);
  }

  getSessionToolResult(
    id: string,
    ref: Pick<SessionToolResultRef, "turnId" | "itemId" | "revision">,
  ): Promise<SessionToolResultBody> {
    return this.runtime.getSessionToolResult(id, ref);
  }

  getSessionWatchPath(id: string): Promise<string | null> {
    return this.runtime.getSessionWatchPath(id);
  }

  async *run(id: string, input: string, images?: string[], agentIds?: string[], agentName?: string, controller?: NativeRuntimeController, overrides?: NativeRunOverrides): AsyncIterable<AgentEvent> {
    if (overrides) {
      await this.prepareTodoContext(id);
      yield* this.runtime.run(id, input, images, agentIds, agentName, controller, overrides);
    } else if (controller) {
      yield* this.runtime.run(id, input, images, agentIds, agentName, controller);
    } else {
      yield* this.runtime.run(id, input, images, agentIds, agentName);
    }
  }

  steer(id: string, input: string): Promise<boolean> {
    return this.runtime.steer(id, input);
  }

  abort(id?: string, options?: NativeRuntimeAbortOptions): Promise<void> {
    return options ? this.runtime.abort(id, options) : this.runtime.abort(id);
  }

  async release(id: string): Promise<void> {
    if (!this.runtime.release) {
      throw new RuntimeSessionError("Native runtime release is unavailable", "RUNTIME_UNAVAILABLE");
    }
    await this.runtime.release(id);
  }

  answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    return this.runtime.answerQuestion(questionId, answer);
  }

  async startRun(
    id: string,
    input: string,
    images?: string[],
    controller: NativeRuntimeController = "web",
    runOverrides?: NativeRunOverrides,
  ): Promise<BrokerRunStart> {
    if (!this.runtime.startRun) {
      throw new RuntimeSessionError("Native runtime broker is unavailable", "RUNTIME_UNAVAILABLE");
    }
    await this.prepareTodoContext(id);
    return this.runtime.startRun(id, input, images, controller, runOverrides);
  }

  async subscribe(
    id: string,
    afterSequence: number,
    listener: (event: BrokerRunEvent) => void,
    options?: { afterRunId?: string | null; onDisconnect?: () => void; pinned?: boolean },
  ): Promise<() => void> {
    if (!this.runtime.subscribe) {
      throw new RuntimeSessionError("Native runtime broker is unavailable", "RUNTIME_UNAVAILABLE");
    }
    return options ? this.runtime.subscribe(id, afterSequence, listener, options) : this.runtime.subscribe(id, afterSequence, listener);
  }

  async snapshot(id: string, afterSequence = 0): Promise<NativeRuntimeBrokerSnapshot> {
    if (!this.runtime.snapshot) {
      throw new RuntimeSessionError("Native runtime broker is unavailable", "RUNTIME_UNAVAILABLE");
    }
    return this.runtime.snapshot(id, afterSequence);
  }

  async messageSnapshot(id: string, sourceMessageId: string, afterSequence = 0, queueItemId?: string) {
    if (!this.runtime.messageSnapshot) throw new RuntimeSessionError("运行服务不支持消息结果对账，请更新服务", "OPERATION_NOT_SUPPORTED");
    return this.runtime.messageSnapshot(id, sourceMessageId, afterSequence, queueItemId);
  }

  async setPermissionMode(id: string, mode: ToolPermissionMode): Promise<UnifiedSessionSummary> {
    if (!this.runtime.setPermissionMode) {
      throw new RuntimeSessionError("Native runtime broker is unavailable", "RUNTIME_UNAVAILABLE");
    }
    return this.runtime.setPermissionMode(id, mode);
  }

  async setNativeMode(id: string, preset: string): Promise<UnifiedSessionSummary> {
    if (!this.runtime.setNativeMode) {
      throw new RuntimeSessionError("Native permission presets are unavailable", "OPERATION_NOT_SUPPORTED");
    }
    return this.runtime.setNativeMode(id, preset);
  }

  async setNativePermissionPreset(id: string, preset: string): Promise<UnifiedSessionSummary> {
    if (!this.runtime.setNativePermissionPreset) {
      throw new RuntimeSessionError("Native permission presets are unavailable", "OPERATION_NOT_SUPPORTED");
    }
    return this.runtime.setNativePermissionPreset(id, preset);
  }

  async getNativeGoal(id: string): Promise<NativeSessionGoal | null> {
    if (!this.runtime.getNativeGoal) throw new RuntimeSessionError("此运行时未提供原生目标", "OPERATION_NOT_SUPPORTED");
    return this.runtime.getNativeGoal(id);
  }

  async listBackgroundJobs(id: string): Promise<RuntimeBackgroundJob[]> {
    if (!this.runtime.listBackgroundJobs) throw new RuntimeSessionError("此运行时未提供后台任务管理", "OPERATION_NOT_SUPPORTED");
    return this.runtime.listBackgroundJobs(id);
  }

  async getBackgroundJobOutput(id: string, jobId: string): Promise<RuntimeBackgroundJobOutput> {
    if (!this.runtime.getBackgroundJobOutput) throw new RuntimeSessionError("此运行时未提供后台任务输出", "OPERATION_NOT_SUPPORTED");
    return this.runtime.getBackgroundJobOutput(id, jobId);
  }

  async stopBackgroundJob(id: string, jobId: string): Promise<RuntimeBackgroundJobStopResult> {
    if (!this.runtime.stopBackgroundJob) throw new RuntimeSessionError("此运行时未提供后台任务停止接口", "OPERATION_NOT_SUPPORTED");
    return this.runtime.stopBackgroundJob(id, jobId);
  }

  async mutateNativeGoal(id: string, mutation: NativeGoalMutation): Promise<NativeSessionGoal | null> {
    if (!this.runtime.mutateNativeGoal) throw new RuntimeSessionError("此运行时未提供原生目标", "OPERATION_NOT_SUPPORTED");
    return this.runtime.mutateNativeGoal(id, mutation);
  }

  async handoff(id: string, controller: NativeRuntimeController): Promise<NativeRuntimeBrokerSnapshot> {
    if (!this.runtime.handoff) {
      throw new RuntimeSessionError("Native runtime broker is unavailable", "RUNTIME_UNAVAILABLE");
    }
    return this.runtime.handoff(id, controller);
  }

  async getGoals(id: string, controller: NativeRuntimeController = "web", resume = true): Promise<SessionGoalState> {
    if (!this.runtime.getGoals) throw new RuntimeSessionError("Goal mode is unavailable", "OPERATION_NOT_SUPPORTED");
    return resume ? this.runtime.getGoals(id, controller) : this.runtime.getGoals(id, controller, false);
  }

  async enqueueGoal(
    id: string,
    objective: string,
    sourceMessageId?: string,
    controller: NativeRuntimeController = "web",
  ): Promise<{ state: SessionGoalState; started?: BrokerRunStart }> {
    if (!this.runtime.enqueueGoal) throw new RuntimeSessionError("Goal mode is unavailable", "OPERATION_NOT_SUPPORTED");
    return this.runtime.enqueueGoal(id, objective, sourceMessageId, controller);
  }

  async updateGoal(id: string, goalId: string, objective: string): Promise<SessionGoalState> {
    if (!this.runtime.updateGoal) throw new RuntimeSessionError("Goal editing is unavailable", "OPERATION_NOT_SUPPORTED");
    return this.runtime.updateGoal(id, goalId, objective);
  }

  async reorderGoals(id: string, orderedIds: readonly string[]): Promise<SessionGoalState> {
    if (!this.runtime.reorderGoals) throw new RuntimeSessionError("Goal mode is unavailable", "OPERATION_NOT_SUPPORTED");
    return this.runtime.reorderGoals(id, orderedIds);
  }

  async cancelGoal(id: string, goalId: string): Promise<SessionGoalState> {
    if (!this.runtime.cancelGoal) throw new RuntimeSessionError("Goal mode is unavailable", "OPERATION_NOT_SUPPORTED");
    return this.runtime.cancelGoal(id, goalId, "web");
  }

  async enqueueMessage(
    id: string,
    input: { sourceMessageId: string; content: string; messagePayload?: SessionMessagePayload },
    controller: NativeRuntimeController = "web",
  ): Promise<{ state: SessionGoalState; started?: BrokerRunStart }> {
    if (!this.runtime.enqueueMessage) {
      throw new RuntimeSessionError("Message queue is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    await this.prepareTodoContext(id);
    return this.runtime.enqueueMessage(id, input, controller);
  }
  private async prepareTodoContext(id: string, seed?: RuntimeTodoContext): Promise<void> {
    if (!this.runtime.bindTodoContext) return;
    const { storedRuntimeTodoContext } = await import("../todo/runtime-todo-context");
    const context = storedRuntimeTodoContext(id, seed);
    try {
      await this.runtime.bindTodoContext(id, context);
    } catch (error) {
      // Old shared brokers can still serve interactive chat. Execution-scoped
      // credentials require binding for scheduling and result reconciliation.
      if (context.executionId !== undefined || !(error instanceof RuntimeSessionError)
        || error.code !== "OPERATION_NOT_SUPPORTED"
        || error.message !== "Unsupported broker method: bindTodoContext") throw error;
      serverLogger().warn("Legacy native broker lacks Todo context binding; continuing interactive chat without Todo integration", {
        sessionId: id, method: "bindTodoContext", code: error.code,
      });
    }
  }

  async reorderMessages(id: string, orderedIds: readonly string[]): Promise<SessionGoalState> {
    if (!this.runtime.reorderMessages) {
      throw new RuntimeSessionError("Message queue is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    return this.runtime.reorderMessages(id, orderedIds);
  }

  async updateMessage(
    id: string,
    messageId: string,
    content: string,
    messagePayload?: SessionMessagePayload,
  ): Promise<SessionGoalState> {
    if (!this.runtime.updateMessage) {
      throw new RuntimeSessionError("Message queue is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    return this.runtime.updateMessage(id, messageId, content, messagePayload);
  }

  async cancelMessage(id: string, messageId: string): Promise<SessionGoalState> {
    if (!this.runtime.cancelMessage) {
      throw new RuntimeSessionError("Message queue is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    return this.runtime.cancelMessage(id, messageId);
  }

  async steerMessage(
    id: string,
    messageId: string,
    kind?: "goal",
  ): Promise<{ steered: boolean; state: SessionGoalState }> {
    if (!this.runtime.steerMessage) {
      throw new RuntimeSessionError("Message queue is unavailable", "OPERATION_NOT_SUPPORTED");
    }
    return kind ? this.runtime.steerMessage(id, messageId, kind) : this.runtime.steerMessage(id, messageId);
  }

  private withPendingCreations(
    discovered: UnifiedSessionSummary[],
  ): UnifiedSessionSummary[] {
    const discoveredIds = new Set<string>();
    const merged = discovered.map((session) => {
      discoveredIds.add(session.id);
      const pending = this.pendingCreations.get(session.id);
      this.pendingCreations.delete(session.id);
      return pending ? mergePendingSessionContext(session, pending) : session;
    });
    const pending = [...this.pendingCreations.values()]
      .filter((session) => !discoveredIds.has(session.id))
      .sort((left, right) => right.updated.localeCompare(left.updated));
    return [...pending, ...merged];
  }
}

function mergePendingSessionContext(
  discovered: UnifiedSessionSummary,
  pending: UnifiedSessionSummary,
): UnifiedSessionSummary {
  return {
    ...discovered,
    cwd: discovered.cwd || pending.cwd,
    projectId: discovered.projectId ?? pending.projectId,
  };
}

/**
 * Server-side native runtime service hosting only the external native
 * runtimes (Codex / Claude Code). The customer-agent runtime is owned by
 * agent-host + SQLite and is never registered here, so native session IDs
 * are the only ones this service ever sees.
 *
 * The globalThis guard keeps dev HMR from spawning duplicate codex
 * app-server processes across module reloads.
 */
export interface NativeRuntimeHostDiagnostics {
  pid: number;
  codex: ExternalCliResolution;
  opencode: ExternalCliResolution;
}

let hostDiagnostics: NativeRuntimeHostDiagnostics | null = null;

/**
 * How the last runtime this process built resolved its CLIs, or `null` while it
 * is only a broker client. Lets the UI say *which* process serves native agents
 * and with which binary, instead of an unexplained `spawn … ENOENT`.
 */
export function getNativeRuntimeHostDiagnostics(): NativeRuntimeHostDiagnostics | null {
  return hostDiagnostics;
}

/** Surface "unavailable" with the real reason instead of spawning a missing path. */
function applyRuntimeError(variable: string, resolution: ExternalCliResolution): void {
  if (resolution.executable) delete process.env[variable];
  else process.env[variable] = resolution.detail;
}

export function getNativeRuntimeService(): NativeRuntimeService {
  if (!globalWithService.__nativeRuntimeService) {
    ensureNativeCliPath();
    const projectStore = new SQLiteProjectStore(getServerBaseDir());
    globalWithService.__nativeRuntimeService = new NativeRuntimeService(
      createNativeRuntimeBrokerClient({
        // Resolve binaries against this gateway's effective environment, then
        // let an independent process own the broker and native connections.
        startHost: async (directory) => {
          const codex = resolveExternalCli({
            name: "codex",
            environmentVariable: "AGENT_CODEX_BIN",
            minimumVersion: CODEX_MINIMUM_VERSION,
          });
          const opencode = resolveExternalCli({
            name: "opencode",
            environmentVariable: "AGENT_OPENCODE_BIN",
          });
          applyRuntimeError("AGENT_CODEX_RUNTIME_ERROR", codex);
          applyRuntimeError("AGENT_OPENCODE_RUNTIME_ERROR", opencode);
          const pid = await startDetachedNativeRuntimeHost({
            directory,
            codexExecutable: codex.executable ?? "codex",
            opencodeExecutable: opencode.executable ?? "opencode",
            packageVersion: process.env.AGENTROAM_CLI_PATH ? process.env.AGENTROAM_VERSION?.trim() : undefined,
          });
          hostDiagnostics = { pid, codex, opencode };
          serverLogger().info("native runtime host elected", {
            pid,
            codex: codex.executable ?? null,
            codexSource: codex.source ?? null,
            codexDetail: codex.detail,
            opencode: opencode.executable ?? null,
            opencodeDetail: opencode.detail,
          });
        },
      }),
      () => projectStore.list(),
    );
  }
  return globalWithService.__nativeRuntimeService;
}

export function associateLocalProject<T extends UnifiedSessionSummary>(
  session: T,
  projects: ProjectLike[],
  platform: NodeJS.Platform = process.platform,
): T {
  const { projectId: _foreignProjectId, ...unassociated } = session;
  if (!session.cwd) return unassociated as T;
  const cwd = normalizeProjectPath(session.cwd, platform);
  const separator = platform === "win32" ? win32.sep : sep;
  const match = projects
    .filter((project) => project.description)
    .map((project) => ({ project, path: normalizeProjectPath(project.description, platform) }))
    .filter(({ path }) => cwd === path || cwd.startsWith(`${path}${separator}`))
    // Supervision workspaces can share the exact root of the visible project.
    .sort((left, right) => right.path.length - left.path.length
      || Number(left.project.id.startsWith("collaboration-")) - Number(right.project.id.startsWith("collaboration-")))[0];
  return (match ? { ...unassociated, projectId: match.project.id } : unassociated) as T;
}

export function normalizeProjectPath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return resolve(value);
  const normalized = win32.resolve(value);
  const root = win32.parse(normalized).root;
  const withoutTrailingSeparators = normalized.length > root.length
    ? normalized.replace(/[\\/]+$/, "")
    : normalized;
  return withoutTrailingSeparators.toLowerCase();
}

function filterByProject<T extends UnifiedSessionSummary>(sessions: T[], projectId?: string): T[] {
  return projectId === undefined
    ? sessions
    : sessions.filter((session) => session.projectId === projectId);
}

/** True for unified IDs that belong to an external native runtime. */
export function isNativeSessionId(id: string): boolean {
  try {
    if (!id.startsWith("runtime:")) return false;
    const decoded = decodeUnifiedSessionId(id);
    return decoded.agentType !== "customer-agent" || !parseHostedCaId(decoded.nativeSessionId);
  } catch {
    return false;
  }
}

export function runtimeErrorStatus(err: unknown): number {
  if (err instanceof RuntimeSessionError) {
    switch (err.code) {
      case "SESSION_NOT_FOUND":
      case "BACKGROUND_JOB_NOT_FOUND":
        return 404;
      case "SESSION_OCCUPIED":
      case "SESSION_ALREADY_RUNNING":
        return 409;
      case "RUNTIME_UNAVAILABLE":
        return 503;
      case "OPERATION_NOT_SUPPORTED":
        return 405;
      case "APPROVAL_EXPIRED":
      case "CODEX_SESSION_VERSION_INCOMPATIBLE":
      case "STALE_SESSION_ANCHOR":
      case "STALE_THREAD":
      case "NATIVE_GOAL_CONFLICT":
        return 409;
      default:
        return 400;
    }
  }
  return 500;
}
