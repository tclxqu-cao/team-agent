import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Bot as BotIcon, ChevronRight, Plus, Server } from "lucide-react";
import { projectSessionActivity, type CatalogSession, type SessionCatalogPage, type SessionActivitySnapshot } from "@agent/core/browser";
import type { PersonalAgentBot } from "../../../contracts/personal-agent";
import type { AgentApi } from "../../../contracts/agent-api";
import { createSessionActivityStore } from "../../lib/session-execution/session-activity";
import { usePageActive } from "../../lib/connection/page-activity";
import { createCloudWorkspaceApi } from "../../lib/connection/cloud-workspace";
import { mergeCatalogSessions } from "../../lib/sessions/all-sessions";
import { sessionCalendar } from "../../lib/sessions/session-list-display";
import { groupItemsByDate } from "../../lib/sessions/unified-sidebar-groups";
import { useSessionDisclosure } from "../../lib/sessions/use-session-disclosure";
import { getSidebarSessionVisualState, sessionCompletedAt, SIDEBAR_SESSION_STATUS_LABELS } from "../../lib/workspaces/sidebar-session-status";
import { useUIStore } from "../../stores/uiStore";
import SidebarSessionPagination from "./SidebarSessionPagination";
import SidebarSessionRow from "./SidebarSessionRow";

export interface CloudSessionRow {
  id: string;
  title: string;
  session?: CatalogSession;
  bot?: PersonalAgentBot;
}

export default function CloudWorkspaceSessions({ accountId, browserOrigin, selectedId, revision, onOpen }: {
  accountId: string;
  browserOrigin?: string;
  selectedId?: string;
  revision: number;
  onOpen(api: AgentApi, row?: CloudSessionRow): void;
}) {
  const browser = Boolean(browserOrigin);
  const api = useMemo(() => createCloudWorkspaceApi(accountId, browser), [accountId, browser]);
  const [sessions, setSessions] = useState<CatalogSession[]>([]);
  const [bots, setBots] = useState<PersonalAgentBot[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [available, setAvailable] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const { expandedIds: collapsedDates, toggle: toggleDate } = useSessionDisclosure();
  const grouped = useUIStore(state => state.groupSessionsByDate);
  const previews = useUIStore(state => state.showSessionPreviews);
  // Server and local Bots can share the same session ID. Never mix their activity or previews.
  const pageActive = usePageActive();
  const watch = pageActive && expanded && available && bots.length > 0;
  const cloudActivity = useMemo(() => createSessionActivityStore(
    () => api.collaboration({ action: "sessionActivity" }, { signal: AbortSignal.timeout(8_000) }) as Promise<SessionActivitySnapshot>,
    () => () => {},
  ), [api]);
  const subscribe = useCallback((notify: () => void) => cloudActivity.subscribe(notify, watch), [cloudActivity, watch]);
  const activity = useSyncExternalStore(subscribe, cloudActivity.getSnapshot, () => null);
  const active = useRef<AbortController | null>(null);
  const load = useCallback(async (after?: string) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError("");
    try {
      const [page, directory] = await Promise.all([
        api.collaboration({ action: "sessionCatalog", limit: 20, cursor: after, includePreview: true }, { signal }) as Promise<SessionCatalogPage>,
        after ? null : api.listPersonalAgents({ signal }),
      ]);
      if (signal.aborted) return;
      setAvailable(true);
      setSessions(previous => after ? mergeCatalogSessions(previous, page.data) : page.data);
      setCursor(page.nextCursor);
      if (directory) setBots(directory.bots);
    } catch (cause) {
      if (signal.aborted) return;
      const message = cause instanceof Error ? cause.message : "无法读取服务器会话";
      if (message === "此服务器的工作区未授权给当前账号") setAvailable(false);
      else setError(message);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }, [api]);
  useEffect(() => {
    void load();
    const refresh = () => { void load(); };
    window.addEventListener("focus", refresh);
    return () => { active.current?.abort(); window.removeEventListener("focus", refresh); };
  }, [load, revision]);

  const rows = new Map<string, CloudSessionRow>(sessions.map(session => [session.id, {
    id: session.id, title: session.title || "未命名会话", session,
  }]));
  const live = new Map(activity?.sessions.map(session => [session.id, session]));
  for (const bot of bots) {
    const id = bot.mainSessionId;
    rows.set(id, { id, title: bot.name, session: live.get(id) ?? rows.get(id)?.session, bot });
  }
  const ordered = [...rows.values()].sort((a, b) => (b.session?.updated ?? "").localeCompare(a.session?.updated ?? ""));
  const now = new Date();
  const calendar = sessionCalendar(now);
  const buckets = grouped ? groupItemsByDate(ordered, row => row.session?.updated, now) : [];
  const renderRow = ({ id, title, session, bot }: CloudSessionRow) => {
    const updated = session?.updated ?? "";
    const visualState = getSidebarSessionVisualState(projectSessionActivity({
      authoritativeStatus: session?.status ?? "idle", locallyRunning: false, needsInput: false, stale: false,
    }));
    return <SidebarSessionRow key={id} showCompactAgent={false} session={{
      id, title, agentType: session?.agentType, workspacePath: session?.cwd,
      visualState, statusLabel: SIDEBAR_SESSION_STATUS_LABELS[visualState],
      completedAt: session ? sessionCompletedAt(session) : undefined,
      active: id === selectedId, canDelete: false, occupiedExternally: false,
    }} preview={previews ? {
      text: session?.lastUserMessage,
      dateTime: updated, time: calendar.time(updated, grouped),
    } : undefined} previewAvatar={bot ? status => <span className="session-preview-avatar kind-bot">
      {bot.avatarDataUrl ? <img src={bot.avatarDataUrl} alt="" /> : <BotIcon size={18} aria-hidden="true" />}
      {status}
    </span> : undefined} onSelect={() => onOpen(api, { id, title, session, bot })} />;
  };

  if (!available && !error) return null;
  return <section className="unified-section cloud-workspace-sessions" aria-label="服务器">
    <div className="unified-group-heading-line">
      <button type="button" className="session-date-heading" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        <ChevronRight size={14} aria-hidden="true" />
        <span className="unified-type-icon session"><Server size={15} aria-hidden="true" /></span>
        <span>服务器</span>
      </button>
      <button className="unified-group-add" type="button" aria-label="新建服务器会话" title="新建服务器会话" onClick={() => onOpen(api)}>
        <Plus size={14} aria-hidden="true" />
      </button>
    </div>
    {expanded && <>
      {error && <div role="alert" className="sidebar-load-error"><span>{error}</span><button type="button" onClick={() => void load()}>重试</button></div>}
      {!error && !rows.size && <p className="all-sessions-empty" role={busy ? "status" : undefined}>{busy ? "正在加载服务器会话…" : "暂无服务器会话"}</p>}
      {grouped ? buckets.map(bucket => {
        const dateExpanded = !collapsedDates.has(bucket.key);
        return <Fragment key={bucket.key}>
          {bucket.label && <button type="button" className="session-date-subheading" aria-expanded={dateExpanded} onClick={() => toggleDate(bucket.key)}>
            <ChevronRight size={11} aria-hidden="true" />{bucket.label}
          </button>}
          {dateExpanded && bucket.items.map(renderRow)}
        </Fragment>;
      }) : ordered.map(renderRow)}
      {cursor && <SidebarSessionPagination cursor={cursor} expanded={expanded} loading={busy} error={error || undefined}
        nestedScroll={false} projectName="服务器" onLoadMore={() => void load(cursor)} />}
    </>}
  </section>;
}
