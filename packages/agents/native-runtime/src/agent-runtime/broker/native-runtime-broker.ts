import { resolveNativeRuntimeDirectory } from "./runtime-directory.js";
export { resolveNativeRuntimeDirectory } from "./runtime-directory.js";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  SessionForkPoint,
  AgentEvent,
  SessionGoalState,
  SessionMessagePayload,
  SessionHistoryQuery,
  SessionQueryIndex,
  SessionToolResultBody,
  SessionToolResultRef,
  ToolPermissionMode,
} from "@agent/core";
import { AcpCliRuntimeAdapter } from "../acp/acp-cli-runtime-adapter.js";
import { RunEventRecovery, eventDisconnect, isEventDisconnect } from "../transport/run-event-recovery.js";
import { AsyncEventQueue } from "../transport/async-event-queue.js";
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
} from "./contracts.js";
import {
  type BrokerResponse,
  toBrokerError,
  runOverridesParam,
  isAddressInUse,
  onBrokerLine,
  openBrokerSocket,
} from "./protocol.js";
import { ConfiguredBrokerMemory } from "./infrastructure/broker-memory.js";
import { roleModel } from "../execution/role-model.js";
import { RuntimeCoordinator } from "./runtime-coordinator.js";
import { isTerminalEvent } from "./session-state.js";
import { BrokerSocketServer, isFilesystemSocket, resolveNativeRuntimeSocketPath } from "./socket-server.js";
import { SQLiteBrokerState } from "./sqlite-state.js";
import { ClaudeRuntimeAdapter } from "../claude-code/claude-runtime-adapter.js";
import { CodexAppServerClient } from "../codex/transport/codex-app-server-client.js";
import { CodexRuntimeAdapter } from "../codex/codex-runtime-adapter.js";
import { CodexSessionDiskCatalog, type CodexSessionCatalogRepository } from "../codex/session/codex-session-disk-catalog.js";
import { materializeContextHistory } from "../session/context-history-artifact.js";
import { CopilotRuntimeAdapter } from "../copilot/copilot-runtime-adapter.js";
import { HostedCaRegistry } from "../customer-agent/hosted-ca-registry.js";
import { connectHostedCa, type HostedCaClientConnection } from "../customer-agent/hosted-ca-client.js";
import type { HostedCaHandler } from "../customer-agent/hosted-ca-protocol.js";
import { CaRuntimeAdapter } from "../customer-agent/ca-runtime-adapter.js";
import { DeepSeekHarnessRuntimeAdapter } from "../deepseek-harness/deepseek-harness-runtime-adapter.js";
import type { NativeGoalMutation, NativeSessionGoal } from "../execution/native-session-goal.js";
import { OpenCodeRuntimeAdapter } from "../opencode/opencode-runtime-adapter.js";
import { OpenCodeServerClient } from "../opencode/opencode-server-client.js";
import { QoderRuntimeAdapter } from "../qoder/qoder-runtime-adapter.js";
import type { RuntimeTodoContext } from "../execution/runtime-tool-injection";
import { encodeUnifiedSessionId } from "../session/session-id.js";
import {
  type AgentRuntimeAdapter,
  type AgentType,
  type AgentWorkspace,
  type CreateRuntimeSessionOptions,
  type EngineThreadSessionSummary,
  type ImportAgentWorkspaceResult,
  type ImportedAgentWorkspaceRepository,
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
import { UnifiedSessionService } from "../session/unified-session-service.js";
import { WorkBuddyRuntimeAdapter } from "../workbuddy/workbuddy-runtime-adapter.js";
import { ZCodeRuntimeAdapter } from "../zcode/zcode-runtime-adapter.js";

export { resolveNativeRuntimeSocketPath } from "./socket-server.js";
export {
  mergeProjectionMessages, restoreHarnessRunInputIdentity, restoreHarnessPagedInputIdentity,
  restoreHarnessInputQueryIdentity,
} from "./session-projection.js";
export type {
  NativeRuntimeController, NativeRuntimeAbortOptions, BrokerRunEvent, BrokerRunStart,
  BrokerGoalEnqueueResult, BrokerMessageSteerResult, BrokerQueuedMessageInput,
  NativeRuntimeBrokerSnapshot,
} from "./contracts.js";

export interface NativeRuntimeBrokerCallbacks {
  onApprovalResolved(questionId: string): void;
  threadHandoffs?(sessionId: string): { summaryText: string }[];
  claudeSteeringIds?(sessionId: string): string[];
  importedWorkspaceRepository: ImportedAgentWorkspaceRepository;
  codexSessionCatalogRepository: CodexSessionCatalogRepository;
  hostedCa?: HostedCaRegistry;
}

export type NativeRuntimeBrokerRuntimeFactory = (
  callbacks: NativeRuntimeBrokerCallbacks,
) => UnifiedSessionService;

export interface NativeRuntimeBrokerOptions {
  directory?: string;
  runtimeFactory?: NativeRuntimeBrokerRuntimeFactory;
  /** Start an independent host; closing this client must not stop native runs. */
  startHost?: (directory: string) => Promise<void>;
  now?: () => number;
}

export class NativeRuntimeBrokerHost extends RuntimeCoordinator {
  private readonly transport: BrokerSocketServer;

  constructor(
    readonly directory: string,
    runtime: UnifiedSessionService | NativeRuntimeBrokerRuntimeFactory,
    now: () => number = Date.now,
    packageVersion?: string,
  ) {
    const state = new SQLiteBrokerState(directory, now);
    const hostedCa = new HostedCaRegistry();
    let transport: BrokerSocketServer | undefined;
    super(
      state,
      typeof runtime === "function" ? onApprovalResolved => runtime({
        onApprovalResolved,
        threadHandoffs: sessionId => state.threadHandoffs(sessionId),
        claudeSteeringIds: sessionId => state.claudeSteeringIds(sessionId),
        importedWorkspaceRepository: state,
        codexSessionCatalogRepository: state,
        hostedCa,
      }) : runtime,
      (sessionId, event) => transport?.publish(sessionId, event),
      {
        materialize: input => materializeContextHistory(directory, input),
        remove: id => rmSync(join(directory, ".agent-data", "engine-handoffs", id), { recursive: true, force: true }),
      },
      directory,
      {
        socketPath: resolveNativeRuntimeSocketPath(directory),
        memory: new ConfiguredBrokerMemory(directory, state),
        roleModel,
      },
    );
    this.transport = transport = new BrokerSocketServer(directory, this, hostedCa, packageVersion);
  }

  get socketPath(): string {
    return this.transport.socketPath;
  }

  async start(options: { endInterruptedGoals?: boolean } = {}): Promise<void> {
    // Losing a startup race must never interrupt the run owned by the live host.
    await this.transport.start(() => this.recoverInterruptedRuns(options.endInterruptedGoals));
  }

  async stop(): Promise<void> {
    this.beginStop();
    await this.transport.stop();
    await this.dispose();
  }
}

/** Broker client used by the Web server and Electron main process. */
export class NativeRuntimeBrokerClient {
  private ensurePromise: Promise<void> | null = null;
  private pendingHealth?: Promise<RuntimeHealth[]>;

  constructor(private readonly options: NativeRuntimeBrokerOptions = {}) {}

  get directory(): string {
    return resolveNativeRuntimeDirectory(this.options.directory);
  }

  async connectHostedCa(scope: string, handler: HostedCaHandler): Promise<HostedCaClientConnection> {
    await this.ensureHost();
    return connectHostedCa(resolveNativeRuntimeSocketPath(this.directory), scope, handler);
  }

  health(): Promise<RuntimeHealth[]> {
    if (this.pendingHealth) return this.pendingHealth;
    this.pendingHealth = this.readWithDeadline<RuntimeHealth[]>("health", {}, "运行时健康检查超时").finally(() => {
      this.pendingHealth = undefined;
    });
    return this.pendingHealth;
  }

  async list(projectId?: string): Promise<UnifiedSessionSummary[]> {
    return this.readWithDeadline("list", projectId ? { projectId } : {}, "原生会话目录读取超时");
  }

  listWorkspaces(agentType: NativeAgentType, query: WorkspaceQuery = {}): Promise<WorkspacePage<AgentWorkspace>> {
    return this.request("listWorkspaces", { agentType, ...query });
  }

  importWorkspace(
    agentType: NativeAgentType,
    path: string,
    name?: string,
  ): Promise<ImportAgentWorkspaceResult> {
    return this.request("importWorkspace", { agentType, path, ...(name ? { name } : {}) });
  }

  listWorkspaceSessions(
    agentType: NativeAgentType,
    workspaceId: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    return this.request("listWorkspaceSessions", { agentType, workspaceId, ...query });
  }

  async refresh(projectId?: string): Promise<UnifiedSessionSummary[]> {
    return this.readWithDeadline("refresh", projectId ? { projectId } : {}, "原生会话目录刷新超时");
  }

  liveSessions(): Promise<{ sessions: UnifiedSessionSummary[]; agentTypes: AgentType[] }> {
    return this.readWithDeadline("liveSessions", {}, "原生会话活动读取超时");
  }

  async create(options: CreateRuntimeSessionOptions & { agentType: AgentType }): Promise<UnifiedSessionSummary> {
    return this.request("create", { ...options });
  }

  async fork(id: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    // A separate RPC verb makes old hosts reject a point instead of ignoring it.
    return point
      ? this.request("forkAt", { sessionId: id, point })
      : this.request("fork", { sessionId: id });
  }

  async delete(id: string): Promise<void> {
    await this.request("delete", { sessionId: id });
  }

  async get(id: string, query?: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
    return this.request("get", { sessionId: id, ...(query ?? {}) });
  }

  async recallSessionHistory(threadKey: string, recordId: string, input: unknown): Promise<unknown> {
    // A history tool belongs to an already running turn. A disconnected tool
    // must not start a separate Broker implicitly.
    return this.requestRaw("recallSessionHistory", { threadKey, recordId, input });
  }

  async getSummary(id: string): Promise<EngineThreadSessionSummary> {
    return this.request("getSummary", { sessionId: id });
  }

  async getQueryIndex(id: string): Promise<SessionQueryIndex> {
    return this.request("getQueryIndex", { sessionId: id });
  }

  async getSessionToolResult(
    id: string,
    ref: Pick<SessionToolResultRef, "turnId" | "itemId" | "revision">,
  ): Promise<SessionToolResultBody> {
    return this.request("getToolResult", { sessionId: id, ...ref });
  }

  async getSessionWatchPath(id: string): Promise<string | null> {
    return this.request("watchPath", { sessionId: id });
  }

  async startRun(
    id: string,
    input: string,
    images?: string[],
    controller: NativeRuntimeController = "web",
    runOverrides?: NativeRunOverrides,
  ): Promise<BrokerRunStart> {
    return this.request("startRun", {
      sessionId: id,
      input,
      images,
      controller,
      ...(runOverrides ? { runOverrides } : {}),
    });
  }

  async listModels(agentType: NativeAgentType): Promise<RuntimeModelInfo[]> {
    return this.request("listModels", { agentType });
  }

  async *run(
    id: string,
    input: string,
    images?: string[],
    _agentIds?: string[],
    _agentName?: string,
    controller: NativeRuntimeController = "desktop",
    runOverrides?: NativeRunOverrides,
  ): AsyncIterable<AgentEvent> {
    const started = await this.startRun(id, input, images, controller, runOverrides);
    yield {
      type: "run_admitted",
      _nativeRunId: started.runId,
      _nativeSequence: 0,
    } as unknown as AgentEvent;
    const queue = new AsyncEventQueue<AgentEvent>();
    const unsubscribe = await this.subscribe(id, 0, (event) => {
      if (event.runId !== started.runId) return;
      queue.push({
        ...event.event,
        _nativeRunId: event.runId,
        _nativeSequence: event.sequence,
      } as unknown as AgentEvent);
      if (isTerminalEvent(event.event)) queue.close();
    }, { afterRunId: started.runId, pinned: true, onDisconnect: () => {
      queue.push({ type: "error", code: "RUNTIME_UNAVAILABLE", message: eventDisconnect("AgentRoam").message });
      queue.close();
    } });
    try {
      for await (const event of queue) yield event;
    } finally {
      unsubscribe();
    }
  }

  async subscribe(
    id: string, afterSequence: number, listener: (event: BrokerRunEvent) => void,
    options?: { afterRunId?: string | null; onDisconnect?: () => void; pinned?: boolean },
  ): Promise<() => void> {
    const recovery = new RunEventRecovery("AgentRoam");
    let runId = options?.afterRunId;
    let sequence = afterSequence;
    let stop: (() => void) | undefined;
    let generation = 0;
    const close = () => { recovery.stop(); stop?.(); };
    const fail = () => {
      if (recovery.stopped) return;
      close();
      options?.onDisconnect?.();
    };
    const connect = async (signal?: AbortSignal) => {
      const current = ++generation;
      const unsubscribe = await this.subscribeSocket(id, runId, sequence, event => {
        if (current !== generation || recovery.stopped) return;
        if (event.runId !== runId) {
          if (options?.pinned) { fail(); return; }
          if (runId !== undefined) sequence = 0;
          runId = event.runId;
        }
        if (event.sequence <= sequence) return;
        sequence = event.sequence;
        recovery.progress();
        listener(event);
      }, () => {
        if (current === generation && !recovery.stopped) void recovery.restore(connect).catch(fail);
      }, signal, options?.pinned);
      if (recovery.stopped || signal?.aborted || current !== generation) unsubscribe();
      else stop = unsubscribe;
    };
    try { await connect(); }
    catch (error) {
      if (!isEventDisconnect(error)) throw error;
      await recovery.restore(connect);
    }
    return close;
  }

  private async subscribeSocket(
    id: string, afterRunId: string | null | undefined, afterSequence: number,
    listener: (event: BrokerRunEvent) => void, disconnected: () => void, signal?: AbortSignal, pinned?: boolean,
  ): Promise<() => void> {
    // Recovery must never start a new host or re-admit the original command.
    if (!signal) await this.ensureHost();
    const socket = await openBrokerSocket(resolveNativeRuntimeSocketPath(this.directory));
    const cancel = () => socket.destroy();
    if (signal?.aborted) { socket.destroy(); throw eventDisconnect("AgentRoam"); }
    signal?.addEventListener("abort", cancel, { once: true });
    const requestId = randomUUID();
    let settled = false;
    let clientClosed = false;
    let acknowledged = false;
    const ready = new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else { acknowledged = true; resolve(); }
      };
      onBrokerLine(socket, (line) => {
        try {
          const message = JSON.parse(line) as BrokerResponse | { type?: string; event?: BrokerRunEvent };
          if ("id" in message && message.id === requestId) {
            if (!message.ok) finish(toBrokerError(message.error));
            else if (pinned && message.result && typeof message.result === "object" && "runId" in message.result
              && message.result.runId !== afterRunId) {
              finish(new RuntimeSessionError("原任务的事件已不可用，未自动重发", "NATIVE_PROTOCOL_ERROR"));
            } else finish();
          } else if (acknowledged && "type" in message && message.type === "event" && message.event) {
            listener(message.event);
          }
        } catch {
          if (acknowledged) socket.destroy();
          else finish(new RuntimeSessionError("Malformed broker response", "NATIVE_PROTOCOL_ERROR"));
        }
      });
      socket.once("error", (error) => finish(error));
      socket.once("close", () => {
        if (!settled) finish(new RuntimeSessionError("Native runtime broker disconnected", "RUNTIME_UNAVAILABLE"));
        if (acknowledged && !clientClosed) disconnected();
      });
    });
    socket.write(`${JSON.stringify({ id: requestId, method: "subscribe", params: { sessionId: id, afterSequence, afterRunId } })}\n`);
    const timeout = setTimeout(cancel, 30_000);
    try { await ready; }
    catch (error) { socket.destroy(); throw error; }
    finally { clearTimeout(timeout); signal?.removeEventListener("abort", cancel); }
    return () => { clientClosed = true; socket.end(); };
  }

  async snapshot(id: string, afterSequence = 0): Promise<NativeRuntimeBrokerSnapshot> {
    return this.request("snapshot", { sessionId: id, afterSequence });
  }
  async bindTodoContext(id: string, context: RuntimeTodoContext): Promise<void> {
    await this.request("bindTodoContext", { sessionId: id, context });
  }

  async messageSnapshot(id: string, sourceMessageId: string, afterSequence = 0, queueItemId?: string): Promise<{
    item: import("@agent/core").SessionGoal | null; runId: string | null; runStatus: string | null; events: BrokerRunEvent[];
  }> {
    return this.request("messageSnapshot", { sessionId: id, sourceMessageId, afterSequence, queueItemId });
  }

  async getGoals(id: string, controller: NativeRuntimeController = "web", resume = true): Promise<SessionGoalState> {
    return this.request("getGoals", { sessionId: id, controller, resume });
  }

  async enqueueGoal(
    id: string,
    objective: string,
    sourceMessageId?: string,
    controller: NativeRuntimeController = "web",
  ): Promise<BrokerGoalEnqueueResult> {
    return this.request("enqueueGoal", { sessionId: id, objective, sourceMessageId, controller });
  }

  async updateGoal(id: string, goalId: string, objective: string): Promise<SessionGoalState> {
    return this.request("updateGoal", { sessionId: id, goalId, objective });
  }

  async enqueueMessage(
    id: string,
    input: BrokerQueuedMessageInput,
    controller: NativeRuntimeController = "web",
  ): Promise<BrokerGoalEnqueueResult> {
    return this.request("enqueueMessage", { sessionId: id, ...input, controller });
  }

  async reorderGoals(id: string, orderedIds: readonly string[]): Promise<SessionGoalState> {
    return this.request("reorderGoals", { sessionId: id, orderedIds: [...orderedIds] });
  }

  async reorderMessages(id: string, orderedIds: readonly string[]): Promise<SessionGoalState> {
    return this.request("reorderMessages", { sessionId: id, orderedIds: [...orderedIds] });
  }

  async updateMessage(
    id: string,
    messageId: string,
    content: string,
    messagePayload?: SessionMessagePayload,
  ): Promise<SessionGoalState> {
    return this.request("updateMessage", { sessionId: id, messageId, content, messagePayload });
  }

  async cancelMessage(id: string, messageId: string): Promise<SessionGoalState> {
    return this.request("cancelMessage", { sessionId: id, messageId });
  }

  async steerMessage(id: string, messageId: string, kind?: "goal"): Promise<BrokerMessageSteerResult> {
    return this.request("steerMessage", { sessionId: id, messageId, kind });
  }

  async cancelGoal(
    id: string,
    goalId: string,
    controller: NativeRuntimeController = "web",
  ): Promise<SessionGoalState> {
    return this.request("cancelGoal", { sessionId: id, goalId, controller });
  }

  async answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    return this.request("answer", { questionId, answer: answer.answer, selectedIndices: answer.selectedIndices });
  }

  async abort(id?: string, options: NativeRuntimeAbortOptions = {}): Promise<void> {
    await this.request("abort", { ...(id ? { sessionId: id } : {}), ...options });
  }

  async release(id: string): Promise<void> {
    await this.request("release", { sessionId: id });
  }

  async steer(id: string, input: string): Promise<boolean> {
    return this.request("steer", { sessionId: id, input });
  }

  async setPermissionMode(id: string, permissionMode: ToolPermissionMode): Promise<UnifiedSessionSummary> {
    return this.request("setPermissionMode", { sessionId: id, permissionMode });
  }

  async setNativeMode(id: string, preset: string): Promise<UnifiedSessionSummary> {
    return this.request("setNativeMode", { sessionId: id, preset });
  }

  async setNativePermissionPreset(id: string, preset: string): Promise<UnifiedSessionSummary> {
    return this.request("setNativePermissionPreset", { sessionId: id, preset });
  }

  async getNativeGoal(id: string): Promise<NativeSessionGoal | null> {
    return this.request("getNativeGoal", { sessionId: id });
  }

  getCodexComposerCatalog(cwd: string, fileQuery?: string): Promise<NativeComposerCatalog> {
    return this.request("getCodexComposerCatalog", { cwd, fileQuery });
  }

  requestComposerPrediction(id: string, turnId: string): Promise<string | null> {
    return this.request("requestComposerPrediction", { sessionId: id, turnId });
  }

  async listBackgroundJobs(id: string): Promise<RuntimeBackgroundJob[]> {
    return this.request("listBackgroundJobs", { sessionId: id });
  }

  async getBackgroundJobOutput(id: string, jobId: string): Promise<RuntimeBackgroundJobOutput> {
    return this.request("getBackgroundJobOutput", { sessionId: id, jobId });
  }

  async stopBackgroundJob(id: string, jobId: string): Promise<RuntimeBackgroundJobStopResult> {
    return this.request("stopBackgroundJob", { sessionId: id, jobId });
  }

  async mutateNativeGoal(id: string, mutation: NativeGoalMutation): Promise<NativeSessionGoal | null> {
    return this.request("mutateNativeGoal", { sessionId: id, mutation });
  }

  async handoff(id: string, controller: NativeRuntimeController): Promise<NativeRuntimeBrokerSnapshot> {
    return this.request("handoff", { sessionId: id, controller });
  }

  private async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    await this.ensureHost();
    return this.requestRaw<T>(method, params);
  }

  /** End this read even if the broker cannot process its own deadlines. */
  private readWithDeadline<T>(method: string, params: Record<string, unknown>, message: string): Promise<T> {
    const controller = new AbortController();
    const timeout = new RuntimeSessionError(message, "RUNTIME_UNAVAILABLE");
    const timer = setTimeout(() => controller.abort(timeout), 4_000);
    return new Promise<T>((resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(timeout), { once: true });
      // Other requests may still be waiting for this same host startup.
      this.ensureHost().then(() => {
        controller.signal.throwIfAborted();
        return this.requestRaw<T>(method, params, controller.signal);
      }).then(resolve, reject);
    }).finally(() => clearTimeout(timer));
  }

  private async ensureHost(): Promise<void> {
    if (this.ensurePromise) return this.ensurePromise;
    this.ensurePromise = (async () => {
      try {
        await this.requestRaw("ping", {});
        return;
      } catch {
        const factory = this.options.runtimeFactory;
        if (!factory && !this.options.startHost) throw new RuntimeSessionError("Native runtime broker is unavailable", "RUNTIME_UNAVAILABLE");
        const directory = this.directory;
        if (this.options.startHost) {
          // The detached starter checks stale sockets under its startup lock.
          // Never unlink a competing host's socket from an unlocked client.
          await this.options.startHost(directory);
          await this.requestRaw("ping", {});
          return;
        }
        const socketPath = resolveNativeRuntimeSocketPath(directory);
        if (isFilesystemSocket(socketPath) && existsSync(socketPath)) {
          try {
            await this.requestRaw("ping", {});
            return;
          } catch {
            // The path was not accepting connections twice, so it is a stale
            // Unix socket rather than a live broker owned by another surface.
            rmSync(socketPath, { force: true });
          }
        }
        const hosts = brokerHosts();
        let host = hosts.get(directory);
        if (!host) {
          host = new NativeRuntimeBrokerHost(directory, factory!, this.options.now);
          try {
            await host.start();
            hosts.set(directory, host);
          } catch (error) {
            await host.stop().catch(() => undefined);
            if (!isAddressInUse(error)) throw error;
          }
        }
        await this.requestRaw("ping", {});
      }
    })().finally(() => { this.ensurePromise = null; });
    return this.ensurePromise;
  }

  private async requestRaw<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const socket = await openBrokerSocket(resolveNativeRuntimeSocketPath(this.directory));
    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const started = performance.now();
      let settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
        if (error) reject(error);
        else resolve(value as T);
      };
      const onAbort = () => finish(signal?.reason);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      onBrokerLine(socket, (line) => {
        try {
          const response = JSON.parse(line) as BrokerResponse;
          if (response.id !== requestId) return;
          const elapsedMs = Math.round(performance.now() - started);
          if (elapsedMs >= 2_000 || socket.bytesRead >= 4 * 1024 * 1024) {
            console.warn("[native-runtime] slow or large broker reply", { method, elapsedMs, bytes: socket.bytesRead });
          }
          if (!response.ok) finish(toBrokerError(response.error));
          else finish(undefined, response.result as T);
        } catch {
          finish(new RuntimeSessionError("Malformed broker response", "NATIVE_PROTOCOL_ERROR"));
        }
      });
      socket.once("error", (error) => finish(error));
      socket.once("close", () => {
        if (!settled) finish(new RuntimeSessionError("Native runtime broker disconnected", "RUNTIME_UNAVAILABLE"));
      });
      socket.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
    });
  }
}

