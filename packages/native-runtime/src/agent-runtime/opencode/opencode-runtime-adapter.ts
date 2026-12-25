import { isOpenCodeQuestionId } from "./opencode-questions.js";
import { recordBackgroundResult, recordBackgroundShell, type OpenCodeBackgroundJobs } from "./opencode-background-jobs.js";
import type { SessionForkPoint } from "@agent/core";
import { completedForkMessageIndex } from "../session/session-fork-point.js";
import { ComposerPredictions } from "../execution/composer-predictions.js";
import { logGlobal } from "@agent/core";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  buildSessionQueryIndex,
  classifyToolPermission,
  computeSessionHistoryRevision,
  normalizeToolPermissionMode,
  type AgentEvent,
  type Message,
  type MessageAttachment,
  type SessionHistoryQuery,
  type SessionQueryIndex,
  type ToolPermissionMode,
} from "@agent/core";
import type {
  Message as OpenCodeMessage,
  Part,
  Session,
  SessionStatus,
  ToolPart,
} from "@opencode-ai/sdk";
import { AsyncEventQueue } from "../transport/async-event-queue.js";
import { filePromptParts, stagePromptFiles } from "../attachments/prompt-file-attachments.js";
import { parseImageDataUrls } from "../attachments/image-input.js";
import {
  buildNativeHistoryPage,
  nativeHistorySkeleton,
  nativeHistoryWindow,
  selectNativeHistoryRange,
} from "../session/native-history-paging.js";
import { RunEventRecovery, eventDisconnect } from "../transport/run-event-recovery.js";
import { OpenCodeStreamDisconnect, OpenCodeServerClient, type OpenCodeServerEvent } from "./opencode-server-client.js";
import { OPENCODE_INTERRUPTED_EVENT } from "./opencode-v2-codec.js";
import type { OpenCodeRuntimeClient } from "./opencode-v2-transport.js";
import {
  openCodeLegacyQuestion, openCodeQuestionCard, openCodeQuestionHistory, openCodeQuestionId,
  OPENCODE_QUESTION_ASKED, OPENCODE_QUESTION_RESOLVED,
  type OpenCodeQuestionRequest,
} from "./opencode-questions.js";
import { encodeUnifiedSessionId } from "../session/session-id.js";
import { paginateByOffset } from "../workspace/agent-workspace-index.js";
import type {
  AgentRuntimeAdapter,
  AgentWorkspace,
  CreateRuntimeSessionOptions,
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
import { TODO_MCP_UNAVAILABLE_EVENT, type NativeTodoMcpConfiguration } from "../execution/runtime-tool-injection.js";

const execFileAsync = promisify(execFile);
// Kept in sync with the CLI minimum by checkRuntimeVersionDrift.
const OPENCODE_MINIMUM_VERSION = "1.18.27";

interface ActiveRun {
  recovery: RunEventRecovery;
  buffered?: OpenCodeServerEvent[];
  idleDuringGap?: boolean;
  resumed?: boolean;
  inputMessageId: string;
  steeringIds: Set<string>;
  queue: AsyncEventQueue<AgentEvent>;
  cwd: string;
  permissionMode: ToolPermissionMode;
  brokerRunId?: string;
  finalText: string;
  finalMessageId?: string;
  messageRoles: Map<string, OpenCodeMessage["role"]>;
  messageParents: Map<string, string>;
  partText: Map<string, string>;
  toolStates: Map<string, ToolPart["state"]["status"]>;
}

interface PendingPermission {
  questionId: string;
  sessionId: string;
  directory: string;
  permissionId: string;
}

interface OpenCodeAdmission {
  controller: AbortController;
  adapter?: OpenCodeRuntimeAdapter;
  compacting?: boolean;
}

interface PendingQuestionGroup {
  request: OpenCodeQuestionRequest;
  directory: string;
  answers: Map<number, string[]>;
  submitting: boolean;
}

interface OpenCodePermissionRequest {
  id: string;
  sessionID: string;
  type: string;
  patterns: string[];
  title?: string;
  metadata: Record<string, unknown>;
}

/** Conversion cache for native history paging, keyed by session id. */
interface OpenCodePagerState {
  fingerprint: string;
  messages: Message[];
  inputs: Map<string, Message>;
  jobs: OpenCodeBackgroundJobs;
  updated?: number;
}

export interface OpenCodeServerPort {
  readonly eventsConnected?: boolean;
  client(): Promise<OpenCodeRuntimeClient>;
  waitForTodoMcp?(directory: string, signal?: AbortSignal): Promise<void>;
  subscribe(
    listener: (event: OpenCodeServerEvent) => void,
    onFailure?: (error: Error) => void,
  ): () => void;
  dispose(): Promise<void>;
}

type SessionWithRuntime = Session & {
  agent?: string;
  model?: { id?: string; providerID?: string };
};

export class OpenCodeRuntimeAdapter implements AgentRuntimeAdapter {
  questionRoute(questionId: string) {
    return isOpenCodeQuestionId(questionId) ? "native" as const : undefined;
  }

  readonly agentType = "opencode" as const;
  private readonly server: OpenCodeServerPort;
  private readonly executable: string;
  private readonly unavailableError?: string;
  private readonly validateExecutable: boolean;
  private readonly onApprovalResolved?: (questionId: string) => void;
  private readonly dataRoot: string;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly predictions = new ComposerPredictions();
  private readonly ownedSessions = new Set<string>();
  private readonly sessionDirectories = new Map<string, string>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingQuestions = new Map<string, { group: PendingQuestionGroup; index: number }>();
  private readonly resolvedQuestionRequests = new Set<string>();
  private readonly workspaces = new Map<string, AgentWorkspace>();
  private readonly pagerStates = new Map<string, OpenCodePagerState>();
  private unsubscribe: (() => void) | null = null;
  private availabilityPromise: Promise<void> | null = null;
  private disposed = false;
  private disposePromise?: Promise<void>;
  private readonly todoConfigurations = new Map<string, NativeTodoMcpConfiguration>();
  private readonly todoRuns = new Map<string, OpenCodeRuntimeAdapter>();
  private readonly runAdmissions = new Map<string, OpenCodeAdmission>();
  private readonly beforePrompt?: (sessionId: string, directory: string) => Promise<void>;
  private readonly todoServerFactory: (configuration: NativeTodoMcpConfiguration) => OpenCodeServerPort;

  constructor(options: {
    server?: OpenCodeServerPort;
    executable?: string;
    unavailableError?: string;
    environment?: NodeJS.ProcessEnv;
    dataRoot?: string;
    onApprovalResolved?: (questionId: string) => void;
    todoServerFactory?: (configuration: NativeTodoMcpConfiguration) => OpenCodeServerPort;
    beforePrompt?: (sessionId: string, directory: string) => Promise<void>;
  } = {}) {
    this.executable = options.executable?.trim() || "opencode";
    this.unavailableError = options.unavailableError?.trim() || undefined;
    this.validateExecutable = options.server === undefined;
    this.onApprovalResolved = options.onApprovalResolved;
    this.beforePrompt = options.beforePrompt;
    this.dataRoot = options.dataRoot ?? resolveOpenCodeDataRoot(options.environment);
    this.server = options.server ?? new OpenCodeServerClient({
      executable: this.executable,
      unavailableError: this.unavailableError,
      environment: options.environment,
    });
    this.todoServerFactory = options.todoServerFactory ?? (todoMcp => new OpenCodeServerClient({
      executable: this.executable, unavailableError: this.unavailableError, environment: options.environment, todoMcp,
    }));
  }

  async health(): Promise<RuntimeHealth> {
    if (this.unavailableError) {
      return { agentType: this.agentType, available: false, label: "OpenCode", error: this.unavailableError };
    }
    try {
      const { stdout, stderr } = await execFileAsync(this.executable, ["--version"], {
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
      });
      const version = validatedOpenCodeVersion(`${stdout}\n${stderr}`, this.executable);
      await execFileAsync(this.executable, ["serve", "--help"], {
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
      });
      return {
        agentType: this.agentType,
        available: true,
        label: "OpenCode",
        version,
        capabilities: await this.getCapabilities(),
      };
    } catch (error) {
      return { agentType: this.agentType, available: false, label: "OpenCode", error: errorMessage(error) };
    }
  }

  /** Models from the opencode server's own provider configuration, keyed by provider. */
  async listModels(): Promise<RuntimeModelInfo[]> {
    const client = await this.getClient();
    const response = await client.config.providers({ throwOnError: true });
    const providers = (response.data as { providers?: Array<{ id?: string; name?: string; models?: Record<string, { name?: string } > }> } | undefined)?.providers ?? [];
    const models: RuntimeModelInfo[] = [];
    for (const provider of providers) {
      if (!provider?.id) continue;
      const providerDisplayName = provider.name?.trim();
      for (const [modelID, model] of Object.entries(provider.models ?? {})) {
        if (!modelID) continue;
        models.push({
          id: modelID,
          providerID: provider.id,
          ...(providerDisplayName ? { providerDisplayName } : {}),
          displayName: model?.name || `${provider.id}/${modelID}`,
        });
      }
    }
    return models;
  }

  async discoverSessions(): Promise<UnifiedSessionSummary[]> {
    const client = await this.getClient();
    const projects = (await client.project.list({ throwOnError: true })).data;
    const directories = [...new Set(projects.map((project) => project.worktree).filter(Boolean))];
    const batches = await Promise.all(directories.map(async (directory) => {
      const [sessions, statuses] = await Promise.all([
        client.session.list({ query: { directory }, throwOnError: true }).then((response) => response.data),
        client.session.status({ query: { directory }, throwOnError: true }).then((response) => response.data),
      ]);
      return sessions.map((session) => ({ session, status: statuses[session.id] }));
    }));
    const unique = new Map<string, UnifiedSessionSummary>();
    for (const { session, status } of batches.flat()) {
      this.sessionDirectories.set(session.id, session.directory);
      unique.set(session.id, openCodeSessionToSummary(session, status, this.ownedSessions.has(session.id)));
    }
    return [...unique.values()].sort((left, right) => right.updated.localeCompare(left.updated));
  }

  async listWorkspaces(query: WorkspaceQuery = {}): Promise<WorkspacePage<AgentWorkspace>> {
    const client = await this.getClient();
    const projects = (await client.project.list({ throwOnError: true })).data;
    const workspaces = projects.map((project, order): AgentWorkspace => {
      const named = project as typeof project & { name?: string };
      const workspace = {
        agentType: this.agentType,
        workspaceId: project.id,
        name: named.name?.trim() || basename(project.worktree) || project.worktree,
        roots: [project.worktree],
        order,
        updatedAt: new Date(project.time.initialized ?? project.time.created).toISOString(),
        source: "native" as const,
      };
      this.workspaces.set(workspace.workspaceId, workspace);
      return workspace;
    });
    return paginateByOffset(
      workspaces,
      query,
      String(Math.max(0, ...projects.map((project) => project.time.initialized ?? project.time.created))),
    );
  }

  async listWorkspaceSessions(
    workspaceId: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    const client = await this.getClient();
    let workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      const page = await this.listWorkspaces({ limit: 200, refresh: true });
      workspace = page.data.find((candidate) => candidate.workspaceId === workspaceId);
    }
    const directory = workspace?.roots[0];
    if (!directory) throw new RuntimeSessionError(`OpenCode workspace not found: ${workspaceId}`, "SESSION_NOT_FOUND");
    const page = await this.listWorkspaceSessionsByPath(directory, query);
    return { ...page, watermark: page.watermark ?? workspace?.updatedAt ?? null };
  }

  async listWorkspaceSessionsByPath(
    directory: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    const client = await this.getClient();
    const [sessions, statuses] = await Promise.all([
      client.session.list({ query: { directory }, throwOnError: true }).then((response) => response.data),
      client.session.status({ query: { directory }, throwOnError: true }).then((response) => response.data),
    ]);
    const summaries = sessions.map((session) => {
      this.sessionDirectories.set(session.id, session.directory);
      return openCodeSessionToSummary(session, statuses[session.id], this.ownedSessions.has(session.id));
    });
    return paginateByOffset(summaries, query, summaries[0]?.updated ?? null);
  }

  async getSessionSummary(nativeSessionId: string): Promise<UnifiedSessionSummary> {
    const todoSession = await this.readFromTodoHost(nativeSessionId, host => host.getSessionSummary(nativeSessionId));
    if (todoSession) return todoSession;
    const client = await this.getClient();
    const directory = await this.resolveDirectory(nativeSessionId);
    try {
      const [session, statuses] = await Promise.all([
        client.session.get({ path: { id: nativeSessionId }, query: { directory }, throwOnError: true }).then((r) => r.data),
        client.session.status({ query: { directory }, throwOnError: true }).then((r) => r.data),
      ]);
      this.sessionDirectories.set(session.id, session.directory);
      return openCodeSessionToSummary(session, statuses[nativeSessionId], this.ownedSessions.has(nativeSessionId));
    } catch (error) {
      throw normalizeOpenCodeError(error, nativeSessionId);
    }
  }

  async getSession(nativeSessionId: string): Promise<UnifiedSessionDetail> {
    const todoSession = await this.readFromTodoHost(nativeSessionId, host => host.getSession(nativeSessionId));
    if (todoSession) return todoSession;
    const client = await this.getClient();
    const directory = await this.resolveDirectory(nativeSessionId);
    try {
      const [session, messages, statuses, questions] = await Promise.all([
        client.session.get({ path: { id: nativeSessionId }, query: { directory }, throwOnError: true }).then((r) => r.data),
        client.session.messages({ path: { id: nativeSessionId }, query: { directory }, throwOnError: true }).then((r) => r.data),
        client.session.status({ query: { directory }, throwOnError: true }).then((r) => r.data),
        this.getQuestionEvents(client, nativeSessionId, directory),
      ]);
      this.sessionDirectories.set(session.id, session.directory);
      return {
        ...openCodeSessionToSummary(session, statuses[session.id], this.ownedSessions.has(session.id)),
        messages: this.convertHistory(nativeSessionId, messages, session.time.updated).messages,
        events: [...openCodeHistoryErrors(messages, statuses[nativeSessionId]), ...questions],
      };
    } catch (error) {
      throw normalizeOpenCodeError(error, nativeSessionId);
    }
  }

  /**
   * Source-paginated history over the opencode message list.
   *
   * The ordinal space counts visible user/assistant messages of the converted
   * history (tool results ride along and never consume an ordinal), with the
   * same cursor semantics as the other native runtimes. Conversion is cached
   * per message fingerprint so flipping pages skips re-mapping.
   */
  async getSessionPaged(nativeSessionId: string, query: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
    const todoSession = await this.readFromTodoHost(nativeSessionId, host => host.getSessionPaged(nativeSessionId, query));
    if (todoSession) return todoSession;
    const client = await this.getClient();
    const directory = await this.resolveDirectory(nativeSessionId);
    let session: Session;
    let history: Array<{ info: OpenCodeMessage; parts: Part[] }>;
    let statuses: Record<string, SessionStatus>;
    try {
      [session, history, statuses] = await Promise.all([
        client.session.get({ path: { id: nativeSessionId }, query: { directory }, throwOnError: true }).then((r) => r.data),
        client.session.messages({ path: { id: nativeSessionId }, query: { directory }, throwOnError: true }).then((r) => r.data),
        client.session.status({ query: { directory }, throwOnError: true }).then((r) => r.data),
      ]);
    } catch (error) {
      throw normalizeOpenCodeError(error, nativeSessionId);
    }
    this.sessionDirectories.set(session.id, session.directory);
    const summary = openCodeSessionToSummary(session, statuses[session.id], this.ownedSessions.has(session.id));
    const { messages, inputs } = this.convertHistory(nativeSessionId, history, session.time.updated);
    const revision = computeSessionHistoryRevision(messages);
    const skeleton = nativeHistorySkeleton(messages);
    const skeletonMessages = skeleton.map((index) => messages[index]);
    const range = selectNativeHistoryRange(skeletonMessages, query, revision);
    const { end, kind } = range;
    // A just-accepted steer can already be the last user row with no
    // assistant events yet. Anchor the live page on our original prompt ID.
    const run = this.activeRuns.get(nativeSessionId);
    const input = run && !query.anchor && !query.before && !query.after && inputs.get(run.inputMessageId);
    const inputIndex = input ? skeletonMessages.indexOf(input) : -1;
    const start = inputIndex >= 0 ? Math.min(range.start, inputIndex) : range.start;
    const page = buildNativeHistoryPage(messages, skeleton, start, end, []);
    return {
      ...summary,
      messages: page.messages,
      events: end === skeleton.length ? [
        ...openCodeHistoryErrors(history, statuses[nativeSessionId]),
        ...await this.getQuestionEvents(client, nativeSessionId, directory),
      ] : [],
      history: nativeHistoryWindow(start, end, skeleton.length, kind, revision, query.view ?? "legacy-full"),
    };
  }

  /** Query index over the converted history (same ordinal space as getSessionPaged). */
  async getQueryIndex(nativeSessionId: string): Promise<SessionQueryIndex | null> {
    const client = await this.getClient();
    const directory = await this.resolveDirectory(nativeSessionId);
    const history = await client.session
      .messages({ path: { id: nativeSessionId }, query: { directory }, throwOnError: true })
      .then((r) => r.data)
      .catch((error: unknown) => {
        throw normalizeOpenCodeError(error, nativeSessionId);
      });
    const { messages } = this.convertHistory(nativeSessionId, history);
    return buildSessionQueryIndex(encodeUnifiedSessionId(this.agentType, nativeSessionId), messages);
  }

  async listBackgroundJobs(nativeSessionId: string) {
    const jobs = await this.backgroundJobs(nativeSessionId);
    return Array.from(jobs.values(), ({ job }) => job).sort((a, b) =>
      Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);
  }

  async getBackgroundJobOutput(nativeSessionId: string, jobId: string) {
    const jobs = await this.backgroundJobs(nativeSessionId);
    const result = jobs.get(jobId);
    if (!result) throw new RuntimeSessionError("后台任务不存在或不属于当前会话", "BACKGROUND_JOB_NOT_FOUND");
    return result;
  }

  private async backgroundJobs(nativeSessionId: string): Promise<OpenCodeBackgroundJobs> {
    const fromTodo = await this.readFromTodoHost(nativeSessionId, host => host.backgroundJobs(nativeSessionId));
    if (fromTodo) return fromTodo;
    const client = await this.getClient();
    const directory = await this.resolveDirectory(nativeSessionId);
    const request = { path: { id: nativeSessionId }, query: { directory }, throwOnError: true } as const;
    try {
      // Listing and expanding jobs reuse the same snapshot as paged history.
      const { data: session } = await client.session.get(request);
      let history = this.pagerStates.get(nativeSessionId);
      if (!history || history.updated !== session.time.updated) {
        const { data } = await client.session.messages(request);
        history = this.convertHistory(nativeSessionId, data, session.time.updated);
      }
      const jobs = history.jobs;
      if (!client.listRunningShells || ![...jobs.values()].some(({ job }) =>
        job.kind === "shell" && (job.status === "running" || job.status === "stopping"))) return jobs;

      // A Host restart can leave the historical call and durable job marked as
      // running after the native Shell service has lost the actual process.
      const running = await client.listRunningShells(session.directory).catch(() => undefined);
      if (!running) return jobs;
      const reconciled = new Map(jobs);
      for (const [id, result] of jobs) {
        const { job } = result;
        if (job.kind !== "shell" || (job.status !== "running" && job.status !== "stopping") || running.has(id)) continue;
        reconciled.set(id, { ...result, job: { ...job, status: "killed", detail: "OpenCode 已无对应的 Shell 进程" } });
      }
      return reconciled;
    } catch (error) {
      throw normalizeOpenCodeError(error, nativeSessionId);
    }
  }

  private convertHistory(
    nativeSessionId: string,
    history: Array<{ info: OpenCodeMessage; parts: Part[] }>,
    updated?: number,
  ): OpenCodePagerState {
    // The last message mutates while tools wait for an answer or finish.
    const fingerprint = JSON.stringify(history);
    const cached = this.pagerStates.get(nativeSessionId);
    if (cached && cached.fingerprint === fingerprint) {
      if (updated !== undefined) cached.updated = updated;
      return cached;
    }
    const inputs = new Map<string, Message>();
    const jobs: OpenCodeBackgroundJobs = new Map();
    const state = { fingerprint, messages: openCodeHistoryToMessages(history, inputs, jobs), inputs, jobs, updated };
    // Use the submitted IDs before paging replaces them with visible ordinals.
    // The steer can have exactly the same text as the original input.
    for (const id of this.activeRuns.get(nativeSessionId)?.steeringIds ?? []) {
      const input = inputs.get(id);
      if (input) input.name = `__native_steered:${id}`;
    }
    this.pagerStates.set(nativeSessionId, state);
    while (this.pagerStates.size > 32) {
      const oldest = this.pagerStates.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pagerStates.delete(oldest);
    }
    return state;
  }

  async getSessionWatchPath(nativeSessionId: string): Promise<string | null> {
    await this.resolveDirectory(nativeSessionId);
    const database = join(this.dataRoot, "opencode.db");
    const wal = `${database}-wal`;
    return existsSync(wal) ? wal : database;
  }

  async create(options: CreateRuntimeSessionOptions): Promise<UnifiedSessionSummary> {
    const client = await this.getClient();
    const session = (await client.session.create({
      body: { title: options.title },
      query: { directory: options.cwd },
      throwOnError: true,
    })).data;
    this.sessionDirectories.set(session.id, session.directory);
    if (options.todoMcp) this.todoConfigurations.set(session.id, options.todoMcp);
    return openCodeSessionToSummary(session, { type: "idle" });
  }

  async fork(nativeSessionId: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    const client = await this.getClient();
    const directory = await this.resolveDirectory(nativeSessionId);
    let beforeMessageId: string | undefined;
    if (point) {
      if (!point.messageId) throw new RuntimeSessionError("OpenCode Fork 需要消息 ID", "INVALID_SESSION_ID");
      const detail = await this.getSession(nativeSessionId);
      completedForkMessageIndex(detail.messages, point.messageId, detail.status === "running");
      const history = (await client.session.messages({ path: { id: nativeSessionId }, query: { directory }, throwOnError: true })).data;
      const index = history.findIndex((entry) => entry.info.id === point.messageId);
      if (index < 0) throw new RuntimeSessionError("该轮次不存在，请刷新会话后重试", "INVALID_SESSION_ID");
      beforeMessageId = history[index + 1]?.info.id;
    }
    const session = (await client.session.fork({
      path: { id: nativeSessionId },
      ...(beforeMessageId ? { body: { messageID: beforeMessageId } } : {}),
      query: { directory },
      throwOnError: true,
    })).data;
    this.sessionDirectories.set(session.id, session.directory);
    return openCodeSessionToSummary(session, { type: "idle" });
  }

  requestComposerPrediction(nativeSessionId: string, turnId: string): Promise<string | null> {
    return this.predictions.request(nativeSessionId, turnId);
  }

  async *run(
    nativeSessionId: string,
    input: string,
    images?: string[],
    _agentIds?: string[],
    _agentName?: string,
    options?: RuntimeRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (this.disposed) throw new RuntimeSessionError("OpenCode runtime has been disposed", "RUNTIME_UNAVAILABLE");
    // Reserve before the first await for both plain and Todo-enabled turns.
    if (this.runAdmissions.has(nativeSessionId)) {
      throw new RuntimeSessionError("OpenCode session is already running", "SESSION_ALREADY_RUNNING");
    }
    const admission: OpenCodeAdmission = { controller: new AbortController() };
    this.runAdmissions.set(nativeSessionId, admission);
    this.predictions.clear(nativeSessionId);
    try {
      // The per-turn Todo host is disposed at the end of a run. Always sample
      // through the long-lived host, which shares the same OpenCode history.
      for await (const event of this.runAdmitted(nativeSessionId, input, images, _agentIds, _agentName, options, admission)) {
        const messageId = event.type === "done" && event.finalText.trim() && event.forkPoint?.messageId;
        if (messageId && !admission.controller.signal.aborted) {
          this.predictions.completed(nativeSessionId, messageId, async signal => {
            const client = await this.getClient();
            return await client.predictNextPrompt?.(nativeSessionId, messageId, signal) ?? null;
          });
        }
        yield event;
      }
    } catch (error) {
      if (admission.controller.signal.aborted) yield { type: "turn_aborted" };
      else throw error;
    } finally {
      try { await admission.adapter?.dispose(); }
      finally {
        this.runAdmissions.delete(nativeSessionId);
        this.todoRuns.delete(nativeSessionId);
        this.ownedSessions.delete(nativeSessionId);
      }
    }
  }

  private async *runAdmitted(
    nativeSessionId: string,
    input: string,
    images: string[] | undefined,
    agentIds: string[] | undefined,
    agentName: string | undefined,
    options: RuntimeRunOptions | undefined,
    admission: OpenCodeAdmission,
  ): AsyncIterable<AgentEvent> {
    const signal = admission.controller.signal;
    const compact = input.trim() === "/compact" && !images?.length && !options?.attachments?.length;
    if (options?.todoMcp === null) this.todoConfigurations.delete(nativeSessionId);
    const todoMcp = options?.todoMcp ?? this.todoConfigurations.get(nativeSessionId);
    if (todoMcp && !compact) {
      const detail = await this.getSessionSummary(nativeSessionId);
      if (signal.aborted) { yield { type: "turn_aborted" }; return; }
      if (detail.occupancy === "owned-externally") throw new RuntimeSessionError("OpenCode session is open in another client", "SESSION_OCCUPIED");
      const server = this.todoServerFactory(todoMcp);
      const adapter = new OpenCodeRuntimeAdapter({
        server, executable: this.executable, dataRoot: this.dataRoot, onApprovalResolved: this.onApprovalResolved,
        // Isolated hosts do not see tasks started in the shared host. Recheck
        // that host after initialization, immediately before the actual send.
        beforePrompt: async (id, directory) => {
          const client = await this.getClient();
          const statuses = (await client.session.status({ query: { directory }, throwOnError: true })).data;
          const status = statuses[id];
          if (status?.type === "busy" || status?.type === "retry") {
            throw new RuntimeSessionError("OpenCode session is open in another client", "SESSION_OCCUPIED");
          }
        },
      });
      // The shared host already resolved the directory. A new isolated host's
      // project list can omit a session created in a directory without a repository.
      adapter.sessionDirectories.set(nativeSessionId, detail.cwd);
      admission.adapter = adapter;
      this.todoRuns.set(nativeSessionId, adapter);
      this.todoConfigurations.set(nativeSessionId, todoMcp);
      this.ownedSessions.add(nativeSessionId);
      // OpenCode scopes MCP to its host/location. Give this turn its own host
      // rather than installing a credential into the shared discovery host.
      try {
        if (!server.waitForTodoMcp) throw new RuntimeSessionError("OpenCode Todo MCP discovery is unavailable", "OPERATION_NOT_SUPPORTED");
        await server.waitForTodoMcp(detail.cwd, signal);
      } catch (error) {
        if (signal.aborted || todoMcp.readiness !== "optional") throw error;
        await adapter.dispose();
        this.todoRuns.delete(nativeSessionId);
        this.ownedSessions.delete(nativeSessionId);
        admission.adapter = undefined;
        logGlobal("warn", "opencode-adapter", "Optional OpenCode Todo MCP initialization failed", error, { nativeSessionId });
        if (!signal.aborted) yield TODO_MCP_UNAVAILABLE_EVENT;
      }
      if (signal.aborted) { yield { type: "turn_aborted" }; return; }
      if (admission.adapter) {
        yield* adapter.run(nativeSessionId, input, images, agentIds, agentName, { ...options, todoMcp: undefined });
        return;
      }
    }
    const detail = await this.getSessionSummary(nativeSessionId);
    if (signal.aborted) { yield { type: "turn_aborted" }; return; }
    if (detail.occupancy === "owned-externally") {
      throw new RuntimeSessionError("OpenCode session is open in another client", "SESSION_OCCUPIED");
    }
    const client = await this.getClient();
    if (signal.aborted) { yield { type: "turn_aborted" }; return; }
    await this.beforePrompt?.(nativeSessionId, detail.cwd);
    if (signal.aborted) { yield { type: "turn_aborted" }; return; }
    if (compact) {
      if (!client.compactSession) throw new RuntimeSessionError("原生 /compact 需要 OpenCode 2", "OPERATION_NOT_SUPPORTED");
      admission.compacting = true;
      this.ownedSessions.add(nativeSessionId);
      const model = options?.model;
      yield { type: "runtime_progress", progressId: "context-compaction", phase: "status", label: "正在压缩上下文" };
      try {
        signal.throwIfAborted();
        await client.compactSession(nativeSessionId, model?.providerID ? { id: model.id, providerID: model.providerID } : undefined, signal);
      } catch (error) {
        if (signal.aborted) { yield { type: "turn_aborted" }; return; }
        yield { type: "error", message: errorMessage(error), code: "NATIVE_PROTOCOL_ERROR" };
        return;
      }
      if (signal.aborted) { yield { type: "turn_aborted" }; return; }
      yield { type: "done", finalText: "OpenCode 上下文压缩完成" };
      return;
    }
    const stagedFiles = await stagePromptFiles(options?.attachments, "opencode");
    const promptParts = stagedFiles ? filePromptParts(input, stagedFiles) : [{ type: "text" as const, text: input }];
    const queue = new AsyncEventQueue<AgentEvent>();
    const run: ActiveRun = {
      recovery: new RunEventRecovery("OpenCode", event => queue.push(event)),
      inputMessageId: `msg_${randomUUID()}`,
      steeringIds: new Set(),
      queue,
      cwd: detail.cwd,
      permissionMode: normalizeToolPermissionMode(options?.permissionMode),
      brokerRunId: options?.brokerRunId,
      finalText: "",
      messageRoles: new Map(),
      messageParents: new Map(),
      partText: new Map(),
      toolStates: new Map(),
    };
    this.activeRuns.set(nativeSessionId, run);
    this.ownedSessions.add(nativeSessionId);
    try {
      const messageID = run.inputMessageId;
      run.messageRoles.set(messageID, "user");
      const imageParts = parseImageDataUrls(images).map((image, index) => ({
        type: "file" as const,
        mime: image.mimeType,
        filename: `image-${index + 1}.${image.extension}`,
        url: `data:${image.mimeType};base64,${image.base64}`,
      }));
      await client.session.promptAsync({
        path: { id: nativeSessionId },
        query: { directory: detail.cwd },
        body: {
          messageID,
          parts: [...promptParts, ...imageParts],
          ...(options?.model?.id && options.model.providerID
            ? { model: { providerID: options.model.providerID, modelID: options.model.id } }
            : {}),
        },
        throwOnError: true,
      });
      for await (const event of queue) yield event;
    } catch (error) {
      if (signal.aborted) { yield { type: "turn_aborted" }; return; }
      logGlobal("error", "opencode-adapter", "opencode run failed", error, {
        nativeSessionId,
        message: errorMessage(error),
      });
      yield { type: "error", message: errorMessage(error), code: "NATIVE_PROTOCOL_ERROR" };
    } finally {
      run.recovery.stop();
      this.activeRuns.delete(nativeSessionId);
      this.ownedSessions.delete(nativeSessionId);
      for (const [questionId, pending] of this.pendingPermissions) {
        if (pending.sessionId === nativeSessionId) this.pendingPermissions.delete(questionId);
      }
      for (const group of this.questionGroups(nativeSessionId)) this.resolveQuestionGroup(group);
    }
  }

  readonly supportsImageSteering = true;

  async getCapabilities() {
    return { promptFileAttachments: true };
  }

  async steer(nativeSessionId: string, input: string, _messageId?: string, images?: string[]): Promise<boolean> {
    if (input.trim() === "/compact" && !images?.length) return false;
    const todoRun = this.todoRuns.get(nativeSessionId);
    if (todoRun) return todoRun.steer(nativeSessionId, input, _messageId, images);
    const run = this.activeRuns.get(nativeSessionId);
    if (!run || (!input.trim() && !images?.length)) return false;
    const client = await this.getClient();
    if (this.activeRuns.get(nativeSessionId) !== run || this.runAdmissions.get(nativeSessionId)?.controller.signal.aborted) return false;
    const messageID = `msg_${randomUUID()}`;
    run.messageRoles.set(messageID, "user");
    run.steeringIds.add(messageID);
    try {
      await client.session.promptAsync({
        path: { id: nativeSessionId },
        query: { directory: run.cwd },
        body: { messageID, parts: [{ type: "text", text: input }, ...parseImageDataUrls(images).map((image, index) => ({
          type: "file" as const, mime: image.mimeType, filename: `image-${index + 1}.${image.extension}`,
          url: `data:${image.mimeType};base64,${image.base64}`,
        }))] },
        throwOnError: true,
      });
      return true;
    } catch (error) {
      run.messageRoles.delete(messageID);
      run.steeringIds.delete(messageID);
      throw error;
    }
  }

  async abort(nativeSessionId: string): Promise<void> {
    if (!nativeSessionId) {
      await Promise.all([...this.runAdmissions.keys()].map(id => this.abort(id)));
      return;
    }
    const admission = this.runAdmissions.get(nativeSessionId);
    if (!admission && !this.activeRuns.has(nativeSessionId)) return;
    admission?.controller.abort();
    if (admission?.adapter) {
      await admission.adapter.abort(nativeSessionId);
      await admission.adapter.dispose();
      return;
    }
    if (admission && !admission.compacting && !this.activeRuns.has(nativeSessionId)) return;
    const ids = nativeSessionId ? [nativeSessionId] : [...this.activeRuns.keys()];
    if (!ids.length) return;
    const client = await this.getClient();
    await Promise.all(ids.map(async (id) => {
      const directory = await this.resolveDirectory(id);
      await client.session.abort({ path: { id }, query: { directory }, throwOnError: true });
      const run = this.activeRuns.get(id);
      if (run) {
        run.queue.push({ type: "turn_aborted" });
        run.queue.close();
      }
    }));
  }

  async answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    for (const adapter of this.todoRuns.values()) {
      if (await adapter.answerQuestion(questionId, answer)) return true;
    }
    const question = this.pendingQuestions.get(questionId);
    if (question) {
      const { group, index } = question;
      if (group.submitting) throw new RuntimeSessionError("回答正在提交，请稍后重试", "QUESTION_ANSWER_FAILED");
      if (group.answers.has(index)) return false;
      const field = group.request.questions[index];
      const indices = answer.selectedIndices;
      let values: string[];
      if (indices?.length) {
        if (indices.some((i) => !Number.isInteger(i) || i < 0 || i >= field.options.length)
          || (!field.multiSelect && indices.length !== 1)) {
          throw new RuntimeSessionError("选项无效，请重新选择", "QUESTION_ANSWER_FAILED");
        }
        values = [...new Set(indices)].map((i) => field.options[i].value);
      } else {
        if (!answer.answer.trim()) throw new RuntimeSessionError("请输入回答", "QUESTION_ANSWER_FAILED");
        values = [answer.answer.trim()];
      }
      group.answers.set(index, values);
      if (group.answers.size < group.request.questions.length) {
        this.onApprovalResolved?.(questionId);
        return true;
      }
      group.submitting = true;
      try {
        const client = await this.getClient();
        if (!client.questions) throw new Error("OpenCode question interface is unavailable");
        await client.questions.reply(group.request, group.request.questions.map((_, i) => group.answers.get(i)!), group.directory);
        this.markQuestionResolved(group.request.sessionID, group.request.id);
        return true;
      } catch (error) {
        group.answers.delete(index);
        throw new RuntimeSessionError(`回答发送失败：${errorMessage(error)}`, "QUESTION_ANSWER_FAILED");
      } finally {
        group.submitting = false;
      }
    }
    const pending = this.pendingPermissions.get(questionId);
    if (!pending) return false;
    this.pendingPermissions.delete(questionId);
    const response = permissionResponse(answer);
    const client = await this.getClient();
    await client.postSessionIdPermissionsPermissionId({
      path: { id: pending.sessionId, permissionID: pending.permissionId },
      query: { directory: pending.directory },
      body: { response },
      throwOnError: true,
    });
    this.onApprovalResolved?.(questionId);
    return true;
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.predictions.reset();
    this.disposePromise = (async () => {
      for (const admission of this.runAdmissions.values()) admission.controller.abort();
      for (const run of this.activeRuns.values()) { run.queue.push({ type: "turn_aborted" }); run.queue.close(); }
      await Promise.all([...this.todoRuns.values()].map(adapter => adapter.dispose()));
      this.todoRuns.clear();
      this.todoConfigurations.clear();
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.pendingQuestions.clear();
      this.resolvedQuestionRequests.clear();
      await this.server.dispose();
    })();
    return this.disposePromise;
  }

  private async getClient() {
    if (this.disposed) throw new RuntimeSessionError("OpenCode runtime has been disposed", "RUNTIME_UNAVAILABLE");
    if (this.validateExecutable) {
      this.availabilityPromise ??= this.ensureCompatibleExecutable();
      await this.availabilityPromise;
    }
    if (this.disposed) throw new RuntimeSessionError("OpenCode runtime has been disposed", "RUNTIME_UNAVAILABLE");
    if (!this.unsubscribe) {
      this.unsubscribe = this.server.subscribe(
        (event) => this.handleEvent(event),
        (error) => this.handleFailure(error),
      );
    }
    return this.server.client();
  }

  private async ensureCompatibleExecutable(): Promise<void> {
    const health = await this.health();
    if (!health.available) {
      throw new RuntimeSessionError(health.error || "OpenCode runtime is unavailable", "RUNTIME_UNAVAILABLE");
    }
  }

  private async readFromTodoHost<T>(
    sessionId: string,
    read: (host: OpenCodeRuntimeAdapter) => Promise<T>,
  ): Promise<T | undefined> {
    const host = this.todoRuns.get(sessionId);
    if (!host || host.disposed) return;
    try {
      return await read(host);
    } catch (error) {
      // The isolated host may close after a history request starts.
      if (this.todoRuns.get(sessionId) === host && !host.disposed) throw error;
    }
  }

  private async resolveDirectory(sessionId: string): Promise<string> {
    const known = this.sessionDirectories.get(sessionId);
    if (known) return known;
    const client = await this.getClient();
    try {
      // Directory-scoped project listings can omit standalone sessions.
      const { data: session } = await client.session.get({ path: { id: sessionId }, throwOnError: true });
      this.sessionDirectories.set(sessionId, session.directory);
      return session.directory;
    } catch (error) {
      const failure = normalizeOpenCodeError(error, sessionId);
      if (failure.code !== "SESSION_NOT_FOUND") throw failure;
    }
    // Older servers may require the project directory for their session lookup.
    const discovered = await this.discoverSessions();
    const session = discovered.find((candidate) => candidate.nativeSessionId === sessionId);
    if (!session) throw new RuntimeSessionError(`OpenCode session not found: ${sessionId}`, "SESSION_NOT_FOUND");
    return session.cwd;
  }

  private handleEvent({ directory, payload }: OpenCodeServerEvent): void {
    const sessionId = eventSessionId(payload);
    if (!sessionId) return;
    this.sessionDirectories.set(sessionId, directory);
    const run = this.activeRuns.get(sessionId);
    if (payload.type === OPENCODE_QUESTION_ASKED) {
      if (this.resolvedQuestionRequests.has(JSON.stringify([sessionId, payload.properties.id]))) return;
      const isNew = !this.pendingQuestions.has(openCodeQuestionId(payload.properties, 0));
      this.trackQuestion(payload.properties, directory);
      if (isNew && run) payload.properties.questions.forEach((_, index) => run.queue.push(openCodeQuestionCard(payload.properties, index)));
      return;
    }
    // Legacy SDK types predate the question events; validate their payload.
    const raw: unknown = payload;
    if (isRecord(raw) && raw.type === "question.asked" && isRecord(raw.properties)) {
      const request = openCodeLegacyQuestion(raw.properties);
      if (this.resolvedQuestionRequests.has(JSON.stringify([sessionId, request.id]))) return;
      const isNew = !this.pendingQuestions.has(openCodeQuestionId(request, 0));
      this.trackQuestion(request, directory);
      if (isNew && run) request.questions.forEach((_, index) => run.queue.push(openCodeQuestionCard(request, index)));
      return;
    }
    if (payload.type === OPENCODE_QUESTION_RESOLVED) {
      this.markQuestionResolved(sessionId, payload.properties.id);
      return;
    }
    if (isRecord(raw) && (raw.type === "question.replied" || raw.type === "question.rejected") && isRecord(raw.properties)) {
      if (typeof raw.properties.requestID === "string") this.markQuestionResolved(sessionId, raw.properties.requestID);
      return;
    }
    if (!run) return;

    // A new SSE can outrun the history read. Apply its text only after the
    // missing prefix, so a later part cannot appear before an earlier one.
    if (run.buffered && (payload.type === "message.updated" || payload.type === "message.part.updated")) {
      run.buffered.push({ directory, payload });
      return;
    }
    if (run.resumed && !run.buffered) run.recovery.progress();
    if (payload.type === OPENCODE_INTERRUPTED_EVENT) {
      run.queue.push({ type: "turn_aborted" });
      run.queue.close();
      return;
    }

    if (payload.type === "message.updated") {
      run.messageRoles.set(payload.properties.info.id, payload.properties.info.role);
      if (payload.properties.info.role === "assistant") {
        run.finalMessageId = payload.properties.info.id;
        run.messageParents.set(payload.properties.info.id, payload.properties.info.parentID);
      }
      const error = payload.properties.info.role === "assistant" ? payload.properties.info.error : undefined;
      if (error) this.failRun(sessionId, errorMessage(error));
      return;
    }
    if (payload.type === "message.part.updated") {
      this.handlePart(run, payload.properties.part, payload.properties.delta);
      return;
    }
    if (payload.type === "todo.updated") {
      run.queue.push({
        type: "todo_update",
        todos: payload.properties.todos.map((todo) => ({
          id: todo.id,
          title: todo.content,
          status: todo.status === "in_progress" ? "in-progress" : todo.status === "completed" ? "completed" : "pending",
        })),
      });
      return;
    }
    const permission = openCodePermissionRequest(payload);
    if (permission) {
      void this.handlePermission(run, directory, permission);
      return;
    }
    const repliedPermissionId = openCodePermissionReplyId(payload);
    if (repliedPermissionId) {
      const pending = [...this.pendingPermissions.values()].find((value) => value.permissionId === repliedPermissionId);
      if (pending) {
        this.pendingPermissions.delete(pending.questionId);
        this.onApprovalResolved?.(pending.questionId);
      }
      return;
    }
    if (payload.type === "session.status" && payload.properties.status.type === "retry") {
      run.queue.push({
        type: "runtime_progress",
        progressId: "opencode:retry",
        phase: "retry",
        label: `OpenCode retry ${payload.properties.status.attempt}`,
        detail: payload.properties.status.message,
      });
      return;
    }
    if (payload.type === "session.idle"
      || (payload.type === "session.status" && payload.properties.status.type === "idle")) {
      if (run.buffered) { run.idleDuringGap = true; return; }
      run.queue.push({ type: "text_done" });
      run.queue.push({ type: "done", finalText: run.finalText, ...(run.finalMessageId ? { forkPoint: { messageId: run.finalMessageId } } : {}) });
      run.queue.close();
      return;
    }
    if (payload.type === "session.error") {
      this.failRun(sessionId, errorMessage(payload.properties.error ?? "OpenCode session failed"));
    }
  }

  private handlePart(run: ActiveRun, part: Part, delta?: string): void {
    // The v2 stream codec restarts its text accumulator on a new SSE. Wait
    // for an authoritative full part before appending to an existing prefix.
    if (run.resumed && (part.type === "text" || part.type === "reasoning") && run.partText.has(part.id)) {
      if (!part.text.startsWith(run.partText.get(part.id)!)) return;
      delta = undefined;
    }
    const identity = {
      nativeMessageId: openCodePartIdentity(part),
      nativeParentMessageId: run.messageParents.get(part.messageID),
    };
    if (part.type === "text") {
      if (part.ignored || run.messageRoles.get(part.messageID) === "user") return;
      const previous = run.partText.get(part.id) ?? "";
      const chunk = delta ?? (part.text.startsWith(previous) ? part.text.slice(previous.length) : part.text);
      run.partText.set(part.id, part.text);
      if (chunk) {
        run.finalText += chunk;
        run.queue.push({ type: "text_chunk", text: chunk, itemId: part.id, ...identity, nativeTextOffset: previous.length });
      }
      return;
    }
    if (part.type === "reasoning") {
      const previous = run.partText.get(part.id) ?? "";
      const chunk = delta ?? (part.text.startsWith(previous) ? part.text.slice(previous.length) : part.text);
      run.partText.set(part.id, part.text);
      if (chunk) run.queue.push({ type: "reasoning_summary_delta", itemId: part.id, sectionIndex: 0, delta: chunk, ...identity, nativeTextOffset: previous.length });
      return;
    }
    if (part.type === "retry") {
      run.queue.push({
        type: "runtime_progress",
        progressId: `opencode:retry:${part.id}`,
        phase: "retry",
        label: `OpenCode retry ${part.attempt}`,
        detail: errorMessage(part.error),
      });
      return;
    }
    if (part.type !== "tool") return;
    // The interactive card is emitted by Form/question events.
    if (part.tool === "question") return;
    const previous = run.toolStates.get(part.callID);
    const status = part.state.status;
    run.toolStates.set(part.callID, status);
    if (previous === undefined) {
      run.queue.push({
        type: "tool_call",
        ...identity,
        toolCall: { id: part.callID, name: part.tool, arguments: part.state.input },
      });
    }
    if (status === "running") {
      run.queue.push({
        type: "runtime_progress",
        progressId: `opencode:tool:${part.callID}`,
        phase: "tool",
        label: part.state.title || part.tool,
        toolCallId: part.callID,
      });
    }
    if ((status === "completed" || status === "error") && previous !== status) {
      run.queue.push({
        type: "tool_result",
        result: {
          toolCallId: part.callID,
          content: status === "completed" ? part.state.output : part.state.error,
          isError: status === "error" || undefined,
          metadata: part.state.metadata,
        },
      });
    }
  }

  private async handlePermission(
    run: ActiveRun,
    directory: string,
    permission: OpenCodePermissionRequest,
  ): Promise<void> {
    const mapped = openCodePermissionTool(permission);
    const classification = classifyToolPermission(mapped.name, mapped.arguments, run.cwd);
    const shouldAutoApprove = run.permissionMode === "full-access"
      || (run.permissionMode === "auto-approval"
        && (classification.kind === "safe" || classification.kind === "workspace-write"));
    if (shouldAutoApprove) {
      const client = await this.getClient();
      await client.postSessionIdPermissionsPermissionId({
        path: { id: permission.sessionID, permissionID: permission.id },
        query: { directory },
        body: { response: "once" },
        throwOnError: true,
      }).catch((error) => this.failRun(permission.sessionID, errorMessage(error)));
      return;
    }

    const questionId = run.brokerRunId
      ? `native:${run.brokerRunId}:${permission.id}`
      : `opencode:${permission.sessionID}:${permission.id}`;
    this.pendingPermissions.set(questionId, {
      questionId,
      sessionId: permission.sessionID,
      directory,
      permissionId: permission.id,
    });
    run.queue.push({
      type: "ask_user",
      questionId,
      question: permission.title || classification.summary,
      options: [
        { label: "允许一次", description: classification.reason },
        { label: "本会话允许", description: "Allow matching OpenCode operations for this session" },
        { label: "拒绝", description: "Decline this operation" },
      ],
    });
  }

  private failRun(sessionId: string, message: string): void {
    const run = this.activeRuns.get(sessionId);
    if (!run) return;
    run.queue.push({ type: "error", message, code: "NATIVE_PROTOCOL_ERROR" });
    run.queue.close();
  }

  private handleFailure(error: Error): void {
    for (const [id, run] of this.activeRuns) {
      if (!(error instanceof OpenCodeStreamDisconnect)) { this.failRun(id, error.message); continue; }
      const restoring = !!run.buffered;
      run.buffered = [];
      if (restoring) continue;
      run.resumed = true;
      void run.recovery.restore(signal => this.restoreRun(id, run, signal)).catch(cause => {
        if (this.activeRuns.get(id) !== run || run.recovery.stopped) return;
        run.queue.push({ type: "error", code: "RUNTIME_UNAVAILABLE", message: errorMessage(cause) });
        run.queue.close();
      });
    }
  }

  private async restoreRun(id: string, run: ActiveRun, signal: AbortSignal) {
    const client = await this.getClient();
    const query = { directory: run.cwd };
    const status = (await client.session.status({ query, signal, throwOnError: true })).data[id];
    const busy = status?.type === "busy" || status?.type === "retry";
    const buffered = run.buffered!;
    const disconnected = () => this.server.eventsConnected === false || run.buffered !== buffered;
    if (busy && disconnected()) throw eventDisconnect("OpenCode");
    const idleBeforeRead = run.idleDuringGap;
    const history = (await client.session.messages({ path: { id }, query, signal, throwOnError: true })).data;
    signal.throwIfAborted();
    const start = history.findIndex(({ info }) => info.role === "user" && info.sessionID === id && info.id === run.inputMessageId);
    if (start < 0) throw eventDisconnect("OpenCode");
    const rows = history.slice(start + 1);
    if (rows.some(({ info }) => info.sessionID !== id || (info.role === "user" && !run.messageRoles.has(info.id)))) {
      throw new RuntimeSessionError("OpenCode 会话已进入其他轮次，未自动重发", "NATIVE_PROTOCOL_ERROR");
    }
    const tail = history.at(-1)!;
    const outcome = "executionOutcome" in tail ? tail.executionOutcome : undefined;
    if (outcome === "interrupted") {
      run.queue.push({ type: "turn_aborted" });
      run.queue.close();
      return;
    }
    if (outcome === "failed") return this.failRun(id, "OpenCode 在断线期间执行失败");
    for (const { info, parts } of rows) {
      if (info.role !== "assistant") continue;
      if (info.error) return this.failRun(id, errorMessage(info.error));
      run.finalMessageId = info.id;
      run.messageParents.set(info.id, info.parentID);
      for (const part of parts) this.handlePart(run, part);
    }
    if (!busy || run.idleDuringGap || outcome === "succeeded") {
      if (tail.info.role !== "assistant") throw eventDisconnect("OpenCode");
      const complete = outcome !== undefined ? outcome === "succeeded" : !!tail.info.time?.completed;
      if (!complete || (run.idleDuringGap && !idleBeforeRead && !outcome)) {
        throw eventDisconnect("OpenCode");
      }
      run.buffered = undefined;
      this.handleEvent({ directory: run.cwd, payload: { type: "session.idle", properties: { sessionID: id } } });
      return;
    }
    if (disconnected()) throw eventDisconnect("OpenCode");
    const pending = await client.questions?.list(id, run.cwd);
    signal.throwIfAborted();
    if (disconnected() || run.idleDuringGap) throw eventDisconnect("OpenCode");
    for (const request of pending ?? []) {
      this.handleEvent({ directory: run.cwd, payload: { type: OPENCODE_QUESTION_ASKED, properties: request } });
    }
    run.buffered = undefined;
    for (const event of buffered) this.handleEvent(event);
  }

  private trackQuestion(request: OpenCodeQuestionRequest, directory: string): PendingQuestionGroup {
    const existing = this.pendingQuestions.get(openCodeQuestionId(request, 0));
    if (existing) return existing.group;
    const group: PendingQuestionGroup = { request, directory, answers: new Map(), submitting: false };
    request.questions.forEach((_, index) => this.pendingQuestions.set(openCodeQuestionId(request, index), { group, index }));
    return group;
  }

  private questionGroups(sessionID: string): PendingQuestionGroup[] {
    return [...new Set([...this.pendingQuestions.values()].map(({ group }) => group))].filter((group) => group.request.sessionID === sessionID);
  }

  private resolveQuestionGroup(group: PendingQuestionGroup): void {
    group.request.questions.forEach((_, index) => {
      const questionId = openCodeQuestionId(group.request, index);
      if (this.pendingQuestions.delete(questionId)) this.onApprovalResolved?.(questionId);
    });
  }

  private markQuestionResolved(sessionID: string, requestID: string): void {
    this.resolvedQuestionRequests.add(JSON.stringify([sessionID, requestID]));
    while (this.resolvedQuestionRequests.size > 512) this.resolvedQuestionRequests.delete(this.resolvedQuestionRequests.values().next().value!);
    for (const group of this.questionGroups(sessionID)) if (group.request.id === requestID) this.resolveQuestionGroup(group);
  }

  private async getQuestionEvents(client: OpenCodeRuntimeClient, sessionID: string, directory: string): Promise<AgentEvent[]> {
    if (!client.questions) return [];
    const previous = this.questionGroups(sessionID);
    const requests = await client.questions.list(sessionID, directory);
    const activeIds = new Set(requests.map((request) => request.id));
    for (const group of previous) {
      if (!activeIds.has(group.request.id) && !group.submitting) this.resolveQuestionGroup(group);
    }
    return requests.flatMap((request) => {
      if (this.resolvedQuestionRequests.has(JSON.stringify([sessionID, request.id]))) return [];
      const group = this.trackQuestion(request, directory);
      return request.questions.flatMap((_, index) => group.answers.has(index) ? [] : [openCodeQuestionCard(request, index)]);
    });
  }
}

