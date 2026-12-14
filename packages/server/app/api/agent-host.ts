import { BOT_RUNTIME_MARKER, BotConversationEngine } from "../../lib/bot-conversation-engine";
import { getNativeRuntimeService } from "../../lib/native-runtime-service";
import { sharedCron } from "../../lib/shared-cron";
import { customerTodoTools } from "../../lib/todo/customer-todo-tools";
import { commitCustomerNotification } from "../../lib/notifications/customer-notifications";
import { sharedSettings, type SharedSettings } from "../../lib/shared-settings";
import { configureSharedRun, effectiveCapabilityPolicy, type SharedRunOptions } from "../../lib/shared-run-config";
import { businessCatalog } from "../../lib/business-catalog";
import { registerCustomerComputerSkill, registerCustomerComputerTool } from "../../lib/computer-use";
import { COMPUTER_USE_SKILL_NAME } from "@agent/computer-use";
import { personalAgentBotForSession, personalAgentComputerEnabled, readPersonalAgentProfile } from "../../lib/personal-agent-store";
import { isPersonalAgentSessionId } from "../../../shared/src/contracts/personal-agent";
import { personalAgentInstructions, personalAgentTools } from "../../lib/personal-agent-tools";
import { SubAgentDispatcher } from "@agent/native-runtime";
import { assertCustomerEngineThreadRunnable, getEngineSwitchRepository } from "../../lib/engine-switch/state";
import {
  EngineSwitchDelivery,
  HarnessServiceClient,
  HostPathPolicy,
  SQLiteSessionStore,
  type TodoItem,
  type CronTask,
  type IAgentLoop,
  type AgentEvent,
  type Session,
  getDatabase,
  SQLiteProjectStore,
  SQLiteRemoteToolStore,
  type RemoteToolRegistration,
  type Message,
  type MessageAttachment,
  type ITool,
  TOOL_APPROVAL_OPTIONS,
  toolApprovalDecisionFromAnswer,
  type ToolPermissionMode,
  GOAL_MESSAGE_NAME,
  estimateTextTokens,
  mergeReasoningSummaryDelta,
  createRunResult,
  normalizeTokenUsage,
  sharedDesktopControl,
  type RunResult,
  type RunTerminalEvent,
} from "@agent/core";
import {
  ToolPermissionGate,
  createSessionPermissionGate,
  newSessionMetadata,
  setSessionPermissionMode as applySessionPermissionMode,
  CaRunPlan,
  AskUserTool,
  TodoAddTool,
  TodoUpdateTool,
  TodoListTool,
  DispatchAgentTool,
  SpawnAgentTool,
  WaitAgentTool,
  CronCreateTool,
  CronDeleteTool,
  CronListTool,
  type AskUserRequest,
  type AskUserResponse,
} from "ca-agent/host";
import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { getAgentWorkingDirectory, getServerBaseDir } from "../../lib/server-data-dir";
import { projectPickerDirectory } from "../../lib/project-picker-directory.mjs";
import { serverLogger } from "../../lib/global-logger";
import { resolvedSessionQuestions, sessionQuestionMessage } from "../../lib/session-history-source";

const IMAGE_FILE_EXTENSIONS: Record<string, string> = {
  jpeg: "jpg",
  png: "png",
  gif: "gif",
  webp: "webp",
};

function sentImagePresentation(images?: readonly string[]): Message["presentation"] | undefined {
  const attachments: MessageAttachment[] = [];
  for (const [index, dataUrl] of (images ?? []).entries()) {
    const match = /^data:image\/(jpeg|png|gif|webp);base64,/i.exec(dataUrl);
    if (!match) continue;
    attachments.push({
      type: "image",
      name: `image-${index + 1}.${IMAGE_FILE_EXTENSIONS[match[1].toLowerCase()]}`,
      dataUrl,
    });
  }
  return attachments.length > 0 ? { attachments } : undefined;
}

export class ProjectWorkingDirectoryError extends Error {
  constructor(
    message: string,
    readonly code: "PROJECT_NOT_FOUND" | "PROJECT_PATH_REQUIRED" | "PROJECT_PATH_INVALID",
    readonly status: 400 | 404,
  ) {
    super(message);
    this.name = "ProjectWorkingDirectoryError";
  }
}

const ACTIVE_RUN_METADATA_KEY = "customerAgentActiveRun";

interface CustomerAgentRunMarker {
  source?: "user" | "goal";
  runId: string;
  eventStart: number;
  startedAt: string;
  /** Index of the owning user message, retained across sequential agents. */
  messageStart?: number;
  /** First message belonging to the current sequential agent's projection. */
  fragmentMessageStart?: number;
}

interface ActiveCustomerAgentRun {
  runId: string;
  source: "user" | "goal";
  agent: IAgentLoop | null;
  aborted?: boolean;
  abortChildren?: () => void;
}

/** 一轮 run 的累计信息，run 结束后交给目标模式空闲钩子核算。 */
interface RunStats {
  failed: boolean;
  usageLimited: boolean;
  responseText: string;
  toolResultText: string;
}

/** 目标模式空闲钩子：run 结束（无论成败）后触发，用于续跑决策与用量核算。 */
export interface RunSettledInfo {
  sessionId: string;
  failed: boolean;
  usageLimited: boolean;
  durationMs: number;
  /** 本轮新增 token 估算（输入 + 回复 + 工具结果）。 */
  newTokens: number;
}

export type ThreadGoalToolsProvider = (sessionId: string) => ITool[];

export class CustomerAgentRunConflictError extends Error {
  readonly code = "SESSION_ALREADY_RUNNING";

  constructor(readonly sessionId: string) {
    super(`Customer Agent session is already running: ${sessionId}`);
    this.name = "CustomerAgentRunConflictError";
  }
}

function readRunMarker(metadata: Record<string, unknown>): CustomerAgentRunMarker | null {
  const value = metadata[ACTIVE_RUN_METADATA_KEY];
  if (!value || typeof value !== "object") return null;
  const marker = value as Partial<CustomerAgentRunMarker>;
  return typeof marker.runId === "string"
    && Number.isSafeInteger(marker.eventStart)
    && (marker.eventStart ?? -1) >= 0
    && typeof marker.startedAt === "string"
    ? marker as CustomerAgentRunMarker
    : null;
}

function errorCode(error: unknown): { code?: string } {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? { code: error.code }
    : {};
}

