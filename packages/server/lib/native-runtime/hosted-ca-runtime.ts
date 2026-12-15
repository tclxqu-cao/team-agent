import { createHash, randomUUID } from "node:crypto";
import { readSessionGoalState, type SessionGoalState } from "@agent/core";
import { hostedCaBrokerId, RuntimeSessionError, type HostedCaHandler } from "@agent/native-runtime";
import { agentHost, CustomerAgentRunConflictError, type RunSettledInfo } from "../../app/api/agent-host";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { collaborationSessionIds } from "../collaboration/visibility";
import { assertCustomerEngineThreadRunnable } from "../engine-switch/state";
import { getServerBaseDir } from "../host/server-data-dir";
import type { SharedRunOptions } from "../settings/shared-run-config";
import { getNativeRuntimeService, isNativeSessionId } from "./native-runtime-service";

const scope = createHash("sha256").update(getServerBaseDir()).digest("hex").slice(0, 32);
const globalState = globalThis as typeof globalThis & {
  __hostedCaRuntime?: {
    connection?: ReturnType<ReturnType<typeof getNativeRuntimeService>["connectHostedCa"]>;
    options: Map<string, {
      sessionId: string; options: SharedRunOptions; active: () => void; finish: () => void; fail: (error: unknown) => void;
    }>;
    questions: Set<string>;
  };
};
const state: NonNullable<typeof globalState.__hostedCaRuntime> = globalState.__hostedCaRuntime ??= { options: new Map(), questions: new Set() };

export function isHostedCaSession(sessionId: string): boolean {
  return !sessionId.startsWith("runtime:")
    && !isPersonalAgentSessionId(sessionId)
    && !collaborationSessionIds().has(sessionId);
}

export async function ensureHostedCaConnection(): Promise<void> {
  if (!state.connection) {
    const connection = getNativeRuntimeService().connectHostedCa(scope, handleHostedCaRequest);
    state.connection = connection;
    const clearConnection = () => { if (state.connection === connection) state.connection = undefined; };
    void connection.then(
      (client) => client.closed.then(() => {
        clearConnection();
        for (const [token, pending] of state.options) {
          state.options.delete(token);
          pending.fail(new RuntimeSessionError("CA 会话宿主连接已断开，请重试", "RUNTIME_UNAVAILABLE"));
        }
        const reconnect = setTimeout(() => { void ensureHostedCaConnection().catch(() => {}); }, 500);
        reconnect.unref();
      }),
      clearConnection,
    );
  }
  await state.connection;
}

export async function connectHostedCaSession(sessionId: string): Promise<string> {
  await ensureHostedCaConnection();
  return hostedCaBrokerId(scope, sessionId);
}

export async function startHostedCaRun(sessionId: string, input: string, images?: string[], options: SharedRunOptions = {}) {
  assertCustomerEngineThreadRunnable(sessionId);
  const brokerId = await connectHostedCaSession(sessionId);
  const token = randomUUID();
  let active!: () => void;
  let rejectStart!: (error: unknown) => void;
  const started = new Promise<void>((resolve, reject) => { active = resolve; rejectStart = reject; });
  let finish!: () => void;
  let rejectCompletion!: (error: unknown) => void;
  const completion = new Promise<void>((resolve, reject) => { finish = resolve; rejectCompletion = reject; });
  void started.catch(() => {});
  void completion.catch(() => {});
  const fail = (error: unknown) => { rejectStart(error); rejectCompletion(error); };
  state.options.set(token, { sessionId, options, active, finish, fail });
  const expiry = setTimeout(() => {
    if (state.options.delete(token)) fail(new RuntimeSessionError("CA run was not started", "RUNTIME_UNAVAILABLE"));
  }, 15_000);
  expiry.unref();
  try {
    const admitted = await getNativeRuntimeService().startRun(brokerId, input, images, "web", { hostedCaRunToken: token });
    await started;
    return { ...admitted, completion };
  } catch (error) {
    state.options.delete(token);
    fail(error);
    throw error;
  } finally {
    clearTimeout(expiry);
  }
}

export async function startCustomerAgentRun(sessionId: string, input: string, images?: string[], options?: SharedRunOptions) {
  return isHostedCaSession(sessionId)
    ? startHostedCaRun(sessionId, input, images, options)
    : agentHost.startRun(input, sessionId, images, options);
}

export async function sessionQueueBroker(sessionId: string, metadata?: Record<string, unknown>) {
  if (isNativeSessionId(sessionId)) return { id: sessionId, project: (queue: SessionGoalState) => queue };
  if (!isHostedCaSession(sessionId)) return null;
  const stored = metadata ?? (await agentHost.getSessionStore().getSummary(sessionId))?.metadata;
  if (!stored) throw new RuntimeSessionError("CA session not found", "SESSION_NOT_FOUND");
  const existing = readSessionGoalState(stored);
  // Previous versions persisted CA queue items beside history. Let that queue
  // finish with its original item IDs while actual turns use Broker admission.
  if (existing.active || existing.queued.length) return null;
  return {
    id: await connectHostedCaSession(sessionId),
    project: (queue: SessionGoalState) => {
      const projected = hostedCaQueueState(sessionId, queue);
      const ids = new Set(projected.history.map(item => item.id));
      return { ...projected, history: [...projected.history, ...existing.history.filter(item => !ids.has(item.id))] };
    },
  };
}