export function openCodeSessionToSummary(
  session: Session,
  status: SessionStatus | undefined,
  ownedByUs = false,
): UnifiedSessionSummary {
  const active = status?.type === "busy" || status?.type === "retry";
  const externallyActive = active && !ownedByUs;
  const runtime = session as SessionWithRuntime;
  const model = runtime.model?.id
    ? `${runtime.model.providerID ? `${runtime.model.providerID}/` : ""}${runtime.model.id}`
    : undefined;
  const sourceDetails = [runtime.agent, model].filter(Boolean).join(" · ");
  return {
    id: encodeUnifiedSessionId("opencode", session.id),
    agentType: "opencode",
    nativeSessionId: session.id,
    title: session.title || "OpenCode session",
    cwd: session.directory,
    parentSessionId: session.parentID ? encodeUnifiedSessionId("opencode", session.parentID) : undefined,
    created: new Date(session.time.created).toISOString(),
    updated: new Date(session.time.updated).toISOString(),
    status: active ? "running" : "idle",
    occupancy: externallyActive ? "owned-externally" : ownedByUs ? "owned-by-customer-agent" : "available",
    sourceLabel: sourceDetails ? `OpenCode · ${sourceDetails}` : "OpenCode",
    canResume: !externallyActive,
    canDelete: false,
  };
}

