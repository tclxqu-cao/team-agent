import { WorkspaceRequests } from "./workspace-requests";
import { isPageActive } from "../connection/page-activity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { initialSessionNavigation } from "./dashboard-session-navigation";
import {
  fetchEngineThreadIndex, activeThreadSession, switchEngineThreadEntry, type EngineThreadIndex,
} from "../sessions/engine-thread-index";
import { orderSessionsForAgent } from "./sidebar-session-sort";
import { EMPTY_SIDEBAR_SELECTION, type SidebarSelection } from "./sidebar-selection";
import type { AgentApi, AgentType, AgentWorkspace, UnifiedSessionSummary, WorkspacePage } from "../../../contracts/agent-api";
import {
  emptyAgentWorkspacePartition,
  isSessionOnlyWorkspace,
  preservePendingNativeSession,
  readAgentWorkspaceCache,
  refreshCachedRunningSessionPages,
  reconcileSessionPage,
  reconcileSessionNextCursor,
  reconcileWorkspacePage,
  writeAgentWorkspaceCache,
  type AgentWorkspaceCache,
} from "./agent-workspace-cache";
import { useUIStore } from "../../stores/uiStore";
import { collectSessionSubtree } from "../sessions/session-tree";
import { type Project, type Session, buildCachedSessionState, workspaceToProject } from "./workspace-session-state";

interface WorkspaceCatalogOptions {
  allSessionsLayout: boolean;
  getApi(): Pick<AgentApi, "listAgentWorkspaces" | "listAgentWorkspaceSessions" | "listChildSessions" | "checkProjectPath"> | undefined;
  activateConversation(activateMainConversation: boolean): void;
  clearTodos(): void;
}

export type WorkspaceCatalog = ReturnType<typeof useWorkspaceCatalog>;