/** Singleton agent host shared across API routes */
class AgentHost {
  private readonly harness = new HarnessServiceClient({ owner: "server" });
  private readonly baseDir = getServerBaseDir();
  private readonly workingDirectory = getAgentWorkingDirectory();
  private catalogPlan: CaRunPlan | null = null;
  private runPlanOverride: CaRunPlan | null = null;
  private readonly sessionStore = new SQLiteSessionStore(this.baseDir, commitCustomerNotification);
  private readonly projectStore = new SQLiteProjectStore(this.baseDir);
  private readonly remoteToolStore = new SQLiteRemoteToolStore(getDatabase(this.baseDir).db);
  private readonly defaultRemoteToolsProjectId = process.env.AGENT_PROJECT_ID ?? "default";
  private readonly activeRuns = new Map<string, ActiveCustomerAgentRun>();
  private subscribers = new Map<string, Set<(event: AgentEvent, id: number) => void>>();
  private globalEventObserver: ((sessionId: string, event: AgentEvent, context: { runId?: string; source: "user" | "goal" }) => void) | null = null;
  private readonly externalRunIds = new Map<string, string>();
  /** events of the current run per session — replayed to late/reconnecting subscribers */
  private recentEvents = new Map<string, { id: number; event: AgentEvent }[]>();
  private eventCounters = new Map<string, number>();
  private manuallyStopped = new Set<string>();
  private pendingQuestions = new Map<
    string,
    {
      resolve: (response: AskUserResponse) => void;
      reject: (err: Error) => void;
      sessionId: string;
    }
  >();
  private readonly toolPermissionGate: ToolPermissionGate;
  /** 目标模式空闲钩子，由 lib/thread-goal-service 注册（依赖倒置，避免循环导入）。 */
  onRunSettled: ((info: RunSettledInfo) => void) | null = null;
  /** 目标模式模型工具提供者，由 lib/thread-goal-service 注册。 */
  threadGoalToolsProvider: ThreadGoalToolsProvider | null = null;

  constructor() {
    this.toolPermissionGate = createSessionPermissionGate({
      sessionStore: this.sessionStore,
      requestApproval: async (request) => {
        const response = await this.harness.withUserWait(request.sessionId, () => this.createQuestion({
          question: `Customer Agent 请求权限\n${request.summary}\n原因：${request.reason}`,
          options: [...TOOL_APPROVAL_OPTIONS],
          toolCallId: "",
        }, request.sessionId));
        return toolApprovalDecisionFromAnswer(response.answer, response.selectedIndices);
      },
    });
    // Configure model from environment variables
    const apiKey = process.env.AGENT_API_KEY;
    const provider = (process.env.AGENT_MODEL_PROVIDER || "openai") as
      | "anthropic" | "openai" | "deepseek" | "aihub";
    const modelId = process.env.AGENT_MODEL_ID || "gpt-4o";
    const baseUrl = process.env.AGENT_BASE_URL || undefined;

    const builder = new CaRunPlan().withDiagnosticObserver((sessionId, observation) => this.harness.observe(sessionId, observation))
      .withSessionStore(this.sessionStore)
      .withWorkingDirectory(this.workingDirectory)
      .withToolPermissionGate(this.toolPermissionGate);
    builder.withRemoteToolStore(this.remoteToolStore, this.defaultRemoteToolsProjectId);
    // aihub 模型来源（桌面 AI Hub 网页模型）不需要 apiKey
    if (apiKey || provider === "aihub") {
      builder.withModel(provider, { apiKey: apiKey ?? "", modelId, baseUrl });
    }
    this.catalogPlan = builder;
    this.harness.setModel({ provider, modelId, apiKey: apiKey ?? "", baseUrl });
    if (process.env.NEXT_PHASE !== "phase-production-build") {
      void this.harness.start();
      sharedCron();
    }
  }

  getRunPlan(): CaRunPlan {
    if (!this.catalogPlan) {
      this.catalogPlan = new CaRunPlan().withDiagnosticObserver((sessionId, observation) => this.harness.observe(sessionId, observation)).withToolPermissionGate(this.toolPermissionGate);
    }
    return this.catalogPlan;
  }

  setRunPlan(builder: CaRunPlan): void {
    this.runPlanOverride = builder;
    builder.withDiagnosticObserver((sessionId, observation) => this.harness.observe(sessionId, observation));
    builder.withRemoteToolStore(this.remoteToolStore, this.defaultRemoteToolsProjectId);
    builder.withWorkingDirectory(this.workingDirectory);
    builder.withToolPermissionGate(this.toolPermissionGate);
    this.catalogPlan = builder;
  }

  getSessionStore() {
    return this.sessionStore;
  }

  isSessionRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  hasActiveRun(): boolean {
    return this.activeRuns.size > 0;
  }

  getRecoverableRun(session: Session): {
    runId: string;
    eventStart: number;
    eventId: number;
    running: boolean;
  } | null {
    const marker = readRunMarker(session.metadata);
    if (!marker) return null;
    const active = this.activeRuns.get(session.id);
    return {
      runId: marker.runId,
      eventStart: marker.eventStart,
      eventId: active?.runId === marker.runId
        ? Math.max(
            this.getLatestEventId(session.id),
            session.events.length - marker.eventStart,
          )
        : Math.max(0, session.events.length - marker.eventStart),
      running: active?.runId === marker.runId,
    };
  }

  getProjectStore() {
    return this.projectStore;
  }

  async resolveProjectWorkingDirectory(projectId?: string, requirePath = false, defaultDirectory = sharedSettings().read().workingDirectory || this.workingDirectory): Promise<string> {
    if (!projectId) return defaultDirectory;
    const project = await this.projectStore.get(projectId);
    if (!project) {
      throw new ProjectWorkingDirectoryError("项目不存在", "PROJECT_NOT_FOUND", 404);
    }
    if (!project.description?.trim()) {
      if (!requirePath) return defaultDirectory;
      throw new ProjectWorkingDirectoryError("该项目没有宿主机目录", "PROJECT_PATH_REQUIRED", 400);
    }
    try {
      return this.validateSessionWorkingDirectory(project.description);
    } catch (error) {
      throw new ProjectWorkingDirectoryError(
        error instanceof Error ? error.message : "项目目录不可用",
        "PROJECT_PATH_INVALID",
        400,
      );
    }
  }

  private validateSessionWorkingDirectory(directory: string): string {
    const configuredRoots = (process.env.AGENT_WEB_ROOTS?.trim() || homedir()).split(delimiter);
    const policy = new HostPathPolicy([...configuredRoots, projectPickerDirectory(getServerBaseDir())]);
    return policy.assertDirectory(directory);
  }

  async resolveSessionWorkingDirectory(session: Pick<Session, "projectId" | "metadata">, defaultDirectory?: string): Promise<string> {
    const directory = session.metadata.engineSwitchWorkingDirectory;
    return typeof directory === "string"
      ? this.validateSessionWorkingDirectory(directory)
      : this.resolveProjectWorkingDirectory(session.projectId, false, defaultDirectory);
  }

  /** Active model info for display (never exposes the key). */
  getHarnessStatus() { return this.harness.status; }

  getModelConfig() {
    const settings = sharedSettings().read();
    return { provider: settings.modelProvider, modelId: settings.modelId, baseUrl: settings.baseUrl };
  }