/** Adapter facade for a UnifiedSessionService that does not own native processes. */
export class BrokerRuntimeAdapter implements AgentRuntimeAdapter {
  constructor(
    readonly agentType: NativeAgentType,
    private readonly client: NativeRuntimeBrokerClient,
  ) {}

  async health(): Promise<RuntimeHealth> {
    const health = await this.client.health();
    return health.find((entry) => entry.agentType === this.agentType)
      ?? { agentType: this.agentType, available: false, label: this.agentType, error: "Native runtime is unavailable" };
  }

  async getCapabilities() {
    return (await this.health()).capabilities ?? {};
  }

  async discoverSessions(): Promise<UnifiedSessionSummary[]> {
    return (await this.client.list()).filter((session) => session.agentType === this.agentType);
  }

  listWorkspaces(query?: WorkspaceQuery): Promise<WorkspacePage<AgentWorkspace>> {
    return this.client.listWorkspaces(this.agentType, query);
  }

  importWorkspace(path: string, name?: string): Promise<ImportAgentWorkspaceResult> {
    return this.client.importWorkspace(this.agentType, path, name);
  }

  listWorkspaceSessions(
    workspaceId: string,
    query?: WorkspaceSessionQuery,
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    return this.client.listWorkspaceSessions(this.agentType, workspaceId, query);
  }

