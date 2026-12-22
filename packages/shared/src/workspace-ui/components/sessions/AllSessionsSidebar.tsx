import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useListMotion } from "../../../motion/layout";
import { Search, SlidersHorizontal } from "lucide-react";
import {
  projectSessionActivity,
  type CatalogSession,
  type SessionCatalogPage,
} from "@agent/core/browser";
import { isPersonalAgentSessionId } from "../../../contracts/personal-agent";
import { readSessionCatalogPage, mergeCatalogSessions, mergeCatalogReceipts, catalogPageSessions, catalogSessionReceipt, refreshCatalogWindow, orderAllSessions, type CatalogSessionReceipt } from "../../lib/sessions/all-sessions";
import { readAllSessionsCache, writeAllSessionsCache } from "../../lib/sessions/all-sessions-cache";
import { usePageActive, isPageActive } from "../../lib/connection/page-activity";
import { sessionCompletedAt, getSidebarSessionVisualState, SIDEBAR_SESSION_STATUS_LABELS } from "../../lib/workspaces/sidebar-session-status";
import { collaborationRequest } from "../collaboration/client";
import SidebarSessionRow, { type SidebarDeleteAnchor } from "./SidebarSessionRow";
import SidebarRefreshButton from "./SidebarRefreshButton";
import { useSessionActivity } from "../../lib/session-execution/use-session-activity";
import { applySessionActivity } from "../../lib/session-execution/session-activity";
import { buildSessionTree, includeSessionAncestors, type SessionTreeNode } from "../../lib/sessions/session-tree";
import { useSessionDisclosure } from "../../lib/sessions/use-session-disclosure";
import "../../styles/all-sessions.css";

interface Props {
  selectedSessionId: string | null;
  runningSessionId: string | null;
  needsInput: string[];
  pinnedIds: string[];
  revision: number;
  pendingSession?: CatalogSessionReceipt | null;
  deletedSessionIds?: readonly string[];
  supersededSessionIds?: ReadonlySet<string>;
  desktop?: boolean;
  searchAction?: ReactNode;
  onSelect(session: CatalogSession): void;
  onPin(sessionId: string): void;
  onDelete(session: CatalogSession, anchor: SidebarDeleteAnchor): void;
}