export function resolveOpenCodeDataRoot(environment: NodeJS.ProcessEnv = process.env): string {
  const explicit = environment.XDG_DATA_HOME?.trim();
  if (explicit) return resolve(explicit, "opencode");
  if (process.platform === "win32" && environment.LOCALAPPDATA?.trim()) {
    return resolve(environment.LOCALAPPDATA, "opencode");
  }
  return join(homedir(), ".local", "share", "opencode");
}

function openCodeHistoryErrors(
  history: Array<{ info: OpenCodeMessage; parts: Part[] }>,
  status: SessionStatus | undefined,
): AgentEvent[] {
  if (status?.type === "busy" || status?.type === "retry") return [];
  const latest = history.at(-1)?.info;
  // Failed requests can persist only an error, with no visible assistant parts.
  if (latest?.role !== "assistant" || !latest.error) return [];
  return [{ type: "error", code: "NATIVE_PROTOCOL_ERROR", message: errorMessage(latest.error) }];
}

function openCodePartIdentity(part: Part): string {
  return `${part.messageID}:${part.id}`;
}

function openCodeAttachment(part: Extract<Part, { type: "file" }>): MessageAttachment {
  return {
    type: "image",
    name: part.filename || "image",
    dataUrl: part.url.startsWith("data:") ? part.url : undefined,
    unavailable: !part.url.startsWith("data:"),
  };
}

