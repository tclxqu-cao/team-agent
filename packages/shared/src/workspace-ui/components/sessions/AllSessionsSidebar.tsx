import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useListMotion } from "../../../motion/layout";
import { Bot as BotIcon, CalendarDays, ChevronRight, Filter, ListCollapse, LoaderCircle, MessageSquare, Plus, Search, Users } from "lucide-react";
import {
  projectSessionActivity,
  type CatalogSession,
  type SessionCatalogPage,
} from "@agent/core/browser";
import { isPersonalAgentSessionId, type PersonalAgentBot } from "../../../contracts/personal-agent";
import type { CollaborationGroup } from "@agent/core/browser";
import { readSessionCatalogPage, mergeCatalogSessions, mergeCatalogReceipts, catalogPageSessions, catalogSessionReceipt, refreshCatalogWindow, orderAllSessions, type CatalogSessionReceipt } from "../../lib/sessions/all-sessions";
import { groupItemsByDate, normalizeSidebarSectionOrder, orderContentFilterSections, planContentFilterSections, sectionDragShift, sectionDropTarget, DEFAULT_SIDEBAR_SECTION_ORDER, type SidebarContentFilter as ContentFilter, type SidebarSectionKind } from "../../lib/sessions/unified-sidebar-groups";
import SidebarContentFilter from "./SidebarContentFilter";
import { readAllSessionsCache, writeAllSessionsCache } from "../../lib/sessions/all-sessions-cache";
import { usePageActive, isPageActive } from "../../lib/connection/page-activity";
import { sessionCompletedAt, getSidebarSessionVisualState, SIDEBAR_SESSION_STATUS_LABELS } from "../../lib/workspaces/sidebar-session-status";
import { collaborationRequest } from "../collaboration/client";
import SidebarSessionRow, { type SidebarDeleteAnchor } from "./SidebarSessionRow";
import SidebarRefreshButton from "./SidebarRefreshButton";
import SidebarScrollArea from "./SidebarScrollArea";
import { useSessionActivity } from "../../lib/session-execution/use-session-activity";
import { applySessionActivity } from "../../lib/session-execution/session-activity";
import { buildSessionTree, includeSessionAncestors, type SessionTreeNode } from "../../lib/sessions/session-tree";
import { useSessionDisclosure } from "../../lib/sessions/use-session-disclosure";
import { sessionCalendar } from "../../lib/sessions/session-list-display";
import { useUIStore } from "../../stores/uiStore";
import { confirmSentPreviews, useSessionPreviews } from "../../stores/sessionPreviewStore";
import "../../styles/all-sessions.css";