  getWebAppBuildId() {
    return (globalThis as typeof globalThis & { __webAppBuildId?: string }).__webAppBuildId ?? "";
  }

  registerRemoteTools(projectId: string, tools: RemoteToolRegistration[]) {
    return this.remoteToolStore.upsertTools(projectId, tools);
  }

  getRemoteToolStore() {
    return this.remoteToolStore;
  }

  async createSession(title: string, projectId = "", switchDirectory?: string): Promise<Session> {
    const now = new Date().toISOString();
    const cwd = switchDirectory ? this.validateSessionWorkingDirectory(switchDirectory) : undefined;

    if (projectId) {
      const project = await this.projectStore.get(projectId);
      if (!project) {
        await this.projectStore.create({
          id: projectId,
          name: projectId,
          description: "",
          created: now,
          updated: now,
        });
      }
    }

    return this.sessionStore.create({
      id: crypto.randomUUID(),
      projectId,
      title,
      status: "idle",
      messages: [],
      events: [],
      created: now,
      updated: now,
      metadata: { ...newSessionMetadata(title), ...(cwd ? { engineSwitchWorkingDirectory: cwd } : {}) },
    });
  }

  async setSessionPermissionMode(sessionId: string, mode: ToolPermissionMode): Promise<Session> {
    return applySessionPermissionMode(this.sessionStore, this.toolPermissionGate, sessionId, mode);
  }

  getLatestEventId(sessionId: string): number {
    return this.eventCounters.get(sessionId) ?? 0;
  }

  isManuallyStopped(session: Session): boolean {
    return this.manuallyStopped.has(session.id) || typeof session.metadata.supervisionStoppedAt === "string";
  }
  pendingQuestionIds(sessionId: string): Set<string> {
    const ids = new Set([...this.pendingQuestions].filter(([, pending]) => pending.sessionId === sessionId).map(([id]) => id));
    const active = this.activeRuns.get(sessionId)?.agent;
    if (active instanceof BotConversationEngine) for (const id of active.pendingQuestions) ids.add(id);
    return ids;
  }
  recentSessionEvents(sessionId: string): AgentEvent[] {
    return (this.recentEvents.get(sessionId) ?? []).slice(-100).map(entry => entry.event);
  }

  subscribe(sessionId: string, fn: (event: AgentEvent, id: number) => void, lastEventId = -1): () => void {
    // Replay buffered events the subscriber missed (late attach after the run
    // already failed, or EventSource auto-reconnect mid-run). Subscribers pass
    // the last SSE id they saw; only newer buffered events are flushed.
    const buffer = this.recentEvents.get(sessionId) ?? [];
    let deliveredEventId = lastEventId;
    for (const entry of buffer) {
      if (entry.id <= deliveredEventId) continue;
      try {
        fn(entry.event, entry.id);
        deliveredEventId = entry.id;
      } catch { /* ignore */ }
    }
    const subscriber = (event: AgentEvent, id: number) => {
      if (id <= deliveredEventId) return;
      try {
        fn(event, id);
        deliveredEventId = id;
      } catch { /* ignore */ }
    };
    const subscribers = this.subscribers.get(sessionId) ?? new Set<(event: AgentEvent, id: number) => void>();
    subscribers.add(subscriber);
    this.subscribers.set(sessionId, subscribers);
    return () => {
      subscribers.delete(subscriber);
      if (subscribers.size === 0) this.subscribers.delete(sessionId);
    };
  }

  /**
   * Process-wide observer over every emitted event (customer-agent and native
   * republishes alike) — used by cross-cutting services such as Web Push that
   * must observe runs even when no SSE client is attached. Observer errors are
   * swallowed: notification delivery must never break the event bus.
   */
  setGlobalEventObserver(observer: ((sessionId: string, event: AgentEvent, context: { runId?: string; source: "user" | "goal" }) => void) | null): void {
    this.globalEventObserver = observer;
  }

  private emit(sessionId: string, event: AgentEvent): void {
    const id = (this.eventCounters.get(sessionId) ?? 0) + 1;
    this.eventCounters.set(sessionId, id);
    const buffer = this.recentEvents.get(sessionId);
    if (buffer) {
      buffer.push({ id, event });
      if (buffer.length > 500) buffer.splice(0, buffer.length - 500);
    }
    for (const fn of this.subscribers.get(sessionId) ?? []) {
      try { fn(event, id); } catch { /* ignore */ }
    }
    const activeRun = this.activeRuns.get(sessionId);
    const runId = activeRun?.runId
      ?? ((event as AgentEvent & { _nativeRunId?: string })._nativeRunId || this.externalRunIds.get(sessionId));
    try { this.globalEventObserver?.(sessionId, event, { runId, source: activeRun?.source ?? "user" }); } catch { /* ignore */ }
  }

  /**
   * Push an event from an external native runtime (Codex / Claude Code) into
   * the SSE bus. Native history stays in the runtime's own storage — nothing
   * is persisted to SQLite here.
   */
  publishExternal(sessionId: string, event: AgentEvent): void {
    const externalRunId = (event as AgentEvent & { _nativeRunId?: string })._nativeRunId;
    if (externalRunId) this.externalRunIds.set(sessionId, externalRunId);
    this.emit(sessionId, event);
    if (event.type === "done" || event.type === "error" || event.type === "turn_aborted") {
      this.externalRunIds.delete(sessionId);
    }
  }

  /** Restart the event sequence for a native session before a new run. */
  resetExternalStream(sessionId: string): void {
    this.eventCounters.set(sessionId, 0);
    this.recentEvents.set(sessionId, []);
  }

