import {
  type MonitoredSession,
  isAgentType,
} from "@agent/core/browser";
import { PERSONAL_AGENT_SESSION_ID, isPersonalAgentSessionId } from "../../../contracts/personal-agent";
import type { AgentApi, AgentType, UnifiedSessionSummary } from "../../../contracts/agent-api";
import type { AgentRailSessions } from "./agent-rail-sessions";
import { SessionNotFoundError } from "../session-history/session-load-recovery";
import { LATEST_SESSION_HISTORY_PAGE_SIZE, type SessionHistoryDetail, type SessionHistorySeed } from "../session-history/session-history";

/** Explicit navigation must not hydrate a different saved conversation first. */
export function initialSessionNavigation(search: string, fallback: AgentType) {
  const query = new URLSearchParams(search);
  const sessionId = query.get("session");
  const sessionAgent = isPersonalAgentSessionId(sessionId) ? "customer-agent"
    : sessionId?.startsWith("runtime:") ? sessionId.split(":")[1] : undefined;
  const requestedAgent = sessionAgent ?? query.get("agent");
  return {
    agentType: isAgentType(requestedAgent) ? requestedAgent : fallback,
    explicit: Boolean(sessionId || query.get("newSession") === "1" || isAgentType(requestedAgent)),
  };
}

/** Reopen verified cached metadata while ChatView refreshes its retained messages. */
export function getCachedDashboardSession(target: MonitoredSession, cached?: AgentRailSessions): { session: UnifiedSessionSummary; snapshot: AgentRailSessions } | undefined {
  const known = cached?.sessions.find(session => session.id === target.id && session.agentType === target.agentType);
  if (!known || !cached) return;
  const workspace = cached.workspaces.find(workspace => workspace.agentType === target.agentType
    && (workspace.workspaceId === known.projectId || workspace.roots.includes(known.cwd)));
  if (!workspace) return;
  const session = { ...known, title: target.title || known.title, projectId: workspace.workspaceId };
  return { session, snapshot: {
    workspaces: cached.workspaces.filter(workspace => workspace.agentType === target.agentType),
    sessions: [...cached.sessions.filter(session => session.agentType === target.agentType && session.id !== target.id), session],
  } };
}

/** Open the exact target without scanning every workspace's session history. */
export async function resolveDashboardSession(api: AgentApi, target: MonitoredSession, signal: AbortSignal, cached?: AgentRailSessions): Promise<{ session: UnifiedSessionSummary; snapshot: AgentRailSessions; initialHistory: SessionHistorySeed }> {
  signal.throwIfAborted();
  // A Codex query without view=core reads and converts the full transcript,
  // even when limit=1. Reuse the bounded first page when the chat opens.
  const detail = await api.getSession(target.id, target.agentType === "codex"
    ? { limit: LATEST_SESSION_HISTORY_PAGE_SIZE, view: "core" }
    : { limit: LATEST_SESSION_HISTORY_PAGE_SIZE }, { signal }) as (UnifiedSessionSummary & SessionHistoryDetail) | null;
  signal.throwIfAborted();
  if (detail === null) throw new SessionNotFoundError();
  const switched = detail as typeof detail & { threadKey?: string; activeSessionId?: string };
  if (!isPersonalAgentSessionId(target.id) && switched?.threadKey && switched.activeSessionId === detail.id) {
    target = { ...target, id: detail.id, agentType: detail.agentType };
  }
  if (!detail?.id || detail.id !== target.id || detail.agentType !== target.agentType) throw new Error("原会话身份不匹配，请刷新看板后重试");
  const snapshot: AgentRailSessions = {
    workspaces: cached?.workspaces.filter(workspace => workspace.agentType === target.agentType) ?? [],
    sessions: cached?.sessions.filter(session => session.agentType === target.agentType && session.id !== target.id) ?? [],
  };
  const known = cached?.sessions.find(session => session.id === target.id);
  const projectId = detail.projectId ?? known?.projectId ?? target.projectId;
  const findWorkspace = () => snapshot.workspaces.find(workspace => workspace.workspaceId === projectId)
    ?? snapshot.workspaces.find(workspace => workspace.roots.includes(detail.cwd || target.cwd));
  let workspace = findWorkspace();
  if (isPersonalAgentSessionId(target.id)) {
    workspace = { agentType: "customer-agent", workspaceId: PERSONAL_AGENT_SESSION_ID, roots: [], name: "我的 Bot", order: snapshot.workspaces.length, source: "derived", canCreateSession: false };
    snapshot.workspaces = snapshot.workspaces.filter(item => item.workspaceId !== PERSONAL_AGENT_SESSION_ID);
    snapshot.workspaces.push(workspace);
  }
  let cursor: string | null = null;
  const cursors = new Set<string>();
  while (!workspace) {
    const page = await api.listAgentWorkspaces(target.agentType, { cursor, limit: 200 });
    signal.throwIfAborted();
    if (page.stale) throw new Error("会话目录待刷新，请重试");
    snapshot.workspaces = [...new Map([...snapshot.workspaces, ...page.data].map(item => [item.workspaceId, item])).values()];
    workspace = findWorkspace();
    cursor = page.nextCursor;
    if (workspace || !cursor) break;
    if (cursors.has(cursor)) throw new Error("会话目录加载中断，请重试");
    cursors.add(cursor);
  }
  const workspaceId = workspace?.workspaceId ?? projectId ?? `session-${detail.id}`;
  if (!workspace) snapshot.workspaces.push({ agentType: target.agentType, workspaceId, roots: [detail.cwd || target.cwd], name: (detail.cwd || target.cwd).split(/[\\/]/).filter(Boolean).at(-1) || "会话工作区", order: snapshot.workspaces.length, source: "derived", canCreateSession: false });
  const { messages: _messages, events: _events, history: _history, ...summary } = detail;
  const session = { ...summary, cwd: detail.cwd || target.cwd, projectId: workspaceId };
  snapshot.sessions.push(session);
  return { session, snapshot, initialHistory: { sessionId: session.id, detail } };
}
