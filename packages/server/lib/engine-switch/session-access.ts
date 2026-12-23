import { buildSessionQueryIndex, normalizeToolPermissionMode, readSessionGoalState, sessionHistoryMessageId, type AgentType, type Session, type SessionHistoryQuery } from "@agent/core";
import { RuntimeSessionError, type UnifiedSessionDetail, type UnifiedSessionSummary } from "@agent/native-runtime";
import { getNativeRuntimeService } from "../native-runtime/native-runtime-service";
import { customerAgentFileChanges, customerAgentHistoryMessages, paginateCustomerAgentHistory } from "../sessions/session-history-source";

async function legacySession(id: string) {
  const { agentHost } = await import("../../app/api/agent-host");
  const session = await agentHost.getSessionStore().get(id);
  if (!session) throw new RuntimeSessionError("CA 会话不存在", "SESSION_NOT_FOUND");
  return { session, agentHost, run: agentHost.getRecoverableRun(session) };
}

function legacySummary(session: Session, cwd: string, running: boolean): UnifiedSessionSummary {
  return {
    id: session.id,
    nativeSessionId: session.id,
    agentType: "customer-agent",
    title: session.title,
    projectId: session.projectId || undefined,
    cwd,
    created: session.created,
    updated: session.updated,
    status: running ? "running"
      : session.status === "failed" || session.status === "completed" ? session.status : "idle",
    occupancy: running ? "owned-by-customer-agent" : "available",
    sourceLabel: "CA Agent",
    canResume: true,
    canDelete: !running,
    permissionMode: normalizeToolPermissionMode(session.metadata.permissionMode),
    messageQueueVersion: 1,
  };
}

export async function engineSessionSummary(id: string) {
  if (id.startsWith("runtime:")) return getNativeRuntimeService().getSummary(id);
  const { session, agentHost } = await legacySession(id);
  const cwd = await agentHost.resolveSessionWorkingDirectory(session);
  return legacySummary(session, cwd, agentHost.isSessionRunning(id));
}

export async function engineSessionDetail(id: string, query?: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
  if (id.startsWith("runtime:")) return getNativeRuntimeService().get(id, query);
  const { session, agentHost, run } = await legacySession(id);
  const running = agentHost.isSessionRunning(id);
  const messages = customerAgentHistoryMessages(session, run, run?.running ? agentHost.pendingQuestionIds(id) : undefined);
  let visibleIndex = 0;
  const history = query ? paginateCustomerAgentHistory(messages, session.events, query) : {
    messages: messages.map(message => message.role === "user" || message.role === "assistant"
      ? { ...message, historyId: sessionHistoryMessageId(visibleIndex++, message) } : message),
    events: session.events,
  };
  const cwd = await agentHost.resolveSessionWorkingDirectory(session);
  return {
    ...legacySummary(session, cwd, running),
    ...history,
    messages: customerAgentFileChanges.project(session.id, history.messages, cwd),
    goalState: readSessionGoalState(session.metadata),
    ...(run ? { activeRun: { runId: run.runId, eventId: run.eventId, running: run.running } } : {}),
  };
}

export async function engineSessionQueryIndex(id: string) {
  if (id.startsWith("runtime:")) return getNativeRuntimeService().getQueryIndex(id);
  const { session, agentHost, run } = await legacySession(id);
  return buildSessionQueryIndex(id, customerAgentHistoryMessages(session, run,
    run?.running ? agentHost.pendingQuestionIds(id) : undefined));
}

export async function createEngineSession(options: { agentType: AgentType; cwd: string; projectId?: string; title: string; historyThreadKey?: string; historyRecordId?: string }) {
  if (options.agentType !== "customer-agent" || process.env.AGENTROAM_CA_RUNTIME === "standalone") {
    return getNativeRuntimeService().create(options);
  }
  const { agentHost } = await import("../../app/api/agent-host");
  const project = options.projectId ? await agentHost.getProjectStore().get(options.projectId) : undefined;
  const session = await agentHost.createSession(options.title, project?.id, options.cwd);
  return legacySummary(session, options.cwd, false);
}
