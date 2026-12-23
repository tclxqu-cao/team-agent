import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import {
  HarnessServiceClient, SQLiteSessionStore, SQLiteSessionRunStore, readCustomerAgentRunMarker,
  type AgentEvent, type Session, getDatabase, SQLiteProjectStore, SQLiteRemoteToolStore,
  type RemoteToolRegistration, type Message, type ITool, TOOL_APPROVAL_OPTIONS,
  toolApprovalDecisionFromAnswer, type ToolPermissionMode, estimateTextTokens, sharedDesktopControl,
} from "@agent/core";
import {
  type ToolPermissionGate, createSessionPermissionGate,
  setSessionPermissionMode as applySessionPermissionMode, CaRunPlan,
} from "ca-agent/host";
import { sharedCron } from "../../calendar/shared-cron";
import { assertCustomerEngineThreadRunnable } from "../../engine-switch/state";
import { getAgentWorkingDirectory, getServerBaseDir } from "../../host/server-data-dir";
import { serverLogger } from "../../host/global-logger";
import { commitCustomerNotification } from "../../notifications/customer-notifications";
import { BotConversationEngine } from "../../personal-agent/bot-conversation-engine";
import { personalAgentBotForSession, readPersonalAgentProfile } from "../../personal-agent/personal-agent-store";
import type { SharedRunOptions } from "../../settings/shared-run-config";
import { sharedSettings } from "../../settings/shared-settings";
import { HostedCaEvents, type HostedCaEventObserver } from "./events";
import { errorCode, executeHostedCaRun, type ActiveCustomerAgentRun, type RunStats } from "./execution";
import { HostedCaQuestions } from "./questions";
import { decorateTerminal, HostedCaRunHistory } from "./run-history";
import { HostedCaWorkspaces } from "./workspaces";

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
  private readonly runStore = new SQLiteSessionRunStore(this.baseDir);
  private readonly history = new HostedCaRunHistory(this.sessionStore, this.runStore);
  private readonly workspaces = new HostedCaWorkspaces(this.projectStore, this.sessionStore, this.workingDirectory);
  private readonly events = new HostedCaEvents(sessionId => this.activeRuns.get(sessionId));
  private readonly questions = new HostedCaQuestions(this.sessionStore, this.events);
  private readonly manuallyStopped = new Set<string>();
  private readonly toolPermissionGate: ToolPermissionGate;
  /** 目标模式空闲钩子，由 lib/sessions/thread-goal-service 注册（依赖倒置，避免循环导入）。 */
  onRunSettled: ((info: RunSettledInfo) => void) | null = null;
  /** 目标模式模型工具提供者，由 lib/sessions/thread-goal-service 注册。 */
  threadGoalToolsProvider: ThreadGoalToolsProvider | null = null;

  constructor() {
    this.toolPermissionGate = createSessionPermissionGate({
      sessionStore: this.sessionStore,
      requestApproval: async (request) => {
        const response = await this.harness.withUserWait(request.sessionId, () => this.questions.createQuestion({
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

  activeRunId(sessionId: string): string | undefined {
    return this.activeRuns.get(sessionId)?.runId;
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
    const marker = readCustomerAgentRunMarker(session.metadata);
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

  resolveProjectWorkingDirectory(projectId?: string, requirePath?: boolean, defaultDirectory?: string): Promise<string> {
    return this.workspaces.resolveProjectWorkingDirectory(projectId, requirePath, defaultDirectory);
  }

  resolveSessionWorkingDirectory(session: Pick<Session, "projectId" | "metadata">, defaultDirectory?: string): Promise<string> {
    return this.workspaces.resolveSessionWorkingDirectory(session, defaultDirectory);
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

  createSession(title: string, projectId = "", switchDirectory?: string): Promise<Session> {
    return this.workspaces.createSession(title, projectId, switchDirectory);
  }

  async setSessionPermissionMode(sessionId: string, mode: ToolPermissionMode): Promise<Session> {
    return applySessionPermissionMode(this.sessionStore, this.toolPermissionGate, sessionId, mode);
  }

  getLatestEventId(sessionId: string): number {
    return this.events.getLatestEventId(sessionId);
  }

  isManuallyStopped(session: Session): boolean {
    return this.manuallyStopped.has(session.id) || typeof session.metadata.supervisionStoppedAt === "string";
  }
  pendingQuestionIds(sessionId: string): Set<string> {
    const ids = this.questions.pendingIds(sessionId);
    const active = this.activeRuns.get(sessionId)?.agent;
    if (active instanceof BotConversationEngine) for (const id of active.pendingQuestions) ids.add(id);
    return ids;
  }
  recentSessionEvents(sessionId: string): AgentEvent[] {
    return this.events.recentSessionEvents(sessionId);
  }

  subscribe(sessionId: string, listener: (event: AgentEvent, id: number) => void, lastEventId = -1): () => void {
    return this.events.subscribe(sessionId, listener, lastEventId);
  }

  setGlobalEventObserver(observer: HostedCaEventObserver | null): void {
    this.events.setGlobalEventObserver(observer);
  }

  publishExternal(sessionId: string, event: AgentEvent): void {
    this.events.publishExternal(sessionId, event);
  }

  resetExternalStream(sessionId: string): void {
    this.events.resetExternalStream(sessionId);
  }

  startRun(
    input: string, sessionId: string, images?: string[], options: SharedRunOptions = {},
    brokerTurn?: { runId: string; onSettled: (info: RunSettledInfo) => void },
  ): {
    runId: string;
    completion: Promise<void>;
  } {
    if (this.activeRuns.has(sessionId)) {
      throw new CustomerAgentRunConflictError(sessionId);
    }
    if (!isPersonalAgentSessionId(sessionId)) assertCustomerEngineThreadRunnable(sessionId);

    const runId = brokerTurn?.runId ?? crypto.randomUUID();
    this.activeRuns.set(sessionId, { runId, source: options.source === "goal" ? "goal" : "user", agent: null });
    const runStartedAt = performance.now();
    const runStats: RunStats = { failed: false, usageLimited: false, responseText: "", toolResultText: "" };
    const execution = executeHostedCaRun({
      baseDir: this.baseDir,
      workingDirectory: this.workingDirectory,
      defaultRemoteToolsProjectId: this.defaultRemoteToolsProjectId,
      sessionStore: this.sessionStore,
      remoteToolStore: this.remoteToolStore,
      history: this.history,
      runStore: this.runStore,
      workspaces: this.workspaces,
      events: this.events,
      questions: this.questions,
      toolPermissionGate: this.toolPermissionGate,
      harness: this.harness,
      control: {
        currentRun: () => this.activeRuns.get(sessionId),
        clearStopIntent: () => { this.manuallyStopped.delete(sessionId); },
        startDelegatedRun: (input, target) => this.startRun(input, target, undefined, {
          profileId: readPersonalAgentProfile(personalAgentBotForSession(target)).modelProfileId,
        }),
        delegatedPhase: target => this.pendingQuestionIds(target).size ? "waiting_for_human"
          : this.isSessionRunning(target) ? "running" : "idle",
      },
      plans: {
        override: () => this.runPlanOverride,
        resetCatalogDefaults: () => {
          this.catalogPlan
            ?.withWorkingDirectory(this.workingDirectory)
            .withRemoteToolStore(this.remoteToolStore, this.defaultRemoteToolsProjectId);
        },
        goalTools: id => this.threadGoalToolsProvider?.(id),
      },
    }, input, sessionId, runId, images, sharedSettings().read(), options, runStats).catch(async (error) => {
      // Setup failures outside the agent iterator must settle the admitted turn too.
      const session = await this.sessionStore.get(sessionId);
      const marker = session && readCustomerAgentRunMarker(session.metadata);
      if (marker?.runId === runId) {
        const event = decorateTerminal({
          type: "error",
          message: error instanceof Error ? error.message : "Agent run failed",
          ...errorCode(error),
        }, marker, { cancelled: this.activeRuns.get(sessionId)?.aborted });
        await this.sessionStore.addEvent(sessionId, event);
        await this.history.commitRun(sessionId, marker, event.result?.status === "cancelled" ? "aborted" : "failed");
        this.events.emit(sessionId, event);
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
      const onSettled = brokerTurn?.onSettled ?? this.onRunSettled;
      if (onSettled) {
        const newTokens = estimateTextTokens(`${input}${runStats.responseText}${runStats.toolResultText}`);
        try {
          onSettled({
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

  answerQuestion(questionId: string, answer: string, selectedIndices?: number[]): boolean {
    return this.questions.answerQuestion(questionId, answer, selectedIndices);
  }

  /**
   * Inject a user message into a running agent loop (picked up on the next
   * iteration via the __steer__ mailbox, same protocol as desktop).
   * Returns false when no run is active for this session — the caller
   * should start a new run instead.
   */
  async steer(input: string, sessionId: string, name: string = "__steer__"): Promise<boolean> {
    const run = this.activeRuns.get(sessionId);
    const active = run?.agent;
    if (active instanceof BotConversationEngine && !await active.steer(input)) return false;
    const presentation = name === "__steer__" && run && active && !(active instanceof BotConversationEngine)
      ? await this.history.steeringPresentation(sessionId, run.runId) : undefined;
    await this.sessionStore.addMessage(sessionId, {
      role: "user",
      content: input,
      name,
      ...(presentation ? { presentation } : {}),
    } as Message);
    if (this.activeRuns.get(sessionId)?.agent) {
      this.events.emit(sessionId, { type: "thinking", message: `User added: ${input.slice(0, 60)}` } as AgentEvent);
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
    this.questions.abort(sessionId);
  }
}

const globalWithAgentHost = globalThis as typeof globalThis & { __agentHost?: AgentHost };

export const agentHost = globalWithAgentHost.__agentHost ?? new AgentHost();
globalWithAgentHost.__agentHost = agentHost;