  private projectMessagesFromEvents(events: AgentEvent[]): Message[] {
    const messages: Message[] = [];
    let streamingAssistant: Message | null = null;
    const toolCallNames = new Map<string, string>();
    const questionResolutions = resolvedSessionQuestions(events);
    let runResult: RunResult | undefined;
    const ephemeralSkillCallIds = new Set(events.flatMap((event) =>
      event.type === "tool_result" && event.result.metadata?.ephemeralSkillContext === true
        ? [event.result.toolCallId]
        : [],
    ));

    for (const event of events) {
      if (event.type === "reasoning_summary_delta") {
        if (!streamingAssistant) {
          streamingAssistant = { role: "assistant", content: "" };
          messages.push(streamingAssistant);
        }
        streamingAssistant.presentation = {
          ...streamingAssistant.presentation,
          reasoning: mergeReasoningSummaryDelta(streamingAssistant.presentation?.reasoning, event),
        };
        continue;
      }

      if (event.type === "text_chunk") {
        if (!streamingAssistant) {
          streamingAssistant = { role: "assistant", content: "" };
          messages.push(streamingAssistant);
        }
        streamingAssistant.content += event.text;
        continue;
      }

      if (event.type === "tool_call") {
        toolCallNames.set(event.toolCall.id, event.toolCall.name);
        if (ephemeralSkillCallIds.has(event.toolCall.id)) continue;
        if (streamingAssistant && !streamingAssistant.toolCalls) {
          streamingAssistant.toolCalls = [event.toolCall];
        } else {
          messages.push({ role: "assistant", content: "", toolCalls: [event.toolCall] });
        }
        streamingAssistant = null;
        continue;
      }

      if (event.type === "tool_result") {
        if (event.result.metadata?.ephemeralSkillContext === true) continue;
        messages.push({
          role: "tool",
          content: event.result.content,
          toolCallId: event.result.toolCallId,
          name: toolCallNames.get(event.result.toolCallId),
          ...(event.result.isError ? { isError: true } : {}),
        });
        continue;
      }

      if (event.type === "ask_user") {
        messages.push(sessionQuestionMessage(event, questionResolutions.get(event.questionId) ?? "cancelled"));
        streamingAssistant = null;
        continue;
      }

      if (event.type === "done" || event.type === "error" || event.type === "turn_aborted") {
        runResult ??= event.result;
      }

      if (event.type === "done") {
        const completionDurationMs = typeof event.durationMs === "number"
          && Number.isFinite(event.durationMs)
          && event.durationMs >= 0
          ? event.durationMs
          : undefined;
        if (streamingAssistant) {
          streamingAssistant.content = event.finalText || streamingAssistant.content;
          if (completionDurationMs !== undefined) {
            streamingAssistant.presentation = {
              ...streamingAssistant.presentation,
              completionDurationMs,
            };
          }
        } else if (event.finalText?.trim()) {
          messages.push({
            role: "assistant",
            content: event.finalText,
            ...(completionDurationMs === undefined
              ? {}
              : { presentation: { completionDurationMs } }),
          });
        }
        streamingAssistant = null;
      }
    }

    if (runResult) {
      const target = [...messages].reverse().find((message) => message.role === "assistant"
        && message.content.trim() && !message.toolCalls?.length && message.presentation?.agentMessagePhase !== "commentary");
      if (target) target.presentation = { ...target.presentation, runResult };
    }
    return messages;
  }

  private decorateTerminal(
    event: RunTerminalEvent,
    marker: CustomerAgentRunMarker,
    options: { cancelled?: boolean; partialUsage?: boolean; result?: RunResult } = {},
  ): RunTerminalEvent {
    const reportedUsage = normalizeTokenUsage(event.usage ?? event.result?.usage);
    const usage = reportedUsage && options.partialUsage ? { ...reportedUsage, coverage: "partial" as const } : reportedUsage;
    const result = options.result ?? createRunResult({ ...event, usage }, {
      runId: marker.runId,
      durationMs: Math.max(0, Date.now() - Date.parse(marker.startedAt)),
      cancelled: options.cancelled,
    });
    return { ...event, durationMs: result.durationMs, usage: result.usage, result };
  }

  startRun(input: string, sessionId: string, images?: string[], options: SharedRunOptions = {}): {
    runId: string;
    completion: Promise<void>;
  } {
    if (this.activeRuns.has(sessionId)) {
      throw new CustomerAgentRunConflictError(sessionId);
    }
    if (!isPersonalAgentSessionId(sessionId)) assertCustomerEngineThreadRunnable(sessionId);

    const runId = crypto.randomUUID();
    this.activeRuns.set(sessionId, { runId, source: options.source === "goal" ? "goal" : "user", agent: null });
    const runStartedAt = performance.now();
    const runStats: RunStats = { failed: false, usageLimited: false, responseText: "", toolResultText: "" };
    const execution = this.executeRun(input, sessionId, runId, images, sharedSettings().read(), options, runStats).catch(async (error) => {
      // Setup failures outside the agent iterator must settle the admitted turn too.
      const session = await this.sessionStore.get(sessionId);
      const marker = session && readRunMarker(session.metadata);
      if (marker?.runId === runId) {
        const event = this.decorateTerminal({
          type: "error",
          message: error instanceof Error ? error.message : "Agent run failed",
          ...errorCode(error),
        }, marker, { cancelled: this.activeRuns.get(sessionId)?.aborted });
        await this.sessionStore.addEvent(sessionId, event);
        await this.commitRun(sessionId, marker, event.result?.status === "cancelled" ? "aborted" : "failed");
        this.emit(sessionId, event);
      }
      throw error;
    });
    // 先挂 catch（先于 finally 触发），让钩子能看到失败；completion 仍保持原有拒绝语义。
    void execution.catch(() => { runStats.failed = !this.activeRuns.get(sessionId)?.aborted; });
    const completion = execution.finally(() => {
      sharedDesktopControl().endRun(runId);
      if (this.activeRuns.get(sessionId)?.runId === runId) {
        this.activeRuns.delete(sessionId);
      }
      // 空闲钩子：目标模式在这里决定是否自动续跑（activeRuns 已清理，续跑可准入）。
      if (this.onRunSettled) {
        const newTokens = estimateTextTokens(`${input}${runStats.responseText}${runStats.toolResultText}`);
        try {
          this.onRunSettled({
            sessionId,
            failed: runStats.failed,
            usageLimited: runStats.usageLimited,
            durationMs: Math.max(0, Math.round(performance.now() - runStartedAt)),
            newTokens,
          });
        } catch { /* 目标续跑不能影响 run 收尾 */ }
      }
    });
    return { runId, completion };
  }

  async run(input: string, sessionId: string, images?: string[]): Promise<void> {
    await this.startRun(input, sessionId, images).completion;
  }