export function openCodeHistoryToMessages(
  history: Array<{ info: OpenCodeMessage; parts: Part[] }>,
  inputs?: Map<string, Message>,
  jobs: OpenCodeBackgroundJobs = new Map(),
): Message[] {
  const messages: Message[] = [];
  for (const entry of history) {
    const text = entry.parts
      .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text" && !part.ignored)
      .map(part => part.text).join("");
    if (recordBackgroundResult(jobs, entry.info, text)) continue;
    if (entry.info.role === "user") {
      const attachments = entry.parts.flatMap(part => part.type === "file" && part.mime.startsWith("image/")
        ? [openCodeAttachment(part)] : []);
      const message: Message = {
        role: "user", content: text,
        presentation: { nativeMessageId: entry.info.id, ...(attachments.length ? { attachments } : {}) },
        ...(attachments.some(attachment => attachment.dataUrl)
          ? { images: attachments.flatMap(attachment => attachment.dataUrl ?? []) } : {}),
      };
      if (text || attachments.length) {
        inputs?.set(entry.info.id, message);
        messages.push(message);
      }
      continue;
    }

    // Preserve the native part array, including interleaved text, thinking and tools.
    const rows: Message[] = [];
    for (const part of entry.parts) {
      const presentation = {
        nativeMessageId: openCodePartIdentity(part),
        nativeParentMessageId: entry.info.parentID ?? undefined,
      };
      if (part.type === "text" && !part.ignored && part.text) {
        rows.push({ role: "assistant", content: part.text, presentation });
      } else if (part.type === "reasoning" && part.text) {
        rows.push({ role: "assistant", content: "", presentation: {
          ...presentation, reasoning: [{ itemId: part.id, sectionIndex: 0, text: part.text }],
        } });
      } else if (part.type === "file" && part.mime.startsWith("image/")) {
        const attachment = openCodeAttachment(part);
        rows.push({ role: "assistant", content: "", presentation: { ...presentation, attachments: [attachment] },
          ...(attachment.dataUrl ? { images: [attachment.dataUrl] } : {}) });
      } else if (part.type === "tool") {
        recordBackgroundShell(jobs, part);
        const finished = part.state.status === "completed" || part.state.status === "error";
        if (part.tool === "question") {
          if (!finished) continue;
          const cards = openCodeQuestionHistory(part);
          if (cards) {
            rows.push(...cards);
            continue;
          }
        }
        rows.push({ role: "assistant", content: "", presentation,
          toolCalls: [{ id: part.callID, name: part.tool, arguments: part.state.input }] });
        if (part.state.status === "completed" || part.state.status === "error") {
          rows.push({
            role: "tool", toolCallId: part.callID,
            content: part.state.status === "completed" ? part.state.output : part.state.error,
            ...(part.state.status === "error" ? { isError: true } : {}),
          });
        }
      }
    }
    if (entry.info.time.completed) {
      const reversed = [...rows].reverse();
      const reply = reversed.find(row => row.role === "assistant" && row.content)
        ?? reversed.find(row => row.role === "assistant");
      if (reply) reply.presentation = { ...reply.presentation, forkPoint: { messageId: entry.info.id } };
    }
    messages.push(...rows);
  }
  return messages;
}