export function isHostedCaQuestion(questionId: string): boolean {
  return state.questions.has(questionId);
}

function hostedCaQueueState(sessionId: string, queue: SessionGoalState): SessionGoalState {
  return {
    active: queue.active ? { ...queue.active, sessionId } : null,
    queued: queue.queued.map(item => ({ ...item, sessionId })),
    history: queue.history.map(item => ({ ...item, sessionId })),
  };
}

async function notifyHostedCaSettled(runId: string, info: RunSettledInfo): Promise<void> {
  const service = getNativeRuntimeService();
  const id = hostedCaBrokerId(scope, info.sessionId);
  const snapshot = await service.snapshot(id, Number.MAX_SAFE_INTEGER);
  // AgentHost can finish before the terminal event reaches the Broker socket.
  // Thread goals may start another turn, so defer that hook past Broker finalization.
  if (snapshot.runId !== runId || snapshot.controller === null) {
    agentHost.onRunSettled?.(info);
    return;
  }
  let delivered = false;
  let stop: (() => void) | undefined;
  const deliver = () => {
    if (delivered) return;
    delivered = true;
    stop?.();
    agentHost.onRunSettled?.(info);
  };
  stop = await service.subscribe(id, snapshot.snapshotRevision, (update) => {
    if (update.runId !== runId || update.event.type === "done" || update.event.type === "error" || update.event.type === "turn_aborted") deliver();
  }, { afterRunId: runId, onDisconnect: deliver });
  if (delivered) stop();
}

const handleHostedCaRequest: HostedCaHandler = async (request, emit, signal) => {
  if (request.method === "answer") {
    if (!state.questions.has(request.questionId)) return false;
    return agentHost.answerQuestion(request.questionId, request.answer.answer, request.answer.selectedIndices);
  }
  const { sessionId } = request;
  if (!isHostedCaSession(sessionId)) throw new RuntimeSessionError("CA session not found", "SESSION_NOT_FOUND");
  if (request.method === "abort") {
    const { getThreadGoalService } = await import("../sessions/thread-goal-service");
    getThreadGoalService().requestStop(sessionId);
    agentHost.abort(sessionId);
    return;
  }
  if (request.method === "steer") {
    if (!agentHost.isSessionRunning(sessionId)) return false;
    return agentHost.steer(request.input, sessionId);
  }
  if (request.method === "session") {
    const store = agentHost.getSessionStore();
    const session = request.summary ? await store.getSummary(sessionId) : await store.get(sessionId);
    if (!session) throw new RuntimeSessionError("CA session not found", "SESSION_NOT_FOUND");
    const running = agentHost.isSessionRunning(sessionId);
    return {
      id: sessionId,
      nativeSessionId: sessionId,
      agentType: "customer-agent",
      title: session.title,
      cwd: typeof session.metadata.engineSwitchWorkingDirectory === "string" ? session.metadata.engineSwitchWorkingDirectory : "",
      projectId: session.projectId,
      created: session.created,
      updated: session.updated,
      status: running ? "running" : session.status === "completed" ? "completed" : session.status === "failed" || session.status === "aborted" ? "failed" : "idle",
      occupancy: running ? "owned-by-customer-agent" : "available",
      canResume: true,
      canDelete: !running,
      sourceLabel: "CA Agent",
      messages: "messages" in session ? session.messages : [],
      events: "events" in session ? session.events : [],
    };
  }
  if (signal.aborted) throw new RuntimeSessionError("CA host disconnected", "RUNTIME_UNAVAILABLE");
  const { input, images, agentIds, options } = request;
  const token = options.hostedCaRunToken;
  const prepared = token ? state.options.get(token) : undefined;
  if (token && prepared?.sessionId !== sessionId) {
    throw new RuntimeSessionError("CA run options are no longer available", "RUNTIME_UNAVAILABLE");
  }
  if (token) state.options.delete(token);
  const questions: string[] = [];
  const unsubscribe = agentHost.subscribe(sessionId, event => {
    if (event.type === "ask_user") {
      questions.push(event.questionId);
      state.questions.add(event.questionId);
    }
    emit(event);
  }, agentHost.getLatestEventId(sessionId));
  const abort = () => agentHost.abort(sessionId);
  let settled: RunSettledInfo | undefined;
  const runId = options.brokerRunId;
  signal.addEventListener("abort", abort, { once: true });
  try {
    const run = agentHost.startRun(input, sessionId, images, {
      agentIds, profileId: options.profileId, attachments: options.attachments, ...prepared?.options,
    }, runId ? { runId, onSettled: info => { settled = info; } } : undefined);
    prepared?.active();
    await run.completion;
    prepared?.finish();
  } catch (error) {
    prepared?.fail(error);
    if (error instanceof CustomerAgentRunConflictError) {
      throw new RuntimeSessionError(error.message, error.code);
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    unsubscribe();
    for (const question of questions) state.questions.delete(question);
    if (settled && runId && !signal.aborted && agentHost.onRunSettled) {
      void notifyHostedCaSettled(runId, settled).catch(() => {});
    }
  }
};