  private async executeRun(
    input: string,
    sessionId: string,
    runId: string,
    images: string[] | undefined,
    settings: SharedSettings,
    options: SharedRunOptions,
    runStats: RunStats,
  ): Promise<void> {
    const goalSource = options.source === "goal";
    let session = await this.sessionStore.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const personalBotId = isPersonalAgentSessionId(sessionId) ? personalAgentBotForSession(sessionId) : null;
    const staleMarker = readRunMarker(session.metadata);
    if (staleMarker && staleMarker.runId !== runId) {
      const terminal = session.events.slice(staleMarker.eventStart).find((event) =>
        (event.type === "done" || event.type === "error" || event.type === "turn_aborted") && event.result,
      );
      if (!terminal) {
        await this.sessionStore.addEvent(sessionId, this.decorateTerminal({
          type: "error",
          code: "RUNTIME_INTERRUPTED",
          message: "Customer Agent runtime restarted; this turn was interrupted.",
        }, staleMarker));
      }
      await this.commitRun(sessionId, staleMarker, "failed");
      session = await this.sessionStore.get(sessionId);
      if (!session) throw new Error(`Session not found: ${sessionId}`);
    }
    if (!goalSource) await this.sessionStore.consumePendingAutoTitle(sessionId, input);
    session = await this.sessionStore.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    let marker: CustomerAgentRunMarker = {
      source: goalSource ? "goal" : "user",
      runId,
      eventStart: session.events.length,
      messageStart: session.messages.length,
      startedAt: new Date().toISOString(),
    };
    const presentation = sentImagePresentation(images);
    await this.appendMessagesAndUpdate(sessionId, [{
      role: "user",
      content: input,
      ...(goalSource ? { name: GOAL_MESSAGE_NAME } : {}),
      ...(presentation ? { presentation } : {}),
    }], {
      status: "active",
      metadata: { ...session.metadata, supervisionStoppedAt: undefined, [ACTIVE_RUN_METADATA_KEY]: marker },
    });
    const engineDelivery = personalBotId ? undefined
      : new EngineSwitchDelivery(getEngineSwitchRepository()).prepare(sessionId, input, images);
    this.manuallyStopped.delete(sessionId);
    const personal = personalBotId ? readPersonalAgentProfile(personalBotId) : null;
    const nativeBotEngine = personal?.conversationEngine && personal.conversationEngine !== "customer-agent"
      ? personal.conversationEngine : undefined;
    if (personal && !nativeBotEngine && session.metadata[BOT_RUNTIME_MARKER]) {
      const stored = await this.sessionStore.get(sessionId);
      if (stored) await this.sessionStore.update(sessionId, { metadata: { ...stored.metadata, [BOT_RUNTIME_MARKER]: undefined } });
    }
    const personalTools = personal && !nativeBotEngine ? personalAgentTools(runId, sessionId, request => this.createQuestion(request, sessionId), {
      start: (task, targetSessionId) => this.startRun(task, targetSessionId, undefined, {
        profileId: readPersonalAgentProfile(personalAgentBotForSession(targetSessionId)).modelProfileId,
      }),
      phase: targetSessionId => this.pendingQuestionIds(targetSessionId).size ? "waiting_for_human"
        : this.isSessionRunning(targetSessionId) ? "running" : "idle",
    }) : [];
    const computerEnabled = !personal || personalAgentComputerEnabled(personal);
    const allowedPersonalTools = personal ? [
      "ask_user", "skill_load", "skill_discover", ...personalTools.map(tool => tool.name), ...(computerEnabled ? ["computer"] : []),
    ] : [];
    if (personal) options = {
      profileId: options.profileId,
      agentIds: [],
      enabledTools: allowedPersonalTools,
      enabledSkills: settings.enabledSkills === undefined ? undefined : [
        ...settings.enabledSkills.filter(name => name !== COMPUTER_USE_SKILL_NAME),
        ...(computerEnabled ? [COMPUTER_USE_SKILL_NAME] : []),
      ],
      skillsProjectDir: settings.workingDirectory,
      memoryEnabled: false,
      instructions: personalAgentInstructions(personal, personalTools.some(tool => tool.name === "personal_agent_delegate")),
    };
    const runWorkingDirectory = personalBotId ? join(this.baseDir, ".agent-data", "personal-agent", personalBotId)
      : await this.resolveSessionWorkingDirectory(session, settings.workingDirectory || this.workingDirectory);
    if (personal) await mkdir(runWorkingDirectory, { recursive: true });
    // Replace the replay window for this run, but keep SSE ids monotonic so a
    // subscriber opened before admission does not reject the new run as stale.
    this.recentEvents.set(sessionId, []);
    const runProjectId = session?.projectId || this.defaultRemoteToolsProjectId;
    const catalog = businessCatalog();
    const emitChild = (event: AgentEvent, id = sessionId) => {
      void this.sessionStore.addEvent(id, event).catch((error) => console.error("Child event persistence failed", error));
      this.emit(id, event);
    };
    const parentDefinitionId = options.agentIds === undefined
      ? settings.activeAgentIds[0]
      : options.agentIds[0];
    const parentDefinition = parentDefinitionId
      ? await catalog.agents.get(parentDefinitionId)
      : null;
    const dynamicTeam = options.dynamicTeam ? {
      maxWorkers: options.dynamicTeam.maxWorkers,
      maxParallel: options.dynamicTeam.maxParallel,
      workerTimeoutMs: options.dynamicTeam.workerTimeoutSeconds * 1_000,
      runId,
      profileId: options.profileId || parentDefinition?.capabilities.profileId || undefined,
      enabledTools: effectiveCapabilityPolicy(
        parentDefinition?.capabilities.enabledTools,
        options.enabledTools,
      )?.filter((name) => !["spawn_agent", "dispatch_agent", "wait_agent"].includes(name)),
      enabledSkills: effectiveCapabilityPolicy(
        parentDefinition?.capabilities.enabledSkills,
        options.enabledSkills,
      ),
      enabledMCPServers: effectiveCapabilityPolicy(
        parentDefinition?.capabilities.enabledMCPServers,
        options.enabledMCPServers,
      ),
      memoryEnabled: options.memoryEnabled,
      prepareBuilder: async (builder: CaRunPlan, capabilities: {
        profileId?: string;
        enabledTools: string[];
        enabledSkills: string[];
        enabledMCPServers: string[];
        memoryEnabled?: boolean;
      }) => {
        builder
          .withWorkingDirectory(runWorkingDirectory)
          .withRemoteToolStore(this.remoteToolStore, runProjectId);
        return configureSharedRun(builder, settings, {
          ...(options.model ? { model: options.model } : {}),
          ...(capabilities.profileId ? { profileId: capabilities.profileId } : {}),
          agentIds: [],
          enabledTools: capabilities.enabledTools,
          enabledSkills: capabilities.enabledSkills,
          enabledMCPServers: capabilities.enabledMCPServers,
          memoryEnabled: capabilities.memoryEnabled,
          toolExecutionPolicy: options.toolExecutionPolicy,
        });
      },
    } : undefined;
    const dispatcher = new SubAgentDispatcher(
      catalog.agents,
      this.sessionStore,
      sharedSettings().store,
      catalog.memory,
      (builder, id) => this.registerCustomerTools(builder, id, emitChild),
      emitChild,
      this.toolPermissionGate,
      dynamicTeam,
    );
    const owner = this.activeRuns.get(sessionId);
    if (owner) owner.abortChildren = () => dispatcher.abortAll();
    const selectedIds = personal ? [] : options.agentIds?.length ? options.agentIds : settings.activeAgentIds.slice(0, 1);
    const agentIds: Array<string | undefined> = selectedIds.length ? selectedIds : [undefined];
    let firstResult: RunResult | undefined;
    let delegatedUsage = !!options.dynamicTeam || agentIds.length > 1;
    const terminalEvent = (event: RunTerminalEvent): RunTerminalEvent => {
      const decorated = this.decorateTerminal(event, marker, {
        cancelled: this.activeRuns.get(sessionId)?.aborted,
        partialUsage: delegatedUsage,
        result: firstResult,
      });
      firstResult ??= decorated.result;
      return decorated;
    };
    for (let index = 0; index < agentIds.length; index++) {
      const lastAgent = index === agentIds.length - 1;
      let agent: IAgentLoop;
      let resources: Awaited<ReturnType<typeof configureSharedRun>> | undefined;
      try {
        if (personal && nativeBotEngine) {
          agent = new BotConversationEngine(nativeBotEngine, personal, runWorkingDirectory, this.sessionStore, getNativeRuntimeService());
        } else {
          const plan = ((personal ? null : this.runPlanOverride) ?? new CaRunPlan())
            .withDiagnosticObserver((sid, observation) => this.harness.observe(sid, observation))
            .withSessionStore(this.sessionStore)
            .withToolPermissionGate(this.toolPermissionGate);
          resources = await configureSharedRun(plan, settings, { ...options, agentIds: agentIds[index] ? [agentIds[index]!] : [] });
          plan.withWorkingDirectory(runWorkingDirectory)
            .withTool(new AskUserTool(async (request: AskUserRequest) => this.createQuestion(request, sessionId)));
          if (personal) {
            allowedPersonalTools.push(...resources.mcpToolNames);
            plan.withExactEnabledTools(allowedPersonalTools);
            for (const tool of personalTools) plan.withTool(tool);
          } else {
            plan.withRemoteToolStore(this.remoteToolStore, runProjectId);
          }
          agent = await plan.build();
          await resources.applySkills();
          if (computerEnabled) registerCustomerComputerSkill(plan);
          else plan.getSkillRegistry().unregister(COMPUTER_USE_SKILL_NAME);
          if (!personal) this.registerCustomerTools(plan, sessionId, emitChild, dispatcher);
          if (computerEnabled) await registerCustomerComputerTool(plan, { run: { sessionId, runId, title: session.title } });
          if (personal) {
            const registry = plan.getToolRegistry();
            for (const tool of registry.getAll()) {
              if (!allowedPersonalTools.includes(tool.name)) registry.unregister(tool.name);
            }
          } else {
            // 目标模式工具只挂 owner run：子代理会话没有空闲钩子，挂了也无法续跑。
            for (const tool of this.threadGoalToolsProvider?.(sessionId) ?? []) plan.getToolRegistry().register(tool);
          }
        }
      } catch (err) {
        await resources?.close();
        serverLogger().error("agent build failed", err, { sessionId, runId });
        // Emit error to SSE subscribers so the SDK can display it
        const errorEvent = terminalEvent({
          type: "error",
          message: err instanceof Error ? err.message : "Failed to build agent",
          ...errorCode(err),
        });
        runStats.failed = errorEvent.result?.status !== "cancelled";
        try {
          await this.sessionStore.addEvent(sessionId, errorEvent);
          await this.commitRun(sessionId, marker, "failed");
        } catch {}
        this.emit(sessionId, errorEvent);
        throw err;
      } finally {
        this.catalogPlan
          ?.withWorkingDirectory(this.workingDirectory)
          .withRemoteToolStore(this.remoteToolStore, this.defaultRemoteToolsProjectId);
      }

      const active = this.activeRuns.get(sessionId);
      if (!active || active.runId !== runId) { await resources?.close(); return; }
      active.agent = agent;
      if (active.aborted) {
        await resources?.close();
        const event = terminalEvent({ type: "turn_aborted" });
        await this.sessionStore.addEvent(sessionId, event);
        await this.commitRun(sessionId, marker, "aborted");
        this.emit(sessionId, event);
        return;
      }
      const turn = nativeBotEngine ? undefined : { turnId: agentIds.length === 1 ? runId : `${runId}:${index + 1}`, ...(options.attachments?.length ? { attachments: options.attachments } : {}) };
      const events = agent.run(engineDelivery?.input ?? input, sessionId, engineDelivery?.images ?? images, turn);
      const activeRun = nativeBotEngine ? events : this.harness.monitor(events, {
        input, sessionId, workingDirectory: runWorkingDirectory,
      });
      let runFailed = false;
      let terminalCommitted = false;

      try {
        for await (const event of activeRun) {
          if (event.type === "agent_dispatch" || event.type === "agent_started") delegatedUsage = true;
          if (event.type === "done" && options.dynamicTeam) {
            await dispatcher.waitForIdle(options.dynamicTeam.workerTimeoutSeconds * 1_000);
          }
          const intermediateDone = event.type === "done" && !lastAgent && !firstResult
            && !active.aborted && (!event.result || event.result.status === "completed");
          const emittedEvent: AgentEvent = intermediateDone
            // A sequential agent's local completion is not the run's terminal result.
            ? { ...event, result: undefined, durationMs: undefined }
            : event.type === "done" || event.type === "error" || event.type === "turn_aborted"
              ? terminalEvent(event)
              : event;
          // 目标模式用量采集：估算本轮新增 token 的原始文本（有上限，防长循环撑爆内存）。
          if (runStats.responseText.length < 400_000 && event.type === "text_chunk") runStats.responseText += event.text;
          if (runStats.toolResultText.length < 400_000 && event.type === "tool_result") runStats.toolResultText += event.result.content;
          if (event.type === "error") {
            serverLogger().error("agent run error event", undefined, { sessionId, runId, message: event.message, code: event.code });
          } else if (event.type === "tool_result" && (event.result as { isError?: boolean } | undefined)?.isError) {
            serverLogger().warn("tool execution failed", undefined, {
              sessionId,
              runId,
              toolCallId: event.result.toolCallId,
              content: String(event.result.content ?? "").slice(0, 2000),
            });
          } else if (event.type === "agent_done" && event.status === "failed") {
            serverLogger().error("sub-agent run failed", undefined, { sessionId, runId, agentName: event.agentName, error: event.error });
          }
          await this.sessionStore.addEvent(sessionId, emittedEvent);
          try { engineDelivery?.confirm(emittedEvent); }
          catch (error) { serverLogger().warn("Context handoff remains pending", error, { sessionId, runId }); }

          if (emittedEvent.type === "error") {
            dispatcher.abortAll();
            runFailed = true;
            runStats.failed = emittedEvent.result?.status !== "cancelled";
            if (/rate\s*limit|quota|usage\s*limit|429|insufficient/i.test(emittedEvent.message)) runStats.usageLimited = true;
            if (!terminalCommitted) {
              await this.commitRun(sessionId, marker, "failed");
              terminalCommitted = true;
            }
          } else if (emittedEvent.type === "turn_aborted") {
            dispatcher.abortAll();
            if (!terminalCommitted) {
              await this.commitRun(sessionId, marker, "aborted");
              terminalCommitted = true;
            }
          } else if (emittedEvent.type === "done") {
            if (!terminalCommitted) {
              const result = emittedEvent.result;
              runFailed = !!result && result.status !== "completed";
              runStats.failed ||= runFailed && result?.status !== "cancelled";
              await this.commitRun(sessionId, marker, intermediateDone ? "active"
                : result?.status === "cancelled" ? "aborted" : runFailed ? "failed" : "completed");
              terminalCommitted = true;
            } else if (firstResult?.status !== "completed") {
              // Some loops yield error/abort followed by done with a partial final.
              // Reproject only the uncommitted suffix, keeping the first result.
              await this.commitPartialFinal(sessionId, marker, emittedEvent);
            }
          }

          if (!intermediateDone) this.emit(sessionId, emittedEvent);
        }
      } catch (err) {
        // The loop itself threw (not an in-band error event) — without this the
        // subscriber would wait forever with no feedback.
        runFailed = true;
        runStats.failed = true;
        dispatcher.abortAll();
        serverLogger().error("agent loop threw", err, { sessionId, runId });
        const msg = err instanceof Error ? err.message : String(err);
        if (/rate\s*limit|quota|usage\s*limit|429|insufficient/i.test(msg)) runStats.usageLimited = true;
        const errorEvent = terminalEvent({
          type: "error",
          ...turn,
          message: err instanceof Error ? err.message : "Agent run failed",
          ...errorCode(err),
        });
        runStats.failed = errorEvent.result?.status !== "cancelled";
        try {
          await this.sessionStore.addEvent(sessionId, errorEvent);
          if (!terminalCommitted) {
            await this.commitRun(sessionId, marker, "failed");
            terminalCommitted = true;
          }
        } catch {}
        this.emit(sessionId, errorEvent);
      } finally {
        await resources?.close();
      }

      if (!terminalCommitted) {
        serverLogger().error("agent run ended without a terminal event", undefined, { sessionId, runId });
        runStats.failed = true;
        const errorEvent = terminalEvent({ type: "error", ...turn, code: "PROTOCOL_ERROR", message: "Agent run ended without a terminal event" });
        try {
          await this.sessionStore.addEvent(sessionId, errorEvent);
          await this.commitRun(sessionId, marker, "failed");
        } catch {}
        this.emit(sessionId, errorEvent);
        return;
      }
      const completed = await this.sessionStore.get(sessionId);
      if (lastAgent || runFailed || firstResult || completed?.status === "aborted" || !completed) return;
      marker = { ...marker, eventStart: completed.events.length, fragmentMessageStart: completed.messages.length };
      await this.sessionStore.update(sessionId, { metadata: { ...completed.metadata, [ACTIVE_RUN_METADATA_KEY]: marker } });
      if (active.aborted) {
        const event = terminalEvent({ type: "turn_aborted" });
        await this.sessionStore.addEvent(sessionId, event);
        await this.commitRun(sessionId, marker, "aborted");
        this.emit(sessionId, event);
        return;
      }
    }
  }

