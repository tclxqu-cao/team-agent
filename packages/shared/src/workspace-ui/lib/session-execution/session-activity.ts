import {
  type CatalogSession,
  type SessionActivitySnapshot,
  type SessionDashboardSnapshot,
  AGENT_TYPES,
  isAgentType,
} from "@agent/core/browser";
import { mergeCatalogSessions } from "../sessions/all-sessions";
import { includeSessionAncestors } from "../sessions/session-tree";

export function applySessionActivity(rows: readonly CatalogSession[], activity: SessionActivitySnapshot | null, query = "", preserveSearchMatches = false): CatalogSession[] {
  if (!activity) return [...rows];
  const known = new Set(activity.agentTypes);
  const fresh = new Map(activity.sessions.map(session => [session.id, session]));
  const current = rows.map(session => {
    const observed = fresh.get(session.id);
    if (observed) {
      fresh.delete(session.id);
      const catalogIsNewer = observed.status !== "running" && session.status !== "running"
        && Date.parse(session.updated) > Date.parse(observed.updated);
      if (catalogIsNewer) return session;
      return session.lastUserMessage && !observed.lastUserMessage
        ? { ...observed, lastUserMessage: session.lastUserMessage } : observed;
    }
    return known.has(session.agentType) && session.status === "running"
      ? { ...session, status: "idle" as const } : session;
  });
  const merged = mergeCatalogSessions(current, [...fresh.values()]);
  const search = query.trim().toLocaleLowerCase();
  if (!search) return merged;
  const matchesFromCatalog = preserveSearchMatches ? new Set(rows.map(session => session.id)) : undefined;
  const matches = merged.filter(session => matchesFromCatalog?.has(session.id)
    || (preserveSearchMatches ? session.title : `${session.title} ${session.cwd} ${session.agentType}`).toLocaleLowerCase().includes(search));
  return includeSessionAncestors(matches, merged);
}

export function applyDashboardActivity(snapshot: SessionDashboardSnapshot | null, activity: SessionActivitySnapshot | null): SessionDashboardSnapshot | null {
  if (!activity) return snapshot;
  const sessions = applySessionActivity(snapshot?.agents.flatMap(agent => agent.sessions) ?? [], activity).filter(session => session.status === "running");
  return { ...(snapshot ?? { groups: [], groupTotal: 0 }), updatedAt: activity.updatedAt,
    agents: AGENT_TYPES.map(agentType => ({ agentType, sessions: sessions.filter(session => session.agentType === agentType) })) };
}

/** One poll and event subscription per frame, shared by all visible consumers. */
export function createSessionActivityStore(
  read: () => Promise<SessionActivitySnapshot>,
  listen: (listener: (event: unknown) => void) => () => void,
) {
  let server: SessionActivitySnapshot | null = null;
  let snapshot: SessionActivitySnapshot | null = null;
  let connected = false;
  const seen = new Map<string, CatalogSession>();
  const local = new Map<string, { session: CatalogSession; at: number; revision: number }>();
  let revision = 0;
  const subscribers = new Set<{ notify(): void; active: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: symbol | undefined;
  let unsubscribe: (() => void) | undefined;
  const active = () => [...subscribers].some(entry => entry.active);
  const disconnect = () => {
    if (!connected) return;
    connected = false;
    subscribers.forEach(entry => entry.notify());
  };
  const publish = () => {
    if (server) {
      for (const session of applySessionActivity([...seen.values()], server)) seen.set(session.id, session);
    }
    if (seen.size > 256) {
      for (const [id, session] of seen) {
        if (seen.size <= 256) break;
        if (session.status !== "running") seen.delete(id);
      }
    }
    const rows = new Map(seen);
    for (const [id, entry] of local) rows.set(id, entry.session);
    snapshot = server || rows.size ? { sessions: [...rows.values()], agentTypes: server?.agentTypes ?? [], updatedAt: new Date().toISOString() } : null;
    subscribers.forEach(entry => entry.notify());
  };
  const receive = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const event = value as Record<string, unknown>;
    const id = typeof event._sid === "string" ? event._sid : "";
    const supplied = event.type === "session_summary" ? event.session as CatalogSession | undefined : undefined;
    const current = supplied ?? snapshot?.sessions.find(session => session.id === id);
    if (!current || !isAgentType(current.agentType) || !current.id) return;
    let status = current.status;
    let completedAt = current.completedAt;
    const now = new Date().toISOString();
    const recovered = event._nativeRecoveredFromSnapshot === true;
    if (event.type === "run_admitted") status = "running";
    else if (event.type === "done") {
      const result = event.result as { status?: string } | undefined;
      status = !result || result.status === "completed" ? "completed" : result.status === "failed" ? "failed" : "idle";
      if (status === "completed" && recovered) {
        completedAt = typeof event._nativeCompletedAt === "string" ? event._nativeCompletedAt : undefined;
        if (!completedAt) status = "idle";
      } else completedAt = status === "completed" ? now : undefined;
    }
    else if (event.type === "turn_aborted") status = "idle";
    else if (event.type === "error" && !event._preserveActiveRun) status = "failed";
    else if (event.type !== "session_summary") return;
    local.delete(current.id);
    local.set(current.id, {
      session: { ...current, status, completedAt, updated: event.type === "session_summary" || recovered ? current.updated : now },
      at: Date.now(),
      revision: ++revision,
    });
    if (local.size > 256) local.delete(local.keys().next().value!);
    publish();
  };
  const poll = async () => {
    if (!active() || pending) return;
    const token = Symbol();
    const startedRevision = revision;
    pending = token;
    try {
      const next = await read();
      if (pending !== token || !active()) return;
      if (!Array.isArray(next.sessions) || !Array.isArray(next.agentTypes)) return disconnect();
      connected = true;
      server = next;
      const found = new Map(next.sessions.map(session => [session.id, session]));
      for (const [id, entry] of local) {
        if ((startedRevision >= entry.revision && found.get(id)?.status === entry.session.status) || Date.now() - entry.at > 30_000) local.delete(id);
      }
      publish();
    } catch {
      // Keep the last catalog visible, but don't treat cached sessions as a live connection.
      if (pending === token) disconnect();
    } finally {
      if (pending === token) {
        pending = undefined;
        if (active()) timer = setTimeout(() => { void poll(); }, 2_000);
      }
    }
  };
  return {
    getSnapshot: () => snapshot,
    getConnected: () => connected,
    receive,
    subscribe(notify: () => void, enabled: boolean) {
      const entry = { notify, active: enabled };
      subscribers.add(entry);
      unsubscribe ??= listen(receive);
      if (enabled && !pending) { clearTimeout(timer); void poll(); }
      return () => {
        subscribers.delete(entry);
        if (!active()) { clearTimeout(timer); pending = undefined; disconnect(); }
        if (!subscribers.size) { unsubscribe?.(); unsubscribe = undefined; }
      };
    },
  };
}