interface Props {
  cloudSessions?: React.ReactNode;
  selectedSessionId: string | null;
  runningSessionId: string | null;
  needsInput: string[];
  pinnedIds: string[];
  revision: number;
  pendingSession?: CatalogSessionReceipt | null;
  deletedSessionIds?: readonly string[];
  supersededSessionIds?: ReadonlySet<string>;
  searchOpen?: boolean;
  onCloseSearch?(): void;
  contentFilter?: ContentFilter;
  onContentFilterChange?(filter: ContentFilter): void;
  /** 点击 Bot 分组里的某个 Bot，在当前主会话区打开其 Bot 会话，不新开工作区标签页 */
  onOpenBot?(bot: PersonalAgentBot): void;
  /** 点击群聊分组里的某个群，在当前主会话区打开群聊，不新开工作区标签页 */
  onOpenGroup?(group: CollaborationGroup): void;
  /** 点击 Bot / 群聊 / 会话 分组标题右侧的「+」 */
  onCreateBot?(): void;
  onCreateGroup?(): void;
  selectedBotId?: string | null;
  selectedGroupId?: string | null;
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
  const [filterActive, setFilterActive] = useState(false);
  const [localContentFilter, setLocalContentFilter] = useState<ContentFilter>("all");
  const contentFilter = props.contentFilter ?? localContentFilter;
  const setContentFilter = props.onContentFilterChange ?? setLocalContentFilter;
  const [bots, setBots] = useState<PersonalAgentBot[]>([]);
  const [chatGroups, setChatGroups] = useState<CollaborationGroup[]>([]);
  const grouped = useUIStore(state => state.groupSessionsByDate);
  const previews = useUIStore(state => state.showSessionPreviews);
  const storedSectionOrder = useUIStore(state => state.sidebarSectionOrder);
  const moveSidebarSection = useUIStore(state => state.moveSidebarSection);
  const sectionOrder = normalizeSidebarSectionOrder(storedSectionOrder) ?? [...DEFAULT_SIDEBAR_SECTION_ORDER];
  const sentPreviews = useSessionPreviews(state => previews ? state : null);
  // Release the optimistic value only after the matching catalog row is rendered.
  useEffect(() => confirmSentPreviews(sessions), [sessions]);
  const { expandedIds: collapsed, toggle: toggleDate, collapseAll: expandDates } = useSessionDisclosure();
  const disclosure = useSessionDisclosure();
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [appending, setAppending] = useState(false);
  const [appendError, setAppendError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const requestQuery = useRef("");
  const refreshedRevision = useRef(`${props.revision}:${props.runningSessionId}`);
  const snapshot = useRef({ query: "", rows: initialCache?.data ?? [], cursor: null as string | null, expanded: false });
  const firstPageRequest = useRef<{ query: string; promise: Promise<SessionCatalogPage> } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const boundary = useRef<HTMLDivElement>(null);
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

  const load = useCallback(async (reset: boolean, quiet = false) => {
    if (!isPageActive() || (!reset && (request.current || !snapshot.current.cursor))) return;
    if (request.current && !request.current.signal.aborted && requestQuery.current === search) return;
    if (reset) request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    requestQuery.current = search;
    const previous = snapshot.current;
    // Viewport fill while the list is already on screen stays silent. A visible
    // skeleton here is what flashes the sidebar when a section is opened.
    if (!quiet) { setLoading(true); setAppending(!reset); }
    setError(null);
    if (!reset || previous.query !== search) setAppendError(null);
    if (reset && previous.query !== search) {
      const cached = search ? null : readAllSessionsCache();
      snapshot.current = { query: search, rows: cached?.data ?? [], cursor: null, expanded: false };
      setSessions(cached?.data ?? []); setTotal(cached?.total ?? 0); setNextCursor(null);
      setShowingCache(cached !== null);
    }
    const readPage = (cursor?: string) => collaborationRequest<SessionCatalogPage>({
      action: "sessionCatalog", query: search, limit: 20, searchContent: true, includePreview: true,
      ...(reset ? { backgroundRefresh: true } : { cursor }),
    }, { signal: controller.signal });
    try {
      let page: SessionCatalogPage;
      if (reset) {
        const pending = firstPageRequest.current;
        if (pending?.query === search) {
          page = await pending.promise;
        } else {
          const promise = readPage();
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
        page = await readSessionCatalogPage(readPage, controller.signal, previous.cursor ?? undefined);
      }
      for (const session of page.data) receipts.current.delete(session.id);
      const pageRows = catalogPageSessions(page);
      const nextWindow = reset && previous.query === search
        ? page.refreshing
          ? { rows: mergeCatalogSessions(previous.rows, pageRows), cursor: previous.expanded ? previous.cursor : previous.cursor ?? page.nextCursor }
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
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : "会话加载失败";
        if (reset) { setDiscovering(false); setIndexing(false); setError(message); }
        else setAppendError(message);
      }
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false); setAppending(false); }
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

  // Load Bots and groups alongside catalog sessions so the unified list can show all three types.
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const loadLists = () => {
      if (typeof window !== "undefined" && window.agentApi?.listPersonalAgents) {
        void window.agentApi.listPersonalAgents({ signal: controller.signal })
          .then(result => { if (!controller.signal.aborted) setBots(result.bots ?? []); })
          .catch(() => {});
      }
      void collaborationRequest<CollaborationGroup[]>({ action: "groups" }, { signal: controller.signal })
        .then(list => { if (!controller.signal.aborted) setChatGroups(Array.isArray(list) ? list.filter(g => !g.deletedAt) : []); })
        .catch(() => {});
    };
    loadLists();
    const timer = window.setInterval(loadLists, 30_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [active, props.revision]);

  const merged = applySessionActivity(mergeCatalogReceipts(sessions, [...receipts.current.values()], search), activity, search, true);
  const needsInput = new Set(props.needsInput);
  const activeIds = merged.filter(session => session.id === props.runningSessionId
    || (session.status === "running" && needsInput.has(session.id))).map(session => session.id);
  const ordered = orderAllSessions(merged, props.pinnedIds, activeIds);
  const normalized = query.trim().toLocaleLowerCase();
  const deleted = useMemo(() => new Set(props.deletedSessionIds), [props.deletedSessionIds]);
  const visible = ordered.filter(session => !deleted.has(session.id) && !props.supersededSessionIds?.has(session.id) && !isPersonalAgentSessionId(session.id));
  const activeMatches = filterActive ? visible.filter(session => session.status === "running" || activeIds.includes(session.id)) : [];
  const tree = buildSessionTree(filterActive ? includeSessionAncestors(activeMatches, visible) : visible);
  const calendar = sessionCalendar(new Date());
  const groups = grouped ? calendar.groupRows(tree) : null;
  // Running sessions lead the catalog. Stop scanning once we reach idle rows in the filtered view.
  const sessionListClosed = contentFilter === "all" && collapsed.has("type:session");
  const hasMore = !!nextCursor && (!filterActive || (activeMatches.length > 0 && activeMatches.length === visible.length))
    && !(grouped && collapsed.has("更早") && groups?.some(([label]) => label === "更早"));
  const canAppend = active && !sessionListClosed && (contentFilter === "all" || contentFilter === "session")
    && hasMore && !loading && !error && !appendError && query.trim() === search;
  useEffect(() => {
    const root = scroll.current;
    const target = boundary.current;
    if (!canAppend || !root || !target) return;
    // Re-arm after a head refresh or a short page that didn't fill the viewport.
    if (typeof IntersectionObserver === "undefined") {
      if (root.clientHeight && root.scrollHeight - root.scrollTop - root.clientHeight < 120) void load(false, root.scrollTop <= 0);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void load(false, root.scrollTop <= 0);
    }, { root, rootMargin: "0px 0px 120px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [canAppend, load, nextCursor]);
  // Bound measurements even when the user has paged through thousands of sessions.
  useListMotion(scroll, tree.slice(0, 40).map(row => row.session.id).join(","),
    ":scope > .sidebar-session-tree:nth-child(-n+40)");
  const sessionCount = filterActive ? activeMatches.length : search ? total : Math.max(total, merged.length);
  const pinned = useMemo(() => new Set(props.pinnedIds), [props.pinnedIds]);
  // Bot sessions are excluded from the ordinary catalog. Keep them independent of its search and pagination.
  const botSessions = useMemo(() => new Map(activity?.sessions
    .filter(session => isPersonalAgentSessionId(session.id)).map(session => [session.id, session])), [activity]);
  useEffect(() => confirmSentPreviews([...botSessions.values()]), [botSessions]);
  const visibleBots = useMemo(() => {
    const list = bots.filter(bot => !normalized || bot.name.toLocaleLowerCase().includes(normalized));
    return [...list].sort((a, b) => (botSessions.get(b.mainSessionId)?.updated ?? "").localeCompare(botSessions.get(a.mainSessionId)?.updated ?? ""));
  }, [bots, botSessions, normalized]);
  const visibleGroups = useMemo(() => {
    const list = chatGroups.filter(group => !normalized || group.name.toLocaleLowerCase().includes(normalized));
    return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [chatGroups, normalized]);
  const sections = orderContentFilterSections(planContentFilterSections({
    filter: contentFilter, botCount: visibleBots.length, groupCount: visibleGroups.length, sessionCount: tree.length,
  }), sectionOrder);
  const sectionDrag = useRef<{
    kind: SidebarSectionKind;
    pointerId: number;
    startY: number;
    captured?: boolean;
    target?: SidebarSectionKind;
    rows?: { id: string; top: number; bottom: number }[];
  } | null>(null);
  const [sectionDragPreview, setSectionDragPreview] = useState<{ source: SidebarSectionKind; target: SidebarSectionKind } | null>(null);
  const canReorderSections = sections.length > 1;
  const measureSectionRows = () => Array.from(scroll.current?.querySelectorAll<HTMLElement>("[data-sidebar-section]") ?? [], row => {
    const box = row.getBoundingClientRect();
    return { id: row.dataset.sidebarSection ?? "", top: box.top, bottom: box.bottom };
  }).filter(row => row.id);
  const sectionTargetAt = (clientY: number, startY: number) => {
    if (Math.abs(clientY - startY) < 4) return;
    const rows = sectionDrag.current?.rows ?? measureSectionRows();
    const target = sectionDropTarget(rows, clientY);
    return target && (DEFAULT_SIDEBAR_SECTION_ORDER as readonly string[]).includes(target) ? target as SidebarSectionKind : undefined;
  };
  const beginSectionDrag = (event: ReactPointerEvent<HTMLButtonElement>, kind: SidebarSectionKind) => {
    if (!canReorderSections || !event.isPrimary || event.button !== 0 || sectionDrag.current) return;
    sectionDrag.current = { kind, pointerId: event.pointerId, startY: event.clientY };
  };
  const trackSectionDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = sectionDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.captured) {
      if (Math.abs(event.clientY - drag.startY) < 4) return;
      drag.captured = true;
      drag.rows = measureSectionRows();
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const target = sectionTargetAt(event.clientY, drag.startY);
    if (target !== drag.target) {
      drag.target = target;
      setSectionDragPreview(target ? { source: drag.kind, target } : null);
    }
  };
  const finishSectionDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = sectionDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const target = drag.target ?? sectionTargetAt(event.clientY, drag.startY);
    sectionDrag.current = null;
    setSectionDragPreview(null);
    if (target && target !== drag.kind) moveSidebarSection(drag.kind, target);
  };
  const cancelSectionDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (sectionDrag.current?.pointerId !== event.pointerId) return;
    sectionDrag.current = null;
    setSectionDragPreview(null);
  };
  const hasVisibleItems = sections.length > 0;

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
      <SidebarSessionRow showCompactAgent={false} session={{
        id: session.id, title: session.title, agentType: session.agentType, workspacePath: session.cwd,
        visualState, statusLabel: SIDEBAR_SESSION_STATUS_LABELS[visualState],
        completedAt: sessionCompletedAt(session),
        active: props.selectedSessionId === session.id, pinned: pinned.has(session.id),
        child, expanded,
        occupiedExternally: session.agentType !== "codex" && session.occupancy === "owned-externally",
        canDelete: activity !== "running" && activity !== "needs-input",
      }} preview={previews ? {
        text: sentPreviews?.get(session.id)?.text ?? session.lastUserMessage,
        dateTime: session.updated, time: calendar.time(session.updated, grouped),
      } : undefined}
        onSelect={() => props.onSelect(session)} onPin={child ? undefined : () => props.onPin(session.id)}
        onToggleChildren={children.length ? () => disclosure.toggle(session.id) : undefined}
        deleteLabel={child ? "删除子会话" : undefined} onDelete={anchor => props.onDelete(session, anchor)} />
      {expanded && children.length > 0 && <div className="all-sessions-children" role="group" aria-label={`${session.title}的子会话`}>
        {children.map(renderSession)}
      </div>}
    </div>;
  };

  const renderBot = (bot: PersonalAgentBot) => {
    const session = botSessions.get(bot.mainSessionId);
    const updated = session?.updated;
    const visualState = getSidebarSessionVisualState(projectSessionActivity({
      authoritativeStatus: session?.status ?? "idle",
      locallyRunning: bot.mainSessionId === props.runningSessionId,
      needsInput: needsInput.has(bot.mainSessionId), stale: false,
    }));
    return <SidebarSessionRow showCompactAgent={false} key={`bot:${bot.id}`} session={{
      id: bot.mainSessionId, title: bot.name, visualState, statusLabel: SIDEBAR_SESSION_STATUS_LABELS[visualState],
      occupiedExternally: false, canDelete: false, active: props.selectedBotId === bot.id,
    }} preview={previews ? {
      text: sentPreviews?.get(bot.mainSessionId)?.text ?? session?.lastUserMessage,
      dateTime: updated ?? "", time: updated ? calendar.time(updated, grouped) : "",
    } : undefined}
      previewAvatar={status => <span className="session-preview-avatar kind-bot">
        {bot.avatarDataUrl ? <img src={bot.avatarDataUrl} alt="" /> : <BotIcon size={18} aria-hidden="true" />}
        {status}
      </span>}
      onSelect={() => props.onOpenBot?.(bot)} />;
  };

  const renderGroup = (group: CollaborationGroup) => <SidebarSessionRow showCompactAgent={false} key={`group:${group.id}`} session={{
    id: group.id, title: group.name, visualState: "completed", statusLabel: "群聊",
    occupiedExternally: false, canDelete: false, active: props.selectedGroupId === group.id,
  }} preview={previews ? {
    text: `群聊 · ${group.members?.length ?? 0} 位成员`,
    dateTime: group.createdAt, time: calendar.time(group.createdAt, grouped),
  } : undefined}
    previewAvatar={<span className="session-preview-avatar kind-group"><Users size={18} aria-hidden="true" /></span>}
    onSelect={() => props.onOpenGroup?.(group)} />;

  const renderDatedExtras = <T,>(kind: "bot" | "group", items: readonly T[], getUpdated: (item: T) => string | undefined, renderItem: (item: T) => ReactNode) => {
    const buckets = groupItemsByDate(items, getUpdated);
    return buckets.map(bucket => {
      if (!grouped || !bucket.label) return <Fragment key={`${kind}-${bucket.key}`}>{bucket.items.map(renderItem)}</Fragment>;
      const collapseKey = `sub:${kind}:${bucket.key}`;
      const expanded = !collapsed.has(collapseKey);
      return <Fragment key={`${kind}-${bucket.key}`}>
        <button type="button" className="session-date-subheading" aria-expanded={expanded} onClick={() => toggleDate(collapseKey)}>
          <ChevronRight size={11} aria-hidden="true" />{bucket.label}
        </button>
        {expanded ? bucket.items.map(renderItem) : null}
      </Fragment>;
    });
  };

  const renderSessionsBody = (nested: boolean) => groups
    ? groups.map(([label, rows]) => {
      const key = nested ? `sub:session:${label}` : label;
      const expanded = !collapsed.has(key);
      return <Fragment key={key}>
        <button type="button" className={nested ? "session-date-subheading" : "session-date-heading"}
          aria-expanded={expanded} onClick={() => toggleDate(key)}>
          <ChevronRight size={nested ? 11 : 14} aria-hidden="true" />{label}
        </button>
        {expanded && rows.map(renderSession)}
      </Fragment>;
    })
    : tree.map(renderSession);

  const renderTypeHeading = (section: ReturnType<typeof planContentFilterSections>[number]) => {
    const expanded = !collapsed.has(section.key);
    const nudge = (direction: -1 | 1) => {
      const index = sectionOrder.indexOf(section.kind);
      const target = sectionOrder[index + direction];
      if (target) moveSidebarSection(section.kind, target);
    };
    const sectionIcon = section.kind === "bot" ? <BotIcon size={15} aria-hidden="true" />
      : section.kind === "group" ? <Users size={15} aria-hidden="true" />
        : <MessageSquare size={15} aria-hidden="true" />;
    return <div className="unified-group-heading-line" key={`heading:${section.key}`}>
      <button type="button" className={`session-date-heading${canReorderSections ? " is-reorderable" : ""}`} aria-expanded={expanded}
        title={canReorderSections ? "上下拖动排序" : undefined}
        onClick={() => toggleDate(section.key)}
        onPointerDown={canReorderSections ? event => beginSectionDrag(event, section.kind) : undefined}
        onPointerMove={canReorderSections ? trackSectionDrag : undefined}
        onPointerUp={canReorderSections ? finishSectionDrag : undefined}
        onPointerCancel={canReorderSections ? cancelSectionDrag : undefined}
        onLostPointerCapture={canReorderSections ? cancelSectionDrag : undefined}
        onKeyDown={canReorderSections ? event => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          nudge(event.key === "ArrowUp" ? -1 : 1);
        } : undefined}>
        <ChevronRight size={14} aria-hidden="true" />
        <span className={`unified-type-icon ${section.kind}`}>{sectionIcon}</span>
        <span>{section.label}</span>
      </button>
      {section.kind !== "session" && section.createLabel ? <button type="button" className="unified-group-add"
        aria-label={section.createLabel} title={section.createLabel}
        onClick={() => section.kind === "bot" ? props.onCreateBot?.()
          : props.onCreateGroup?.()}>
        <Plus size={14} aria-hidden="true" />
      </button> : null}
    </div>;
  };

  const renderBody = () => {
    // Pure session view (or default list without Bot/Group sections) keeps the existing session layout unchanged.
    const onlySessions = sections.length === 1 && sections[0].kind === "session";
    if (onlySessions) return renderSessionsBody(false);
    const shifts = sectionDragPreview ? sectionDragShift(sectionDrag.current?.rows ?? [], sectionDragPreview.source, sectionDragPreview.target) : {};
    return sections.map(section => {
      const expanded = !collapsed.has(section.key);
      const shift = shifts[section.kind] ?? 0;
      return <div key={section.key} className={`unified-section${sectionDragPreview?.source === section.kind ? " is-dragging" : ""}`}
        data-sidebar-section={section.kind} style={shift ? { transform: `translateY(${shift}px)` } : undefined}>
        {renderTypeHeading(section)}
        {expanded && (section.kind === "bot"
          ? renderDatedExtras("bot", visibleBots, bot => botSessions.get(bot.mainSessionId)?.updated, renderBot)
          : section.kind === "group"
            ? renderDatedExtras("group", visibleGroups, group => group.createdAt, renderGroup)
            : renderSessionsBody(true))}
      </div>;
    });
  };

  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (props.searchOpen) searchInput.current?.focus();
    else setQuery("");
  }, [props.searchOpen]);

  const searchField = <label className="sidebar-search-field all-sessions-search">
    <Search size={15} aria-hidden="true" />
    <input ref={searchInput} aria-label="搜索所有 Agent 的会话" placeholder="搜索会话标题或正文" value={query}
      onChange={event => setQuery(event.target.value)}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); props.onCloseSearch?.(); } }} />
  </label>;
  return <>
    {props.searchOpen && searchField}
    <div className="sidebar-project-toolbar">
      <div className="sidebar-project-heading"><span className="sidebar-project-title">工作区</span></div>
      <div className="sidebar-project-actions">
        <SidebarContentFilter value={contentFilter} onChange={setContentFilter} counts={{
          all: Math.max(sessionCount, tree.length) + visibleBots.length + visibleGroups.length,
          bot: visibleBots.length, group: visibleGroups.length, session: sessionCount,
        }} />
        <button type="button" className="ui-icon-button" title={previews ? "隐藏头像和预览" : "显示头像和预览"}
          aria-label="紧凑列表" aria-pressed={!previews} onClick={() => useUIStore.getState().setShowSessionPreviews(!previews)}>
          <ListCollapse size={16} aria-hidden="true" />
        </button>
        <button type="button" className="ui-icon-button" title={grouped ? "取消日期分组" : "按日期分组"}
          aria-label="取消日期分组" aria-pressed={!grouped} onClick={() => {
            expandDates();
            useUIStore.getState().setGroupSessionsByDate(!grouped);
          }}>
          <CalendarDays size={16} aria-hidden="true" />
        </button>
        <button type="button" className="ui-icon-button" title={filterActive ? "显示所有会话" : "仅看进行中和待确认"}
          aria-label="仅看进行中和待确认" aria-pressed={filterActive} onClick={() => setFilterActive(value => !value)}>
          <Filter size={16} aria-hidden="true" />
        </button>
        <SidebarRefreshButton loading={loading} error={error} subject="所有会话" onRefresh={() => void load(true)} />
      </div>
    </div>
    <SidebarScrollArea ref={scroll} className={`all-sessions-list${sectionDragPreview ? " is-reordering" : ""}`} aria-label="所有 Agent 会话" aria-busy={(loading || discovering) && !showingCache && !hasVisibleItems}
      onScroll={event => {
        const node = event.currentTarget;
        if (canAppend && node.scrollTop > 0 && node.scrollHeight - node.scrollTop - node.clientHeight < 120) void load(false);
      }}>
      {props.cloudSessions}
      {error && <div role="alert" className="sidebar-load-error"><span>{error}</span><button onClick={() => void load(true)}>重试</button></div>}
      {(loading || discovering) && !hasVisibleItems && !showingCache && <p className="all-sessions-empty" role="status">正在加载所有会话…</p>}
      {(!loading || showingCache) && !discovering && !error && !hasVisibleItems && <p className="all-sessions-empty">{
        contentFilter === "bot" ? (normalized ? "没有匹配的 Bot" : "暂无 Bot，切换「全部」后点 Bot 分组右侧 + 新增")
          : contentFilter === "group" ? (normalized ? "没有匹配的群聊" : "暂无群聊，切换「全部」后点群聊分组右侧 + 新增")
            : filterActive ? "当前列表没有进行中或待确认的会话"
              : normalized ? "没有匹配的会话" : "暂无会话，开始一个新任务吧"
      }</p>}
      {normalized && indexing && <p className="sidebar-cache-state" role="status">正在索引历史正文</p>}
      {renderBody()}
      {!sessionListClosed && (contentFilter === "all" || contentFilter === "session") && hasMore && <div ref={boundary} className="all-sessions-boundary">
        {appending && <div className="all-sessions-loading" role="status">
          <div className="session-preview-skeleton" aria-hidden="true"><i /><i /><i /></div>
          <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />正在加载更早的会话…
        </div>}
        {appendError && <div role="alert" className="sidebar-load-error"><span>{appendError}</span>
          <button type="button" disabled={loading} onClick={() => void load(false)}>重试</button></div>}
      </div>}
      {discovering && hasVisibleItems ? <p className="sidebar-cache-state" role="status">正在后台同步会话…</p>
        : showingCache && <p className="sidebar-cache-state" role="status">{loading ? "显示缓存，正在后台更新…" : "当前显示缓存"}</p>}
    </SidebarScrollArea>
  </>;
}