function eventSessionId(event: unknown): string | undefined {
  if (!isRecord(event) || typeof event.type !== "string" || !isRecord(event.properties)) return undefined;
  const properties = event.properties;
  if (event.type === "message.updated") {
    return isRecord(properties.info) && typeof properties.info.sessionID === "string"
      ? properties.info.sessionID
      : undefined;
  }
  if (event.type === "message.part.updated") {
    return isRecord(properties.part) && typeof properties.part.sessionID === "string"
      ? properties.part.sessionID
      : undefined;
  }
  return typeof properties.sessionID === "string"
    ? properties.sessionID
    : isRecord(properties.info) && typeof properties.info.id === "string" && event.type.startsWith("session.")
      ? properties.info.id
      : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function openCodePermissionRequest(event: unknown): OpenCodePermissionRequest | undefined {
  if (!isRecord(event) || !isRecord(event.properties)) return undefined;
  const properties = event.properties;
  const id = typeof properties.id === "string" ? properties.id : undefined;
  const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : undefined;
  if (!id || !sessionID) return undefined;

  if (event.type === "permission.updated" && typeof properties.type === "string") {
    return {
      id,
      sessionID,
      type: properties.type,
      patterns: permissionPatterns(properties.pattern),
      ...(typeof properties.title === "string" ? { title: properties.title } : {}),
      metadata: isRecord(properties.metadata) ? properties.metadata : {},
    };
  }
  if (event.type === "permission.asked" && typeof properties.permission === "string") {
    return {
      id,
      sessionID,
      type: properties.permission,
      patterns: permissionPatterns(properties.patterns),
      metadata: isRecord(properties.metadata) ? properties.metadata : {},
    };
  }
  return undefined;
}

function openCodePermissionReplyId(event: unknown): string | undefined {
  if (!isRecord(event) || event.type !== "permission.replied" || !isRecord(event.properties)) {
    return undefined;
  }
  const { permissionID, requestID } = event.properties;
  return typeof permissionID === "string"
    ? permissionID
    : typeof requestID === "string" ? requestID : undefined;
}

function permissionPatterns(value: unknown): string[] {
  if (typeof value === "string") return value ? [value] : [];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function openCodePermissionTool(
  permission: OpenCodePermissionRequest,
): { name: string; arguments: Record<string, unknown> } {
  const aliases: Record<string, string> = {
    read: "read_file",
    list: "list_files",
    glob: "list_files",
    grep: "search_files",
    edit: "apply_patch",
    write: "write_file",
    patch: "apply_patch",
    bash: "bash",
    webfetch: "web_fetch",
    websearch: "web_search",
    task: "dispatch_agent",
    todowrite: "todo_write",
  };
  const permissionType = permission.type.toLowerCase();
  const pattern = permission.patterns.join(" ");
  const filePath = typeof permission.metadata.file_path === "string"
    ? permission.metadata.file_path
    : typeof permission.metadata.filepath === "string"
      ? permission.metadata.filepath
      : permission.patterns[0];
  const patch = typeof permission.metadata.patch === "string"
    ? permission.metadata.patch
    : typeof permission.metadata.diff === "string" ? permission.metadata.diff : undefined;
  const name = aliases[permissionType] ?? permission.type;
  return {
    name,
    arguments: {
      ...permission.metadata,
      ...(permissionType === "bash" && pattern ? { command: pattern } : {}),
      ...((name === "write_file" || name === "apply_patch") && filePath ? { file_path: filePath } : {}),
      ...(name === "apply_patch" && patch ? { patch } : {}),
      ...(pattern ? { pattern } : {}),
    },
  };
}

function permissionResponse(answer: RuntimeQuestionAnswer): "once" | "always" | "reject" {
  const value = answer.answer.trim();
  if (value === "本会话允许" || value === "always" || answer.selectedIndices?.[0] === 1) return "always";
  if (value === "允许一次" || value === "once" || answer.selectedIndices?.[0] === 0) return "once";
  return "reject";
}

function normalizeOpenCodeError(error: unknown, sessionId: string): RuntimeSessionError {
  const message = errorMessage(error);
  if (/not found|404/i.test(message)) {
    return new RuntimeSessionError(`OpenCode session not found: ${sessionId}`, "SESSION_NOT_FOUND");
  }
  return new RuntimeSessionError(message, "NATIVE_PROTOCOL_ERROR");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const data = record.data as Record<string, unknown> | undefined;
    if (typeof data?.message === "string") return data.message;
    if (typeof record.message === "string") return record.message;
  }
  return String(error);
}

function validatedOpenCodeVersion(output: string, executable: string): string {
  const version = output.match(/(?:^|\s)v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\s|$)/)?.[1];
  if (!version) throw new Error(`Unable to parse OpenCode version from ${executable}`);
  if (!meetsOpenCodeMinimum(version)) {
    throw new Error(`OpenCode ${version} at ${executable} is incompatible; AgentRoam requires >=${OPENCODE_MINIMUM_VERSION}`);
  }
  return version;
}

// Compare numeric components, so 1.18.100 and 1.19.0 both exceed 1.18.27.
function meetsOpenCodeMinimum(version: string): boolean {
  const actual = version.split(".").map(BigInt);
  const minimum = OPENCODE_MINIMUM_VERSION.split(".").map(BigInt);
  for (let index = 0; index < minimum.length; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}