export default function AllSessionsSidebar(props: Props) {
  const active = usePageActive();
  const deletedSessionIds = useRef(props.deletedSessionIds);
  deletedSessionIds.current = props.deletedSessionIds;
  const activity = useSessionActivity();
  const [initialCache] = useState(() => readAllSessionsCache());
  const [sessions, setSessions] = useState<CatalogSession[]>(initialCache?.data ?? []);
  const [total, setTotal] = useState(initialCache?.total ?? 0);
  const [showingCache, setShowingCache] = useState(initialCache !== null);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [activeOnly, setActiveOnly] = useState(false);
  const disclosure = useSessionDisclosure();
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const requestQuery = useRef("");
  const refreshedRevision = useRef(`${props.revision}:${props.runningSessionId}`);
  const snapshot = useRef({ query: "", rows: initialCache?.data ?? [], cursor: null as string | null, expanded: false });
  const firstPageRequest = useRef<{ query: string; promise: Promise<SessionCatalogPage> } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const receipts = useRef(new Map<string, CatalogSession>());
  const lastReceiptId = useRef<string | null>(null);
  if (props.pendingSession && props.pendingSession.id !== lastReceiptId.current) {
    lastReceiptId.current = props.pendingSession.id;
    receipts.current.set(props.pendingSession.id, catalogSessionReceipt(props.pendingSession));
    if (receipts.current.size > 20) receipts.current.delete(receipts.current.keys().next().value!);
  }

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const load = useCallback(async (reset: boolean) => {
    if (!isPageActive() || (!reset && (request.current || !snapshot.current.cursor))) return;
    if (request.current && !request.current.signal.aborted && requestQuery.current === search) return;
    if (reset) request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    requestQuery.current = search;
    const previous = snapshot.current;
    setLoading(true); setError(null);
    if (reset && previous.query !== search) {
      const cached = search ? null : readAllSessionsCache();
      snapshot.current = { query: search, rows: cached?.data ?? [], cursor: null, expanded: false };
      setSessions(cached?.data ?? []); setTotal(cached?.total ?? 0); setNextCursor(null);
      setShowingCache(cached !== null);
    }
    try {
      let page: SessionCatalogPage;
      if (reset) {
        const pending = firstPageRequest.current;
        if (pending?.query === search) {
          page = await pending.promise;
        } else {
          const promise = collaborationRequest<SessionCatalogPage>({ action: "sessionCatalog", query: search, limit: 20, backgroundRefresh: true, searchContent: true }, { signal: controller.signal });
          const entry = { query: search, promise };
          firstPageRequest.current = entry;
          try {
            page = await promise;
          } finally {
            if (firstPageRequest.current === entry) firstPageRequest.current = null;
          }
        }
        if (controller.signal.aborted) return;
      } else {
        page = await readSessionCatalogPage(
          cursor => collaborationRequest<SessionCatalogPage>({ action: "sessionCatalog", query: search, limit: 20, cursor, searchContent: true }, { signal: controller.signal }),
          controller.signal, previous.cursor ?? undefined,
        );
      }
      for (const session of page.data) receipts.current.delete(session.id);
      const pageRows = catalogPageSessions(page);
      const nextWindow = reset && previous.query === search
        ? page.refreshing
          ? { rows: mergeCatalogSessions(previous.rows, pageRows), cursor: previous.cursor ?? page.nextCursor }
          : refreshCatalogWindow(previous, page)
        : { rows: reset ? pageRows : mergeCatalogSessions(previous.rows, pageRows), cursor: page.nextCursor };
      snapshot.current = { query: search, ...nextWindow, expanded: !reset || (previous.query === search && previous.expanded) };
      setSessions(nextWindow.rows); setTotal(page.total); setNextCursor(nextWindow.cursor);
      setShowingCache(false);
      if (reset) {
        setDiscovering(page.refreshing === true);
        setIndexing(page.indexing === true);
      }
      if (reset && !search && !page.refreshing) {
        const deleted = new Set(deletedSessionIds.current);
        writeAllSessionsCache({ ...page, data: page.data.filter(session => !deleted.has(session.id)),
          ancestors: page.ancestors?.filter(session => !deleted.has(session.id)) });
      }
      if (reset && previous.query !== search && scroll.current) scroll.current.scrollTop = 0;
    } catch (err) {
      if (!controller.signal.aborted) { setDiscovering(false); setIndexing(false); setError(err instanceof Error ? err.message : "会话加载失败"); }
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false); }
    }
  }, [search]);

  useEffect(() => {
    if (!active) return;
    const revision = `${props.revision}:${props.runningSessionId}`;
    const invalidated = refreshedRevision.current !== revision;
    refreshedRevision.current = revision;
    // Head refreshes preserve expanded rows, their cursor and scroll position.
    if (invalidated || snapshot.current.query !== search || !request.current) void load(true);
    const refreshIfIdle = () => {
      if (isPageActive() && !request.current) void load(true);
    };
    const timer = window.setInterval(refreshIfIdle, 15_000);
    window.addEventListener("focus", refreshIfIdle);
    return () => {
      request.current?.abort();
      firstPageRequest.current = null;
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshIfIdle);
    };
  }, [active, load, search, props.revision, props.runningSessionId]);

  useEffect(() => {
    if (!active || (!discovering && !indexing)) return;
    const timer = window.setInterval(() => { void load(true); }, 2_000);
    return () => window.clearInterval(timer);
  }, [active, discovering, indexing, load]);

  // A head refresh can finish while the phone is already at the scroll boundary.
  useEffect(() => {
    const node = scroll.current;
    if (active && !loading && !error && nextCursor && node && node.scrollTop > 0
      && node.scrollHeight - node.scrollTop - node.clientHeight < 120) void load(false);
  }, [active, error, load, loading, nextCursor]);

  const merged = applySessionActivity(mergeCatalogReceipts(sessions, [...receipts.current.values()], search), activity, search, true);
  const needsInput = new Set(props.needsInput);
  const activeIds = merged.filter(session => session.id === props.runningSessionId
    || (session.status === "running" && needsInput.has(session.id))).map(session => session.id);
  const ordered = orderAllSessions(merged, props.pinnedIds, activeIds);
  const normalized = query.trim().toLocaleLowerCase();
  const deleted = useMemo(() => new Set(props.deletedSessionIds), [props.deletedSessionIds]);
  const visible = ordered.filter(session => !deleted.has(session.id) && !props.supersededSessionIds?.has(session.id) && !isPersonalAgentSessionId(session.id));
  const filterActive = props.desktop && activeOnly;
  const activeMatches = filterActive ? visible.filter(session => session.status === "running" || activeIds.includes(session.id)) : [];
  const tree = buildSessionTree(filterActive ? includeSessionAncestors(activeMatches, visible) : visible);
  // Bound measurements even when the user has paged through thousands of sessions.
  useListMotion(scroll, tree.slice(0, 40).map(row => row.session.id).join(","),
    ":scope > .sidebar-session-tree:nth-child(-n+40)");
  const count = filterActive ? activeMatches.length : search ? total : Math.max(total, merged.length);
  const pinned = useMemo(() => new Set(props.pinnedIds), [props.pinnedIds]);

  const renderSession = ({ session, children }: SessionTreeNode<CatalogSession>): React.ReactNode => {
    const activity = projectSessionActivity({
      authoritativeStatus: session.status,
      locallyRunning: session.id === props.runningSessionId,
      needsInput: needsInput.has(session.id),
      stale: false,
    });
    const visualState = getSidebarSessionVisualState(activity);
    const child = Boolean(session.parentSessionId);
    const expanded = disclosure.expandedIds.has(session.id);
    return <div key={session.id} className="sidebar-session-tree">
      <SidebarSessionRow session={{
        id: session.id, title: session.title, agentType: session.agentType, workspacePath: session.cwd,
        visualState, statusLabel: SIDEBAR_SESSION_STATUS_LABELS[visualState],
        completedAt: sessionCompletedAt(session),
        active: props.selectedSessionId === session.id, pinned: pinned.has(session.id),
        child, expanded,
        occupiedExternally: session.agentType !== "codex" && session.occupancy === "owned-externally",
        canDelete: activity !== "running" && activity !== "needs-input",
      }} onSelect={() => props.onSelect(session)} onPin={child ? undefined : () => props.onPin(session.id)}
        onToggleChildren={children.length ? () => disclosure.toggle(session.id) : undefined}
        deleteLabel={child ? "删除子会话" : undefined} onDelete={anchor => props.onDelete(session, anchor)} />
      {expanded && children.length > 0 && <div className="all-sessions-children" role="group" aria-label={`${session.title}的子会话`}>
        {children.map(renderSession)}
      </div>}
    </div>;
  };

  const searchField = <label className="sidebar-search-field all-sessions-search">
    <Search size={15} aria-hidden="true" />
    <input aria-label="搜索所有 Agent 的会话" placeholder="搜索会话标题或正文" value={query}
      onChange={event => setQuery(event.target.value)} />
  </label>;
  return <>
    {props.searchAction ? <div className="sidebar-search-row">{searchField}{props.searchAction}</div> : searchField}
    <div className="sidebar-project-toolbar">
      <div className="sidebar-project-heading"><span className="sidebar-project-title">所有会话</span><span className="sidebar-project-count">{count}</span></div>
      <div className="sidebar-project-actions">
        {props.desktop ? <button type="button" className="ui-icon-button" title={filterActive ? "显示所有会话" : "仅看进行中和待确认"}
          aria-label="仅看进行中和待确认" aria-pressed={filterActive} onClick={() => setActiveOnly(value => !value)}>
          <SlidersHorizontal size={15} aria-hidden="true" />
        </button> : <span className="all-sessions-sort-label">进行中优先</span>}
        <SidebarRefreshButton loading={loading} error={error} subject="所有会话" onRefresh={() => void load(true)} />
      </div>
    </div>
    <div ref={scroll} className="app-sidebar-scroll all-sessions-list" aria-label="所有 Agent 会话" aria-busy={(loading || discovering) && !showingCache && !tree.length}
      onScroll={event => {
        const node = event.currentTarget;
        if (node.scrollTop > 0 && node.scrollHeight - node.scrollTop - node.clientHeight < 120) void load(false);
      }}>
      {error && <div role="alert" className="sidebar-load-error"><span>{error}</span><button onClick={() => void load(true)}>重试</button></div>}
      {(loading || discovering) && !tree.length && !showingCache && <p className="all-sessions-empty" role="status">正在加载所有会话…</p>}
      {(!loading || showingCache) && !discovering && !error && !tree.length && <p className="all-sessions-empty">{filterActive
        ? "当前列表没有进行中或待确认的会话" : normalized ? "没有匹配的会话" : "暂无会话，开始一个新任务吧"}</p>}
      {normalized && indexing && <p className="sidebar-cache-state" role="status">正在索引历史正文</p>}
      {tree.map(renderSession)}
      {nextCursor && <button className="all-sessions-more" disabled={loading} onClick={() => void load(false)}>{loading ? "正在加载…" : "加载更早的会话"}</button>}
      {discovering && tree.length > 0 ? <p className="sidebar-cache-state" role="status">正在后台同步会话…</p>
        : showingCache && <p className="sidebar-cache-state" role="status">{loading ? "显示缓存，正在后台更新…" : "当前显示缓存"}</p>}
    </div>
  </>;
}