  private registerCustomerTools(builder: CaRunPlan, sessionId: string, emit: (event: AgentEvent, id?: string) => void, dispatcher?: SubAgentDispatcher): void {
    const registry = builder.getToolRegistry();
    let todos: TodoItem[] = [];
    const update = (next: TodoItem[]) => { todos = next; emit({ type: "todo_update", todos: [...next] }, sessionId); };
    for (const legacy of [new TodoAddTool(() => todos, update), new TodoUpdateTool(() => todos, update), new TodoListTool(() => todos)]) {
      registry.register({ name: `session_plan_${legacy.name.replace(/^todo_/, "")}`, description: `会话临时计划（不是个人待办）：${legacy.description}`, parameters: legacy.parameters, schema: legacy.schema, execute: legacy.execute.bind(legacy) });
    }
    for (const tool of customerTodoTools()) registry.register(tool);
    if (dispatcher) {
      registry.register(new DispatchAgentTool((name, task, id) => dispatcher.dispatch(name, task, id)));
      if (dispatcher.dynamicTeamEnabled()) {
        registry.register(new SpawnAgentTool((input, id) => dispatcher.spawn(input, id)));
      }
      registry.register(new WaitAgentTool((id, timeout) => dispatcher.wait(id, timeout)));
    }
    const cron = sharedCron();
    registry.register(new CronCreateTool((expression, prompt, options) => cron.call("cronCreate", [expression, prompt, options]) as CronTask));
    registry.register(new CronDeleteTool(cron.tasks));
    registry.register(new CronListTool(cron.tasks));
    registry.register(new AskUserTool((request) => this.createQuestion(request, sessionId)));
  }