  getSession(nativeSessionId: string): Promise<UnifiedSessionDetail> {
    return this.client.get(encodeUnifiedSessionId(this.agentType, nativeSessionId));
  }

  getSessionToolResult(
    nativeSessionId: string,
    ref: Pick<SessionToolResultRef, "turnId" | "itemId" | "revision">,
  ): Promise<SessionToolResultBody> {
    return this.client.getSessionToolResult(encodeUnifiedSessionId(this.agentType, nativeSessionId), ref);
  }

  getSessionWatchPath(nativeSessionId: string): Promise<string | null> {
    return this.client.getSessionWatchPath(encodeUnifiedSessionId(this.agentType, nativeSessionId));
  }

  create(options: CreateRuntimeSessionOptions): Promise<UnifiedSessionSummary> {
    return this.client.create({ ...options, agentType: this.agentType });
  }

  fork(nativeSessionId: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    return this.client.fork(encodeUnifiedSessionId(this.agentType, nativeSessionId), point);
  }

  delete(nativeSessionId: string): Promise<void> {
    return this.client.delete(encodeUnifiedSessionId(this.agentType, nativeSessionId));
  }

  run(
    nativeSessionId: string,
    input: string,
    images?: string[],
    _agentIds?: string[],
    _agentName?: string,
    options?: RuntimeRunOptions,
  ): AsyncIterable<AgentEvent> {
    return this.client.run(
      encodeUnifiedSessionId(this.agentType, nativeSessionId),
      input,
      images,
      undefined,
      undefined,
      "desktop",
      runOverridesParam({ runOverrides: options }),
    );
  }