/** One partition per agent. A request may publish only into the partition it started in. */
export function useWorkspaceCatalog({ allSessionsLayout, getApi, activateConversation, clearTodos }: WorkspaceCatalogOptions) {
  const [initialWorkspaceCache] = useState(readAgentWorkspaceCache);
  const [initialNavigation] = useState(() => initialSessionNavigation(
    typeof window === "undefined" ? "" : window.location.search, initialWorkspaceCache.activeAgent,
  ));
  const initialAgent = initialNavigation.agentType;
  const initialPartition = initialWorkspaceCache.agents[initialAgent] ?? emptyAgentWorkspacePartition();
  const [initialSessionState] = useState(() => buildCachedSessionState(
    initialPartition.sessions as Record<string, { data: Session[]; loaded: boolean }>,
    initialAgent,
  ));
  const workspaceCacheRef = useRef<AgentWorkspaceCache>(initialWorkspaceCache);
  const [activeAgent, setActiveAgent] = useState<AgentType>(initialAgent);
  const activeAgentRef = useRef(activeAgent);
  activeAgentRef.current = activeAgent;
  const [projects, setProjects] = useState<Project[]>(
    initialPartition.workspaces.map(workspaceToProject),
  );
  const [workspaceNextCursor, setWorkspaceNextCursor] = useState<string | null>(initialPartition.nextCursor);
  const [workspaceWatermark, setWorkspaceWatermark] = useState<string | null>(initialPartition.watermark);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [workspaceStale, setWorkspaceStale] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  const [sessionsByProject, setSessionsByProject] = useState<Record<string, Session[]>>(initialSessionState.roots);

  /** Child sessions keyed by parentSessionId */
  const [childSessionsByParent, setChildSessionsByParent] = useState<Record<string, Session[]>>(initialSessionState.children);
  const sessionsByProjectRef = useRef(sessionsByProject);
  const childSessionsByParentRef = useRef(childSessionsByParent);
  sessionsByProjectRef.current = sessionsByProject;
  childSessionsByParentRef.current = childSessionsByParent;
  /** Projects whose sessions have completed at least one successful load. */
  const [loadedProjectIds, setLoadedProjectIds] = useState<Set<string>>(initialSessionState.projectIds);
  const [loadingProjectIds, setLoadingProjectIds] = useState<Set<string>>(new Set());
  const [projectSessionErrors, setProjectSessionErrors] = useState<Record<string, string>>({});
  const [staleProjectIds, setStaleProjectIds] = useState<Set<string>>(new Set());
  const [sessionNextCursors, setSessionNextCursors] = useState<Record<string, string | null>>(
    Object.fromEntries(Object.entries(initialPartition.sessions).map(([id, entry]) => [id, entry.nextCursor])),
  );
  const [requests] = useState(() => new WorkspaceRequests());
  useEffect(() => () => requests.reset(), [requests]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(initialPartition.selectedWorkspaceId);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() =>
    initialNavigation.explicit || useUIStore.getState().navigationLayout === "all-sessions" ? null : initialPartition.selectedSessionId,
  );
  const [createdSessionReceipt, setCreatedSessionReceipt] = useState<Session | null>(null);
  const createdSessionReceiptRef = useRef<Session | null>(null);
  createdSessionReceiptRef.current = createdSessionReceipt;

  // Engine threads: sessions that were joined by an in-session engine switch
  // fold under one conversation in the sidebar and open with merged history.
  const [engineThreadIndex, setEngineThreadIndex] = useState<EngineThreadIndex | null>(null);
  const engineThreadIndexRef = useRef<EngineThreadIndex | null>(null);
  const engineThreadRequestRef = useRef(0);
  engineThreadIndexRef.current = engineThreadIndex;
  const supersededSessionIds = useMemo(() => new Set(
    [...(engineThreadIndex ?? [])].filter(([id, thread]) => thread.currentSessionId !== id).map(([id]) => id),
  ), [engineThreadIndex]);
  const refreshEngineThreadIndex = useCallback(async () => {
    const requestId = ++engineThreadRequestRef.current;
    try {
      const index = await fetchEngineThreadIndex();
      if (requestId !== engineThreadRequestRef.current) return engineThreadIndexRef.current;
      engineThreadIndexRef.current = index;
      setEngineThreadIndex(index);
      return index;
    } catch { return engineThreadIndexRef.current; }
  }, []);
  useEffect(() => {
    void refreshEngineThreadIndex();
    let requestInFlight = false;
    const refresh = () => {
      if (!isPageActive() || requestInFlight) return;
      requestInFlight = true;
      void refreshEngineThreadIndex().finally(() => { requestInFlight = false; });
    };
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [refreshEngineThreadIndex]);

  const selectedProjectIdRef = useRef(selectedProjectId);
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedProjectIdRef.current = selectedProjectId;
  selectedSessionIdRef.current = selectedSessionId;

  /** Set of project IDs whose session list is expanded */
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    new Set(initialPartition.expandedWorkspaceIds),
  );
  /** Project IDs whose working directory path no longer exists on disk */
  const [invalidProjectIds, setInvalidProjectIds] = useState<Set<string>>(new Set());

  // Async requests and subscriptions must see the latest committed selection.
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const invalidProjectsRef = useRef(invalidProjectIds);
  invalidProjectsRef.current = invalidProjectIds;
  const loadedProjectIdsRef = useRef(loadedProjectIds);
  loadedProjectIdsRef.current = loadedProjectIds;
  const loadingProjectIdsRef = useRef(loadingProjectIds);
  loadingProjectIdsRef.current = loadingProjectIds;
  const sidebarScrollRef = useRef<HTMLDivElement | null>(null);

  const [allSessionsRevision, setAllSessionsRevision] = useState(0);

  useEffect(() => {
    const workspaces: AgentWorkspace[] = projects.map((project, order) => ({
      agentType: activeAgent,
      workspaceId: project.id,
      name: project.name,
      roots: project.description ? [project.description] : [],
      order,
      updatedAt: project.updated || undefined,
      source: project.source ?? (project.agentType === "claude-code" ? "derived" : "native"),
      canCreateSession: project.canCreateSession,
    }));
    const sessions = Object.fromEntries(projects.map((project) => [project.id, {
      data: collectSessionSubtree(sessionsByProject[project.id] ?? [], childSessionsByParent),
      nextCursor: sessionNextCursors[project.id] ?? null,
      loaded: loadedProjectIds.has(project.id),
    }]));
    const cache: AgentWorkspaceCache = {
      ...workspaceCacheRef.current,
      version: 2,
      activeAgent,
      agents: {
        ...workspaceCacheRef.current.agents,
        [activeAgent]: {
          workspaces,
          nextCursor: workspaceNextCursor,
          watermark: workspaceWatermark,
          expandedWorkspaceIds: [...expandedProjects],
          selectedWorkspaceId: selectedProjectId,
          selectedSessionId,
          sidebarScrollTop: sidebarScrollRef.current?.scrollTop ?? 0,
          sessions,
        },
      },
    };
    workspaceCacheRef.current = cache;
    writeAgentWorkspaceCache(cache);
  }, [
    activeAgent,
    childSessionsByParent,
    expandedProjects,
    loadedProjectIds,
    projects,
    selectedProjectId,
    selectedSessionId,
    sessionNextCursors,
    sessionsByProject,
    workspaceNextCursor,
    workspaceWatermark,
  ]);

  const applySidebarSelection = (selection: SidebarSelection, activateMainConversation = true) => {
    activateConversation(activateMainConversation);
    const entry = selection.sessionId ? engineThreadIndexRef.current?.get(selection.sessionId) : undefined;
    const active = entry ? activeThreadSession(entry) : undefined;
    if (active) {
      selection = { ...selection, sessionId: active.id };
      setCreatedSessionReceipt(active as unknown as Session);
    }
    selectedProjectIdRef.current = selection.projectId;
    selectedSessionIdRef.current = selection.sessionId;
    setSelectedProjectId(selection.projectId);
    setSelectedSessionId(selection.sessionId);
    if (!selection.sessionId) clearTodos();
  };

  const handleAgentChange = (agentType: AgentType, restoreCachedSelection = false) => {
    if (agentType === activeAgentRef.current && !restoreCachedSelection) return;
    const currentAgent = activeAgentRef.current;
    const currentPartition = workspaceCacheRef.current.agents[currentAgent];
    if (currentPartition) {
      workspaceCacheRef.current = {
        ...workspaceCacheRef.current,
        agents: {
          ...workspaceCacheRef.current.agents,
          [currentAgent]: {
            ...currentPartition,
            sidebarScrollTop: sidebarScrollRef.current?.scrollTop ?? currentPartition.sidebarScrollTop,
          },
        },
      };
    }
    const partition = workspaceCacheRef.current.agents[agentType] ?? emptyAgentWorkspacePartition();
    const cachedSessions = buildCachedSessionState(
      partition.sessions as Record<string, { data: Session[]; loaded: boolean }>,
      agentType,
    );
    const nextProjects = partition.workspaces.map(workspaceToProject);
    requests.reset();
    activeAgentRef.current = agentType;
    projectsRef.current = nextProjects;
    setActiveAgent(agentType);
    setProjects(nextProjects);
    setWorkspaceNextCursor(partition.nextCursor);
    setWorkspaceWatermark(partition.watermark);
    setWorkspaceLoading(false);
    setWorkspaceStale(false);
    setWorkspaceError(null);
    sessionsByProjectRef.current = cachedSessions.roots;
    childSessionsByParentRef.current = cachedSessions.children;
    setSessionsByProject(cachedSessions.roots);
    setChildSessionsByParent(cachedSessions.children);
    setLoadedProjectIds(cachedSessions.projectIds);
    loadedProjectIdsRef.current = cachedSessions.projectIds;
    setLoadingProjectIds(new Set());
    loadingProjectIdsRef.current = new Set();
    setProjectSessionErrors({});
    setStaleProjectIds(new Set());
    setSessionNextCursors(Object.fromEntries(
      Object.entries(partition.sessions).map(([id, entry]) => [id, entry.nextCursor]),
    ));
    setExpandedProjects(new Set(partition.expandedWorkspaceIds));
    setInvalidProjectIds(new Set());
    applySidebarSelection({
      projectId: partition.selectedWorkspaceId,
      sessionId: partition.selectedSessionId,
    });
    const shouldRestoreScroll = requests.begin("scroll");
    window.requestAnimationFrame(() => {
      if (shouldRestoreScroll() && sidebarScrollRef.current) sidebarScrollRef.current.scrollTop = partition.sidebarScrollTop;
    });
    if (!allSessionsLayout) {
      void loadProjects(agentType, {
        refresh: partition.workspaces.length > 0,
        since: partition.watermark,
        refreshLoadedSessions: !allSessionsLayout,
      });
    }
  };

  async function loadProjects(
    agentType: AgentType = activeAgentRef.current,
    options: {
      refresh?: boolean;
      cursor?: string | null;
      since?: string | null;
      refreshLoadedSessions?: boolean;
    } = {},
  ) {
    const agentApi = getApi();
    if (!agentApi) return;
    if (agentType !== activeAgentRef.current) return;
    const isCurrent = requests.begin("directories");
    setWorkspaceLoading(true);
    setWorkspaceError(null);
    try {
      const page = await agentApi.listAgentWorkspaces(agentType, {
        cursor: options.cursor,
        limit: 50,
        refresh: options.refresh,
        since: options.refresh ? (options.since ?? workspaceWatermark) : null,
      });
      if (!isCurrent()) return;
      const current = projectsRef.current.map((project, order): AgentWorkspace => ({
        agentType,
        workspaceId: project.id,
        name: project.name,
        roots: project.description ? [project.description] : [],
        order,
        updatedAt: project.updated,
        source: project.source ?? (agentType === "claude-code" ? "derived" : "native"),
        canCreateSession: project.canCreateSession,
      }));
      const workspaces = reconcileWorkspacePage(current, page, !options.cursor,
        selectedSessionIdRef.current ? selectedProjectIdRef.current : null);
      const list = workspaces.map(workspaceToProject);
      projectsRef.current = list;
      setProjects(list);
      setWorkspaceNextCursor(page.nextCursor);
      setWorkspaceWatermark(page.watermark);
      setWorkspaceStale(page.stale === true);
      const projectIds = new Set(list.map((project) => project.id));
      const restoredProjectId = selectedProjectIdRef.current;
      if (restoredProjectId && !projectIds.has(restoredProjectId)) {
        applySidebarSelection(EMPTY_SIDEBAR_SELECTION);
      }
      const cachedProjectIds = new Set(
        [...loadedProjectIdsRef.current].filter((projectId) => projectIds.has(projectId)),
      );
      if (restoredProjectId && projectIds.has(restoredProjectId)) {
        cachedProjectIds.add(restoredProjectId);
      }
      setSessionsByProject((prev) => Object.fromEntries(
        Object.entries(prev).filter(([projectId]) => projectIds.has(projectId)),
      ));
      setLoadedProjectIds((prev) => {
        const next = new Set([...prev].filter((projectId) => projectIds.has(projectId)));
        loadedProjectIdsRef.current = next;
        return next;
      });
      setLoadingProjectIds((prev) => {
        const next = new Set([...prev].filter((projectId) => projectIds.has(projectId)));
        loadingProjectIdsRef.current = next;
        return next;
      });
      setProjectSessionErrors((prev) => Object.fromEntries(
        Object.entries(prev).filter(([projectId]) => projectIds.has(projectId)),
      ));

      // The combined list does not render workspace validity or directory rows.
      if (allSessionsLayout) return;
      const invalid = new Set<string>();
      await Promise.all(list.map(async (project) => {
        if (project.description && !(await agentApi.checkProjectPath(project.description))) {
          invalid.add(project.id);
        }
      }));
      if (!isCurrent()) return;
      setInvalidProjectIds(invalid);

      // Cached rows render immediately; page one then refreshes in place.
      if (options.refreshLoadedSessions !== false && !allSessionsLayout) {
        for (const projectId of cachedProjectIds) {
          if (invalid.has(projectId) || loadingProjectIdsRef.current.has(projectId)) continue;
          void loadSessions(projectId, { refresh: true, background: true });
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (projectsRef.current.length > 0) setWorkspaceStale(true);
      setWorkspaceError(error instanceof Error ? error.message : "目录加载失败");
    } finally {
      if (isCurrent()) {
        setWorkspaceLoading(false);
      }
    }
  }

  // A local creation or deletion takes precedence over any older page still in flight.
  function invalidateProjectSessions(agentType: AgentType, projectId: string) {
    if (agentType !== activeAgentRef.current) return;
    requests.invalidateSessions(projectId);
    const loading = new Set(loadingProjectIdsRef.current);
    loading.delete(projectId);
    loadingProjectIdsRef.current = loading;
    setLoadingProjectIds(loading);
  }

  async function loadSessions(
    projectId: string,
    options: {
      refresh?: boolean;
      background?: boolean;
      force?: boolean;
      cursor?: string | null;
      pendingSession?: Session;
    } = {},
  ) {
    const agentApi = getApi();
    if (!agentApi) return;
    // Directly opened sessions can have a local presentation workspace that
    // the native runtime cannot list. Their history is refreshed by ChatView.
    if (isSessionOnlyWorkspace(workspaceCacheRef.current.agents[activeAgentRef.current]?.workspaces
      .find(workspace => workspace.workspaceId === projectId))) return;
    if (!options.force && (options.cursor || options.background) && loadingProjectIdsRef.current.has(projectId)) return;
    const agentType = activeAgentRef.current;
    const isCurrent = requests.begin(`sessions:${projectId}`);
    setLoadingProjectIds((prev) => {
      const next = new Set(prev).add(projectId);
      loadingProjectIdsRef.current = next;
      return next;
    });
    setProjectSessionErrors((prev) => {
      if (!(projectId in prev)) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });

    try {
      const firstPage = await agentApi.listAgentWorkspaceSessions(agentType, projectId, {
        cursor: options.cursor,
        limit: 20,
        refresh: options.refresh,
      }) as WorkspacePage<Session>;
      if (!isCurrent()) return;

      const existingRoots = sessionsByProjectRef.current[projectId] ?? [];
      const pendingSession = options.pendingSession
        ? {
            ...options.pendingSession,
            projectId,
          }
        : undefined;
      const currentRoots = pendingSession
        ? [pendingSession, ...existingRoots.filter((session) => session.id !== pendingSession.id)]
        : existingRoots;
      const current = collectSessionSubtree(currentRoots, childSessionsByParentRef.current);
      const publishPage = (page: WorkspacePage<Session>) => {
        if (!isCurrent()) return;
        const list = reconcileSessionPage(current, page, !options.cursor,
          selectedProjectIdRef.current === projectId ? selectedSessionIdRef.current : null)
          .map((session) => ({ ...session, projectId: session.projectId ?? projectId }));
        const refreshedRoots = orderSessionsForAgent(
          list.filter((session) => !session.parentSessionId),
          agentType,
        );
        const activeProjectId = selectedProjectIdRef.current;
        const activeSessionId = selectedSessionIdRef.current;
        const roots = preservePendingNativeSession(refreshedRoots, pendingSession) as Session[];
        if (
          activeProjectId === projectId
          && activeSessionId
          && createdSessionReceiptRef.current?.id !== activeSessionId
          // Engine-switch thread members live in other rails' discovery; never
          // clear the selection just because this rail's page lacks them.
          && !engineThreadIndexRef.current?.has(activeSessionId)
          && !list.some((session) => session.id === activeSessionId)
          && !roots.some((session) => session.id === activeSessionId)
        ) {
          applySidebarSelection(EMPTY_SIDEBAR_SELECTION);
        }
        const freshChildGroups: Record<string, Session[]> = {};
        for (const child of list.filter((session) => session.parentSessionId)) {
          (freshChildGroups[child.parentSessionId!] ??= []).push(child);
        }
        for (const children of Object.values(freshChildGroups)) {
          children.sort((left, right) => left.created.localeCompare(right.created));
        }

        setSessionNextCursors((prev) => ({
          ...prev,
          [projectId]: reconcileSessionNextCursor(current, page, !options.cursor, prev[projectId]),
        }));
        setStaleProjectIds((prev) => {
          const next = new Set(prev);
          if (page.stale) next.add(projectId); else next.delete(projectId);
          return next;
        });
        const nextSessionsByProject = { ...sessionsByProjectRef.current, [projectId]: roots };
        const nextChildSessionsByParent = { ...childSessionsByParentRef.current };
        for (const session of current) delete nextChildSessionsByParent[session.id];
        for (const [rootId, children] of Object.entries(freshChildGroups)) {
          nextChildSessionsByParent[rootId] = children;
        }
        sessionsByProjectRef.current = nextSessionsByProject;
        childSessionsByParentRef.current = nextChildSessionsByParent;
        setSessionsByProject(nextSessionsByProject);
        setChildSessionsByParent(nextChildSessionsByParent);
        setLoadedProjectIds((prev) => {
          const next = new Set(prev).add(projectId);
          loadedProjectIdsRef.current = next;
          return next;
        });
      };
      // Publish the newest head before reconciling running rows on older pages.
      publishPage(firstPage);
      if (options.refresh && !options.cursor) {
        const page = await refreshCachedRunningSessionPages(current, firstPage,
          cursor => agentApi.listAgentWorkspaceSessions(agentType, projectId, {
            cursor, limit: 200, refresh: false,
          }) as Promise<WorkspacePage<Session>>, pendingSession?.id);
        if (page !== firstPage) publishPage(page);
      }
    } catch (error) {
      if (!isCurrent()) return;
      setStaleProjectIds((prev) => new Set(prev).add(projectId));
      setProjectSessionErrors((prev) => ({
        ...prev,
        [projectId]: error instanceof Error ? error.message : "会话加载失败",
      }));
    } finally {
      if (isCurrent()) {
        setLoadingProjectIds((prev) => {
          const next = new Set(prev);
          next.delete(projectId);
          loadingProjectIdsRef.current = next;
          return next;
        });
      }
    }
  }

  /** Load child sessions for a specific parent (called after agent_dispatch) */
  const loadChildSessions = async (parentSessionId: string) => {
    const agentApi = getApi();
    if (!agentApi) return;
    const isCurrent = requests.begin(`children:${parentSessionId}`);
    const list = await agentApi.listChildSessions(parentSessionId) as Session[];
    if (!isCurrent()) return;
    setChildSessionsByParent((prev) => ({
      ...prev,
      [parentSessionId]: list.sort((a, b) => (a.created < b.created ? -1 : 1)),
    }));
  };

  useEffect(() => {
    if (!getApi()) return;
    // Projects are the only blocking sidebar request. Settings and runtime
    // health hydrate independently; sessions load when a project is opened.
    void loadProjects(activeAgentRef.current, {
      refresh: (workspaceCacheRef.current.agents[activeAgentRef.current]?.workspaces.length ?? 0) > 0,
    });
    // Only start the initial load once. Later changes go through handleAgentChange.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (allSessionsLayout) return;
    const timer = window.setInterval(() => {
      if (!isPageActive() || workspaceLoading) return;
      void loadProjects(activeAgent, {
        refresh: true,
        since: workspaceWatermark,
        refreshLoadedSessions: false,
      });
    }, 15_000);
    return () => window.clearInterval(timer);
    // Active Agent and its watermark define the incremental workspace poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAgent, allSessionsLayout, workspaceLoading, workspaceWatermark]);

  const selectConversation = (
    sessionId: string, summary?: UnifiedSessionSummary, engineSwitch?: { threadKey: string; sourceId: string },
  ) => {
    // Engine switch hands over a receipt so the freshly created (or
    // resumed) target session resolves before the next discovery pass.
    if (summary) setCreatedSessionReceipt(summary as unknown as Session);
    if (summary && engineSwitch) {
      const next = switchEngineThreadEntry(engineThreadIndexRef.current, engineSwitch.threadKey, engineSwitch.sourceId, summary);
      engineThreadRequestRef.current++;
      engineThreadIndexRef.current = next;
      setEngineThreadIndex(next);
    }
    setSelectedSessionId(sessionId);
    setAllSessionsRevision(revision => revision + 1);
    void refreshEngineThreadIndex();
  };

  return {
    activeAgent, selectedSessionId, engineThreadIndex, setCreatedSessionReceipt,
    setSelectedSessionId, selectedProjectId, selectedSessionIdRef, staleProjectIds,
    projectSessionErrors, setExpandedProjects, projects, invalidProjectIds, loadingProjectIdsRef,
    loadedProjectIdsRef, activeAgentRef, loadSessions, projectsRef, invalidProjectsRef,
    setSelectedProjectId, sessionsByProject, childSessionsByParent, supersededSessionIds,
    createdSessionReceipt, expandedProjects, handleAgentChange, workspaceCacheRef,
    applySidebarSelection, engineThreadIndexRef, loadProjects, selectedProjectIdRef,
    invalidateProjectSessions, sessionsByProjectRef, childSessionsByParentRef, setSessionsByProject,
    setChildSessionsByParent, refreshEngineThreadIndex, setAllSessionsRevision,
    allSessionsRevision, workspaceLoading, workspaceError, sidebarScrollRef, workspaceNextCursor,
    sessionNextCursors, loadedProjectIds, loadingProjectIds, workspaceStale,
    loadChildSessions, selectConversation,
  };
}