  private async commitRun(
    sessionId: string,
    marker: CustomerAgentRunMarker,
    status: Session["status"],
  ): Promise<void> {
    const stored = await this.sessionStore.get(sessionId);
    if (!stored) return;
    const currentMarker = readRunMarker(stored.metadata);
    if (!currentMarker || currentMarker.runId !== marker.runId) return;

    const metadata = { ...stored.metadata };
    delete metadata[ACTIVE_RUN_METADATA_KEY];
    const events = stored.events.slice(marker.eventStart);
    const terminal = events.find((event): event is RunTerminalEvent =>
      (event.type === "done" || event.type === "error" || event.type === "turn_aborted") && !!event.result,
    );
    const result = terminal?.result;
    if (result) {
      metadata.lastRunResult = result;
      status = result.status === "completed" ? "completed" : result.status === "cancelled" ? "aborted" : "failed";
    }
    const projected = this.projectMessagesFromEvents(events);
    await this.appendMessagesAndUpdate(sessionId, projected, { status, metadata },
      result && !projected.some((message) => message.presentation?.runResult)
        ? { result, messageIndex: marker.messageStart }
        : undefined);
  }

  private async commitPartialFinal(
    sessionId: string,
    marker: CustomerAgentRunMarker,
    event: Extract<AgentEvent, { type: "done" }>,
  ): Promise<void> {
    if (!event.result || !event.finalText.trim() || /^(aborted|cancelled|interrupted)$/i.test(event.finalText.trim())) return;
    const database = getDatabase(this.baseDir).db;
    database.transaction(() => {
      const rows = database.prepare("SELECT id, role, content, tool_calls, presentation FROM messages WHERE session_id = ? ORDER BY id ASC").all(sessionId) as Array<{
        id: number; role: string; content: string; tool_calls: string; presentation: string | null;
      }>;
      const userIndex = marker.messageStart ?? rows.map((row) => row.role).lastIndexOf("user");
      if (userIndex < 0 || rows[userIndex]?.role !== "user") return;
      const answer = rows.slice(marker.fragmentMessageStart ?? userIndex + 1).reverse()
        .find((row) => row.role === "assistant" && !JSON.parse(row.tool_calls || "[]").length);
      if (answer && !event.finalText.startsWith(answer.content)) return;
      if (answer) {
        const presentation = { ...(answer.presentation ? JSON.parse(answer.presentation) : {}), runResult: event.result };
        database.prepare("UPDATE messages SET content = ?, presentation = ? WHERE id = ?").run(event.finalText, JSON.stringify(presentation), answer.id);
      } else {
        database.prepare("INSERT INTO messages (session_id, role, content, tool_calls, presentation, timestamp) VALUES (?, 'assistant', ?, '[]', ?, ?)")
          .run(sessionId, event.finalText, JSON.stringify({ runResult: event.result }), Date.now());
      }
      for (const row of rows.slice(userIndex)) {
        if (row.id === answer?.id || !row.presentation) continue;
        const presentation = JSON.parse(row.presentation);
        if (presentation.runResult?.runId !== marker.runId) continue;
        delete presentation.runResult;
        database.prepare("UPDATE messages SET presentation = ? WHERE id = ?").run(JSON.stringify(presentation), row.id);
      }
    })();
  }