  listModels(): Promise<RuntimeModelInfo[]> {
    return this.client.listModels(this.agentType);
  }

  steer(nativeSessionId: string, input: string): Promise<boolean> {
    return this.client.steer(encodeUnifiedSessionId(this.agentType, nativeSessionId), input);
  }

  abort(nativeSessionId: string): Promise<void> {
    return this.client.abort(encodeUnifiedSessionId(this.agentType, nativeSessionId));
  }

  release(nativeSessionId: string): Promise<void> {
    return this.client.release(encodeUnifiedSessionId(this.agentType, nativeSessionId));
  }

  answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    return this.client.answerQuestion(questionId, answer);
  }
}

export function createNativeRuntimeBrokerClient(options: NativeRuntimeBrokerOptions = {}): NativeRuntimeBrokerClient {
  return new NativeRuntimeBrokerClient(options);
}

/**
 * Builds the direct runtime only for the process which successfully becomes
 * broker host. Every other process receives the broker adapter facade above.
 */
export function createNativeRuntimeBrokerHostRuntime(
  codexExecutable?: string,
  callbacks?: Partial<NativeRuntimeBrokerCallbacks>,
  opencodeExecutable?: string,
): UnifiedSessionService {
  const codexClient = new CodexAppServerClient({ executable: codexExecutable || "codex" });
  const sessionCatalog = callbacks?.codexSessionCatalogRepository
    ? new CodexSessionDiskCatalog({
        sessionRoot: join(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), "sessions"),
        readerVersion: "0.153.0",
        repository: callbacks.codexSessionCatalogRepository,
      })
    : undefined;
  const codexAdapter = new CodexRuntimeAdapter({
    client: codexClient,
    codexExecutable: codexExecutable || "codex",
    onApprovalResolved: callbacks?.onApprovalResolved,
    threadHandoffs: callbacks?.threadHandoffs,
    sessionCatalog,
    onSessionCatalogChanged: () => service.invalidateSessionCatalog("codex"),
  });
  const opencodeServer = new OpenCodeServerClient({
    executable: opencodeExecutable || "opencode",
    unavailableError: process.env.AGENT_OPENCODE_RUNTIME_ERROR,
  });
  const service = new UnifiedSessionService([
    new CaRuntimeAdapter(undefined, callbacks?.hostedCa),
    codexAdapter,
    new ClaudeRuntimeAdapter({ steeringIds: callbacks?.claudeSteeringIds }),
    new DeepSeekHarnessRuntimeAdapter(),
    new QoderRuntimeAdapter(),
    new ZCodeRuntimeAdapter(),
    new WorkBuddyRuntimeAdapter(),
    new CopilotRuntimeAdapter(),
    new AcpCliRuntimeAdapter("grok"),
    new AcpCliRuntimeAdapter("agy"),
    new OpenCodeRuntimeAdapter({
      server: opencodeServer,
      executable: opencodeExecutable || "opencode",
      unavailableError: process.env.AGENT_OPENCODE_RUNTIME_ERROR,
      onApprovalResolved: callbacks?.onApprovalResolved,
    }),
  ], () => Promise.resolve([]), callbacks?.importedWorkspaceRepository);
  return service;
}

function brokerHosts(): Map<string, NativeRuntimeBrokerHost> {
  const globalWithHosts = globalThis as typeof globalThis & {
    __agentroamNativeRuntimeBrokerHosts?: Map<string, NativeRuntimeBrokerHost>;
  };
  if (!globalWithHosts.__agentroamNativeRuntimeBrokerHosts) {
    globalWithHosts.__agentroamNativeRuntimeBrokerHosts = new Map();
  }
  return globalWithHosts.__agentroamNativeRuntimeBrokerHosts;
}