  private async appendMessagesAndUpdate(
    sessionId: string,
    messages: Message[],
    update: Pick<Partial<Session>, "status" | "metadata">,
    userResult?: { result: RunResult; messageIndex?: number },
  ): Promise<void> {
    const database = getDatabase(this.baseDir).db;
    const insert = database.prepare(
      "INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, name, is_error, presentation, timestamp) VALUES (?,?,?,?,?,?,?,?,?)",
    );
    const transaction = database.transaction(() => {
      const row = database.prepare("SELECT status, metadata FROM sessions WHERE id = ?").get(sessionId) as
        | { status: Session["status"]; metadata: string }
        | undefined;
      if (!row) throw new Error(`Session not found: ${sessionId}`);

      const timestamp = Date.now();
      messages.forEach((message, index) => {
        insert.run(
          sessionId,
          message.role,
          message.content ?? "",
          JSON.stringify(message.toolCalls ?? []),
          message.toolCallId ?? null,
          message.name ?? null,
          message.isError === true ? 1 : 0,
          message.presentation ? JSON.stringify(message.presentation) : null,
          timestamp + index,
        );
      });
      if (userResult) {
        const rows = database.prepare("SELECT id, role, content, tool_calls, presentation FROM messages WHERE session_id = ? ORDER BY id ASC").all(sessionId) as Array<{ id: number; role: string; content: string; tool_calls: string; presentation: string | null }>;
        const userIndex = userResult.messageIndex ?? rows.map((message) => message.role).lastIndexOf("user");
        const user = rows[userIndex];
        if (user?.role === "user") {
          const owner = rows.slice(userIndex + 1).reverse().find((message) => message.role === "assistant"
            && message.content.trim() && !JSON.parse(message.tool_calls || "[]").length
            && (!message.presentation || JSON.parse(message.presentation).agentMessagePhase !== "commentary")) ?? user;
          database.prepare("UPDATE messages SET presentation = ? WHERE id = ?").run(
            JSON.stringify({ ...(owner.presentation ? JSON.parse(owner.presentation) : {}), runResult: userResult.result }), owner.id,
          );
        }
      }
      const latestMetadata = JSON.parse(row.metadata);
      if (update.metadata) {
        if (ACTIVE_RUN_METADATA_KEY in update.metadata) latestMetadata[ACTIVE_RUN_METADATA_KEY] = update.metadata[ACTIVE_RUN_METADATA_KEY];
        else delete latestMetadata[ACTIVE_RUN_METADATA_KEY];
        for (const key of ["lastRunResult", "supervisionStoppedAt"]) {
          if (key in update.metadata) latestMetadata[key] = update.metadata[key];
        }
      }
      database.prepare("UPDATE sessions SET status = ?, updated = ?, metadata = ? WHERE id = ?").run(
        update.status ?? row.status,
        new Date().toISOString(),
        JSON.stringify(latestMetadata),
        sessionId,
      );
    });
    transaction();
  }

  /** Create a pending question and emit ask_user event to SSE subscribers */
  private async createQuestion(
    request: AskUserRequest,
    sessionId: string,
  ): Promise<AskUserResponse> {
    const questionId = crypto.randomUUID();
    const event: AgentEvent = {
      type: "ask_user",
      questionId,
      question: request.question,
      options: request.options,
      fields: request.fields,
      multiSelect: request.multiSelect,
    };
    const response = new Promise<AskUserResponse>((resolve, reject) => {
      this.pendingQuestions.set(questionId, { resolve, reject, sessionId });
    });
    await this.sessionStore.addEvent(sessionId, event);
    this.emit(sessionId, event);
    return response;
  }

  /** Resolve a pending question — called from /api/agent/answer */
  answerQuestion(
    questionId: string,
    answer: string,
    selectedIndices?: number[],
  ): boolean {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return false;
    this.pendingQuestions.delete(questionId);
    void this.sessionStore.addEvent(pending.sessionId, { type: "approval_resolved", questionId });
    pending.resolve({ answer, selectedIndices });
    return true;
  }

  /**
   * Inject a user message into a running agent loop (picked up on the next
   * iteration via the __steer__ mailbox, same protocol as desktop).
   * Returns false when no run is active for this session — the caller
   * should start a new run instead.
   */
  async steer(input: string, sessionId: string, name: string = "__steer__"): Promise<boolean> {
    const active = this.activeRuns.get(sessionId)?.agent;
    if (active instanceof BotConversationEngine && !await active.steer(input)) return false;
    await this.sessionStore.addMessage(sessionId, {
      role: "user",
      content: input,
      name,
    } as Message);
    if (this.activeRuns.get(sessionId)?.agent) {
      this.emit(sessionId, { type: "thinking", message: `User added: ${input.slice(0, 60)}` } as AgentEvent);
      return true;
    }
    return false;
  }

  abort(sessionId?: string): void {
    const stoppedIds = sessionId ? [sessionId] : [...this.activeRuns.keys()];
    for (const id of stoppedIds) {
      this.manuallyStopped.add(id);
      void this.sessionStore.get(id).then(session => {
        if (session && this.manuallyStopped.has(id)) return this.sessionStore.update(id, { metadata: { ...session.metadata, supervisionStoppedAt: new Date().toISOString() } });
      }).catch(error => console.error("Persist session stop intent:", error));
    }
    const runs = sessionId ? [this.activeRuns.get(sessionId)] : [...this.activeRuns.values()];
    for (const run of runs) if (run) { run.aborted = true; run.agent?.abort(); run.abortChildren?.(); }
    for (const [questionId, pending] of this.pendingQuestions) {
      if (sessionId && pending.sessionId !== sessionId) continue;
      pending.reject(new Error("Agent aborted"));
      this.pendingQuestions.delete(questionId);
    }
  }
}

const globalWithAgentHost = globalThis as typeof globalThis & { __agentHost?: AgentHost };

export const agentHost = globalWithAgentHost.__agentHost ?? new AgentHost();
globalWithAgentHost.__agentHost = agentHost;
