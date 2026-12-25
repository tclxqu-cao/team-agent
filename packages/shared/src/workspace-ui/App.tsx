import { useMotionPresence } from "../motion/presence";
import WorkspaceTabLoading from "../console/WorkspaceTabLoading";
import { toolbarAnchor } from "../console/toolbar-anchor";
import { isPageActive, usePageActive } from "./lib/connection/page-activity";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { History, LoaderCircle, Plus, Search, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import ChatView from "./components/chat/ChatView";
import DesktopTaskWorkspace from "./components/desktop-task-split/DesktopTaskWorkspace";
import AllSessionsSidebar from "./components/sessions/AllSessionsSidebar";
import { removeSessionsFromAllSessionsCache } from "./lib/sessions/all-sessions-cache";
import { showSentPreview } from "./stores/sessionPreviewStore";
import SidebarRefreshButton from "./components/sessions/SidebarRefreshButton";
import SidebarSessionPagination from "./components/sessions/SidebarSessionPagination";
import CollaborationLauncher from "./components/collaboration/CollaborationLauncher";
import CollaborationCreateDialog from "./components/collaboration/CollaborationCreateDialog";
import SupervisionNotifier from "./components/collaboration/SupervisionNotifier";
import { collaborationRequest } from "./components/collaboration/client";
import { SessionNotFoundError } from "./lib/session-history/session-load-recovery";
import { getCachedDashboardSession, resolveDashboardSession, initialSessionNavigation } from "./lib/workspaces/dashboard-session-navigation";
import { postDashboardIntent } from "./lib/workspaces/dashboard-navigation-delivery";
import { openNewSessionWindow } from "./lib/sessions/new-session-window";
import { requestTaskPaneNotification } from "./lib/notifications/task-pane-notification";
import type { SessionHistorySeed } from "./lib/session-history/session-history";
import type { AgentRailSessions } from "./lib/workspaces/agent-rail-sessions";
import {
  isAgentType,
  type CollaborationGroup,
  COLLABORATION_OPEN_TYPE,
  readCollaborationCreate,
  supportsArtifactDefaultAppOpen,
  isWebMediaUrl,
  projectSessionActivity,
  visibleWorkspaceIds,
  type SessionActivity,
} from "@agent/core/browser";
import { readSessionDashboardIntent } from "../browser/session-dashboard-bridge";
import { SESSION_DASHBOARD_NAVIGATE, SESSION_DASHBOARD_CHAT_READY, SESSION_DASHBOARD_APPLIED, type SessionDashboardIntent } from "../contracts/session-dashboard-navigation";
import { fetchEngineThreadIndex, activeThreadSession, foldEngineThreadSessions, switchEngineThreadEntry, type EngineThreadIndex } from "./lib/sessions/engine-thread-index";
import DesktopWorkspaceTabs from "./components/collaboration/DesktopWorkspaceTabs";
import WorkspaceShell from "../workspace/WorkspaceShell";
import type { BrowserWorkspace } from "../workspace/BrowserWorkspace";
import { OPEN_SETTINGS_EVENT } from "./web/shellEvents";
import UpdateNotice from "./components/updates/UpdateNotice";
import SettingsDialog, { type SettingsTab } from "./components/settings/SettingsDialog";
import DesktopLiveControlBanner from "./components/live-view/DesktopLiveControlBanner";
import { renewVoiceConversation } from "./lib/voice/voice-command";
import {
  getSidebarSessionVisualState,
  sessionCompletedAt,
  hasPendingSessionQuestion,
  SIDEBAR_SESSION_STATUS_LABELS,
} from "./lib/workspaces/sidebar-session-status";
import {
  orderSessionsForAgent,
  sortNewestSessionsFirst,
  sortPinnedSessionsFirst,
  sortRunningSessionsFirst,
} from "./lib/workspaces/sidebar-session-sort";
import {
  EMPTY_SIDEBAR_SELECTION,
  selectProject,
  selectSession,
  type SidebarSelection,
} from "./lib/workspaces/sidebar-selection";
import {
  removeSessionIdsFromWorkspacePartition,
  removeSessionFromCollections,
  sessionDeletionConfirmation,
} from "./lib/sessions/session-deletion";
import WakeOverlay from "./components/WakeOverlay";
import ToastNotifications from "./components/notifications/ToastNotifications";
import { useNotificationToasts } from "./lib/notifications/use-notification-toasts";
import AgentWorkspaceSwitcher from "./components/workspaces/AgentWorkspaceSwitcher";
import { agentUnavailableMessage, availableAgentTypes } from "./lib/agents/agent-availability";
import AgentWorkspaceHeader from "./components/workspaces/AgentWorkspaceHeader";
import SidebarLayoutSwitcher from "./components/sessions/SidebarLayoutSwitcher";
import SessionLoading from "./components/sessions/SessionLoading";
import ChatHeaderActions from "./components/chat/ChatHeaderActions";
import "./styles/sidebar-navigation.css";
import "./styles/personal-agent.css";
import { PERSONAL_AGENT_SESSION_ID, isPersonalAgentSessionId, type PersonalAgentBot } from "../contracts/personal-agent";
import type { PersonalAgentPanelView } from "./components/agents/PersonalAgentPanel";
import AgentSessionRail from "./components/sessions/AgentSessionRail";
import AgentBrandIcon from "./components/agents/AgentBrandIcon";
import SidebarDeleteConfirmation from "./components/sessions/SidebarDeleteConfirmation";
import SidebarSessionRow, { type SidebarDeleteAnchor } from "./components/sessions/SidebarSessionRow";
import SessionCompletionTracker from "./components/session-execution/SessionCompletionTracker";
import HostProjectPicker from "./components/workspaces/HostProjectPicker";
import AppActionNotice, { type AppActionNoticeValue } from "./components/notifications/AppActionNotice";
import type { FileTreeRevealRequest } from "../file-workspace/fileTreeReveal";
import type { FilePreviewSelection } from "../file-workspace/FilePreview";
import type {
  AgentType,
  AgentWorkspace,
  ImportAgentWorkspaceResult,
  RuntimeHealth,
  UnifiedSessionSummary,
  WorkspacePage,
} from "../contracts/agent-api";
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
} from "./lib/workspaces/agent-workspace-cache";
import { useSettingsStore } from "./stores/settingsStore";
import { useAgentStore } from "./stores/agentStore";
import { useQuestionClosures } from "./lib/chat/question-closures";
import { useUIStore, SKINS } from "./stores/uiStore";
import { startWakeListener, isASRSupported, type WakeListenerHandle } from "./lib/voice/speech";
import { getDesktopDirectoryContextMenuPath } from "./lib/workspaces/sidebar-directory-context-menu";
import { isBrowserRuntime, isWebShell, useNarrowViewport } from "./web/webLayout";
import { useWebTaskSplitEnabled } from "./web/webTaskSplit";
import { createElectronFileWorkspaceGateway } from "./lib/workspaces/electron-file-workspace-gateway";
import { postWebArtifactOpen, resolveWebArtifactPath } from "../browser/artifact-links";
import { SESSION_DIRECTORY_CHANGED, type SessionDirectory } from "../browser/session-directory-bridge";
import { refreshableWorkspaceIds } from "./lib/session-history/visible-session-refresh";
import { useResizableSidebar } from "./lib/workspaces/use-resizable-sidebar";
import { mergeSearchSessions } from "./lib/session-history/session-search";
import { useSessionContentMatches } from "./lib/session-history/use-session-content-matches";
import { buildSessionTree, collectSessionSubtree, includeSessionAncestors, type SessionTreeNode } from "./lib/sessions/session-tree";
import { useSessionDisclosure } from "./lib/sessions/use-session-disclosure";

const CollaborationDashboard = lazy(() => import("./components/collaboration/CollaborationDashboard"));
const SessionDashboard = lazy(() => import("./components/collaboration/SessionDashboard"));
const PersonalAgentWorkspace = lazy(() => import("./components/agents/PersonalAgentWorkspace"));
const PersonalAgentPanel = lazy(() => import("./components/agents/PersonalAgentPanel"));
const CollaborationPage = lazy(() => import("./components/collaboration/CollaborationPage"));
const AIHubView = lazy(() => import("./components/live-view/AIHubView"));
const CalendarView = lazy(() => import("./components/calendar/CalendarView"));
const ModelQuotasPage = lazy(() => import("./components/settings/ModelQuotasPage"));

const loadCalendarOverview = async (from: string, to: string) => {
  const api = window.agentApi;
  if (!api?.calendarOverview) throw new Error("当前服务不支持日历，请更新共享服务。");
  return api.calendarOverview({ from, to });
};
const FileWorkspaceDrawer = lazy(() => import("./components/file-workspace/FileWorkspaceDrawer"));

interface Project {
  id: string;
  name: string;
  description: string;
  created: string;
  updated: string;
  agentType?: AgentType;
  source?: AgentWorkspace["source"];
  canCreateSession?: boolean;
}

interface Session {
  completedAt?: string;
  id: string;
  projectId?: string;
  parentSessionId?: string;
  agentType: AgentType;
  nativeSessionId: string;
  title: string;
  status: string;
  occupancy: "available" | "owned-by-customer-agent" | "owned-externally";
  sourceLabel: string;
  canResume: boolean;
  canDelete: boolean;
  cwd: string;
  created: string;
  updated: string;
  compatibility?: import("../contracts/agent-api").SessionCompatibility;
  migratedFrom?: string;
}

function buildCachedSessionState(
  cache: Record<string, { data: Session[]; loaded: boolean }>,
  agentType: AgentType,
) {
  const roots: Record<string, Session[]> = {};
  const children: Record<string, Session[]> = {};
  for (const [projectId, entry] of Object.entries(cache)) {
    const sessions = entry.data;
    roots[projectId] = orderSessionsForAgent(
      sessions.filter((session) => !session.parentSessionId),
      agentType,
    );
    for (const child of sessions.filter((session) => session.parentSessionId)) {
      (children[child.parentSessionId!] ??= []).push(child);
    }
  }
  for (const group of Object.values(children)) {
    group.sort((left, right) => left.created.localeCompare(right.created));
  }
  return {
    roots,
    children,
    projectIds: new Set(Object.entries(cache).filter(([, entry]) => entry.loaded).map(([id]) => id)),
  };
}

function shouldRefreshWorkspaceSessions(
  agentType: AgentType,
  project: Pick<Project, "canCreateSession"> | undefined,
  hasCache: boolean,
): boolean {
  return agentType === "codex" && project?.canCreateSession !== false ? true : hasCache;
}

function workspaceToProject(workspace: AgentWorkspace): Project {
  return {
    id: workspace.workspaceId,
    name: workspace.name,
    description: workspace.roots[0] ?? "",
    created: workspace.updatedAt ?? "",
    updated: workspace.updatedAt ?? "",
    agentType: workspace.agentType,
    source: workspace.source,
    canCreateSession: workspace.canCreateSession,
  };
}

function SidebarDeleteIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M19 6l-1 14H6L5 6" />
      <path d="M10 11v5M14 11v5" />
    </svg>
  );
}

function blurDeactivatedPointerToggle(
  event: React.MouseEvent<HTMLButtonElement>,
  wasActive: boolean,
): void {
  if (wasActive && event.detail > 0) event.currentTarget.blur();
}

function blurActiveTextEntry(): void {
  const activeElement = document.activeElement;
  if (
    activeElement instanceof HTMLElement
    && (activeElement.matches("input, textarea, select") || activeElement.isContentEditable)
  ) {
    activeElement.blur();
  }
}

export default function App({ browserWorkspace }: { browserWorkspace?: BrowserWorkspace } = {}) {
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
  const [hostProjectPickerOpen, setHostProjectPickerOpen] = useState(false);
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, Session[]>>(initialSessionState.roots);
  const [sessionQuery, setSessionQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchSnapshot, setSearchSnapshot] = useState<{ agentType: AgentType; sessions: Session[] } | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const sessionQueryTrim = sessionQuery.trim().toLowerCase();
  const { matches: bodyMatches, loading: bodySearchLoading, indexing: bodySearchIndexing } = useSessionContentMatches(searchOpen, sessionQueryTrim, activeAgent);
  useEffect(() => {
    if (!searchOpen || !window.agentApi) return;
    let cancelled = false;
    setSearchLoading(true);
    setSearchError(null);
    void window.agentApi.listSessions().then(sessions => {
      if (!cancelled) setSearchSnapshot({ agentType: activeAgent, sessions: sessions as Session[] });
    }).catch(error => {
      if (!cancelled) setSearchError(error instanceof Error ? error.message : "会话搜索加载失败");
    }).finally(() => {
      if (!cancelled) setSearchLoading(false);
    });
    return () => { cancelled = true; };
  }, [searchOpen, activeAgent]);
  const [searchListLimit, setSearchListLimit] = useState(10);
  const [sessionDeleteRequest, setSessionDeleteRequest] = useState<{
    session: Pick<Session, "id" | "agentType" | "projectId" | "title">;
    anchor: SidebarDeleteAnchor;
  } | null>(null);
  const [sessionDeletePending, setSessionDeletePending] = useState(false);
  const [invalidWorkspaceDeleteRequest, setInvalidWorkspaceDeleteRequest] = useState<{
    project: Project;
    agentType: AgentType;
    anchor: SidebarDeleteAnchor;
  } | null>(null);
  const [invalidWorkspaceDeletePending, setInvalidWorkspaceDeletePending] = useState(false);
  const [allSessionsRevision, setAllSessionsRevision] = useState(0);
  const [deletedSessionIds, setDeletedSessionIds] = useState<string[]>([]);
  const [runtimeHealth, setRuntimeHealth] = useState<RuntimeHealth[]>([]);
  const pageActive = usePageActive();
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
  const projectSessionRequestIds = useRef(new Map<string, number>());
  const workspaceRequestIds = useRef(new Map<AgentType, number>());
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
  useEffect(() => {
    if (!selectedSessionId) return;
    const entry = engineThreadIndex?.get(selectedSessionId);
    if (!entry || entry.currentSessionId === selectedSessionId) return;
    const active = activeThreadSession(entry);
    if (!active) return;
    setCreatedSessionReceipt(active as unknown as Session);
    setInitialSessionHistory(undefined);
    setSelectedSessionId(active.id);
  }, [engineThreadIndex, selectedSessionId]);
  const selectedProjectIdRef = useRef(selectedProjectId);
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedProjectIdRef.current = selectedProjectId;
  selectedSessionIdRef.current = selectedSessionId;
  const projectSessionDisclosure = useSessionDisclosure();
  const searchSessionDisclosure = useSessionDisclosure();
  /** Set of project IDs whose session list is expanded */
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    new Set(initialPartition.expandedWorkspaceIds),
  );
  /** Project IDs whose working directory path no longer exists on disk */
  const [invalidProjectIds, setInvalidProjectIds] = useState<Set<string>>(new Set());

  const [showSettings, setShowSettings] = useState(false);
  // AI Hub（多 AI 网页聚合）：打开时内容区切换为 AIHubView，ChatView 保持挂载仅隐藏
  const [hubOpen, setHubOpen] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [inlineBotTarget, setInlineBotTarget] = useState<{ botId?: string; sessionId?: string } | null>(null);
  const [inlineGroupTarget, setInlineGroupTarget] = useState<{ groupId: string; discussionId?: string } | null>(null);
  const [botPanelView, setBotPanelView] = useState<PersonalAgentPanelView>();
  const clearInlineTargets = () => { setInlineBotTarget(null); setInlineGroupTarget(null); };
  const [notificationTaskId, setNotificationTaskId] = useState<string>();
  const [calendarFocusKey, setCalendarFocusKey] = useState(0);
  const openCalendar = () => { setHubOpen(false); clearInlineTargets(); setNotificationTaskId(undefined); setCalendarFocusKey(k => k + 1); setCalendarOpen(true); };
  useEffect(() => {
    let navigationVersion = 0;
    const open = (target: { taskId?: string; sessionId?: string }) => {
      if (!target.taskId && !target.sessionId) return;
      const version = ++navigationVersion;
      setSessionDashboardOpen(false);
      setCollaborationDashboardOpen(false);
      setActiveCollaboration(null);
      setHubOpen(false);
      setInlineBotTarget(null);
      setInlineGroupTarget(null);
      if (target.taskId) {
        navigationRequest.current?.abort();
        navigationRequest.current = null;
        navigationHistory.current = null;
        setPendingSessionNavigation(null);
        setNotificationTaskId(target.taskId);
        setCalendarOpen(true);
        setCalendarFocusKey(k => k + 1);
      } else if (target.sessionId) {
        setCalendarOpen(false);
        if (isPersonalAgentSessionId(target.sessionId)) {
          dashboardNavigation.current({ kind: "bots", sessionId: target.sessionId });
          return;
        }
        if (requestTaskPaneNotification(target.sessionId)) return;
        void window.agentApi.getSession(target.sessionId, { limit: 1 }).then(value => {
          if (version !== navigationVersion) return;
          const session = value as UnifiedSessionSummary;
          dashboardNavigation.current({ kind: "session", session: { id: session.id, agentType: session.agentType ?? "customer-agent", title: session.title, cwd: session.cwd ?? "", projectId: session.projectId ?? undefined } });
        }).catch(() => undefined);
      }
    };
    const handler = (event: Event) => open((event as CustomEvent).detail);
    window.addEventListener("agentroam:notification-open", handler);
    const off = window.agentApi?.onNotificationOpen?.(open);
    return () => { navigationVersion++; window.removeEventListener("agentroam:notification-open", handler); off?.(); };
  }, []);
  useEffect(() => { setCalendarOpen(false); }, [selectedSessionId, selectedProjectId]);
  const [collaborationTabs, setCollaborationTabs] = useState<CollaborationGroup[]>([]);
  const [desktopActiveCollaboration, setActiveCollaboration] = useState<string | null>(null);
  const [desktopCollaborationDashboardOpen, setCollaborationDashboardOpen] = useState(false);
  const [collaborationDashboardVisible, setCollaborationDashboardVisible] = useState(false);
  const [desktopSessionDashboardOpen, setSessionDashboardOpen] = useState(false);
  const [botsTab, setBotsTab] = useState<"closed" | "inactive" | "active">("closed");
  const [botSessionRequest, setBotSessionRequest] = useState<{ sessionId: string }>();
  const [modelQuotasTab, setModelQuotasTab] = useState<"closed" | "inactive" | "active">("closed");
  const botsTabActive = browserWorkspace?.botsActive ?? botsTab === "active";
  const botsTabVisible = browserWorkspace?.botsVisible ?? botsTab !== "closed";
  const modelQuotasTabActive = modelQuotasTab === "active";
  const activeCollaboration = browserWorkspace ? browserWorkspace.group?.id ?? null : desktopActiveCollaboration;
  const collaborationDashboardOpen = browserWorkspace?.groupsActive ?? desktopCollaborationDashboardOpen;
  const sessionDashboardOpen = browserWorkspace?.dashboardActive ?? desktopSessionDashboardOpen;
  const [sessionDashboardVisible, setSessionDashboardVisible] = useState(false);
  useEffect(() => { void window.agentApi?.setNotificationVisible?.({ sessionId: !calendarOpen && !hubOpen && !inlineBotTarget && !inlineGroupTarget && !sessionDashboardOpen && !collaborationDashboardOpen && !activeCollaboration && !modelQuotasTabActive ? selectedSessionId ?? undefined : undefined }); }, [selectedSessionId, calendarOpen, hubOpen, inlineBotTarget, inlineGroupTarget, sessionDashboardOpen, collaborationDashboardOpen, activeCollaboration, modelQuotasTabActive]);
  /** 新建会话输入框聚焦序号：从 Dashboard 等入口进入时递增，触发 composer focus。 */
  const [newSessionFocusNonce, setNewSessionFocusNonce] = useState(0);
  const [taskSplitOpen, setTaskSplitOpen] = useState(false);
  const [initialSessionHistory, setInitialSessionHistory] = useState<SessionHistorySeed>();
  const [pendingSessionNavigation, setPendingSessionNavigation] = useState<{ id: string; title: string } | null>(null);
  /** 进入新建会话态后，等待目标 Agent 的目录列表就绪再落定目录。 */
  const newSessionEntryRef = useRef<{ agentType: AgentType; preferredPath: string | null } | null>(null);
  const [initialDiscussions, setInitialDiscussions] = useState<Record<string, string | undefined>>({});
  const dashboardNavigation = useRef<(intent: SessionDashboardIntent) => void>(() => {});
  const navigationRequest = useRef<AbortController | null>(null);
  const navigationHistory = useRef<{ controller: AbortController; sessionId: string; seed?: SessionHistorySeed } | null>(null);
  const handleSessionHistorySettled = useCallback((sessionId: string, seed?: SessionHistorySeed) => {
    const pending = navigationHistory.current;
    if (!pending || pending.sessionId !== sessionId || pending.seed !== seed
      || navigationRequest.current !== pending.controller || pending.controller.signal.aborted) return;
    navigationHistory.current = null;
    navigationRequest.current = null;
    setPendingSessionNavigation(null);
    if (window.parent !== window) window.parent.postMessage({ type: SESSION_DASHBOARD_APPLIED, sessionId }, window.location.origin);
  }, []);
  const chatNavigationInstance = useRef(`${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const leaveBotsTab = () => setBotsTab(current => current === "active" ? "inactive" : current);
  const leaveModelQuotasTab = () => setModelQuotasTab(current => current === "active" ? "inactive" : current);
  const openInlineBot = (bot: PersonalAgentBot) => {
    leaveBotsTab();
    leaveModelQuotasTab();
    setCalendarOpen(false);
    setHubOpen(false);
    setSessionDashboardOpen(false); setSessionDashboardVisible(false);
    setCollaborationDashboardOpen(false); setCollaborationDashboardVisible(false);
    setActiveCollaboration(null);
    setInlineGroupTarget(null);
    setInlineBotTarget({ botId: bot.id });
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    if (mobileDrawer) closeSidebarDrawer();
  };
  const openInlineGroup = (group: CollaborationGroup, discussionId?: string) => {
    leaveBotsTab();
    leaveModelQuotasTab();
    setInlineBotTarget(null);
    setCalendarOpen(false);
    setHubOpen(false);
    setSessionDashboardOpen(false);
    setCollaborationDashboardOpen(false);
    setActiveCollaboration(null);
    if (discussionId) setInitialDiscussions(current => ({ ...current, [group.id]: discussionId }));
    setInlineGroupTarget({ groupId: group.id, discussionId });
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    if (mobileDrawer) closeSidebarDrawer();
  };
  const openSessionDashboard = () => {
    setCalendarOpen(false);
    clearInlineTargets();
    if (browserWorkspace) { browserWorkspace.onNavigate({ kind: "dashboard" }); return; }
    if (isWebShell() && window.parent !== window) {
      window.parent.postMessage({ type: SESSION_DASHBOARD_NAVIGATE, intent: { kind: "dashboard" } }, window.location.origin);
      return;
    }
    leaveBotsTab();
    leaveModelQuotasTab();
    setSessionDashboardVisible(true); setSessionDashboardOpen(true);
    setCollaborationDashboardOpen(false); setActiveCollaboration(null);
  };
  const openCollaborationDashboard = () => {
    if (browserWorkspace) { browserWorkspace.onNavigate({ kind: "groups" }); return; }
    clearInlineTargets();
    leaveBotsTab();
    leaveModelQuotasTab();
    setCalendarOpen(false);
    setCollaborationDashboardVisible(true);
    setCollaborationDashboardOpen(true);
    setActiveCollaboration(null);
    setSessionDashboardOpen(false);
  };
  const [collaborationCreateOpen, setCollaborationCreateOpen] = useState(false);
  const [collaborationGroupsRevision, setCollaborationGroupsRevision] = useState(0);
  const openCollaboration = (group: CollaborationGroup) => {
    if (browserWorkspace) { browserWorkspace.onNavigate({ kind: "group", groupId: group.id, title: group.name }); return; }
    if (isWebShell() && window.parent !== window) {
      window.parent.postMessage({type: COLLABORATION_OPEN_TYPE, groupId: group.id, title: group.name}, window.location.origin);
    } else {
      openInlineGroup(group);
    }
  };
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("settings");

  const setTodos = useAgentStore((s) => s.setTodos);

  // ── Appearance & voice preferences ─────────────────────────────────────
  const skin = useUIStore((s) => s.skin);
  const preferredNavigationLayout = useUIStore((s) => s.navigationLayout);
  const [landingSessionList, setLandingSessionList] = useState(false);
  const navigationLayout = landingSessionList ? "all-sessions" : preferredNavigationLayout;
  const allSessionsLayout = navigationLayout === "all-sessions";
  const wakeEnabled = useUIStore((s) => s.wakeEnabled);
  const wakeWord = useUIStore((s) => s.wakeWord);
  const setSkin = useUIStore((s) => s.setSkin);
  const runningFirst = useUIStore((s) => s.runningFirst);
  const setRunningFirst = useUIStore((s) => s.setRunningFirst);
  const pinnedSessionIds = useUIStore((s) => s.pinnedSessionIds);
  const togglePinnedSession = useUIStore((s) => s.togglePinnedSession);
  const removePinnedSessions = useUIStore((s) => s.removePinnedSessions);
  const pinnedSessionIdSet = new Set(pinnedSessionIds);
  const runningSessionId = useAgentStore((s) => s.runningSessionId);
  const closedQuestions = useQuestionClosures();
  const sessionsNeedingInput = useAgentStore(useShallow((s) =>
    Object.entries(s.messagesBySession)
      .filter(([, messages]) => hasPendingSessionQuestion(messages, closedQuestions))
      .map(([sessionId]) => sessionId),
  ));

  const sessionActivity = useCallback((session: Session, projectId = session.projectId): SessionActivity => (
    projectSessionActivity({
      authoritativeStatus: session.status,
      locallyRunning: runningSessionId === session.id,
      needsInput: sessionsNeedingInput.includes(session.id),
      stale: Boolean(session.agentType === activeAgent && projectId && (staleProjectIds.has(projectId) || projectSessionErrors[projectId])),
    })
  ), [activeAgent, projectSessionErrors, runningSessionId, sessionsNeedingInput, staleProjectIds]);

  const isSessionRunning = useCallback(
    (session: Session) => {
      const activity = sessionActivity(session);
      return activity === "running" || activity === "needs-input";
    },
    [sessionActivity],
  );

  /** Collapse every project and nested session group in the sidebar. */
  const handleCollapseAllSessions = () => {
    setExpandedProjects(new Set());
    projectSessionDisclosure.collapseAll();
  };
  /** Expand every valid project in the sidebar. */
  const handleExpandAllSessions = () => {
    const expandableProjects = projects.filter((project) => !invalidProjectIds.has(project.id));
    const projectIds = expandableProjects.map((project) => project.id);
    setExpandedProjects(new Set(projectIds));
    for (const project of expandableProjects) {
      const projectId = project.id;
      if (loadingProjectIdsRef.current.has(projectId)) continue;
      const hasCache = loadedProjectIdsRef.current.has(projectId);
      const shouldRefresh = shouldRefreshWorkspaceSessions(
        activeAgentRef.current,
        project,
        hasCache,
      );
      void loadSessions(projectId, { refresh: shouldRefresh, background: hasCache });
    }
  };
  // ── Web shell (packages/webapp): drawer sidebar on phone-width screens ──
  // Gated on the web-shell flag so the Electron app keeps its exact layout.
  const webShell = isWebShell();
  const desktopWorkspaceLayout = !webShell || Boolean(browserWorkspace);
  const hasWorkspaceTabs = browserWorkspace
    ? !browserWorkspace.fullscreen && browserWorkspace.tabs.length > 1
    : modelQuotasTab !== "closed" || sessionDashboardVisible;
  const hasDesktopWorkspaceTabs = desktopWorkspaceLayout && hasWorkspaceTabs;
  const activeBrowserSkin = browserWorkspace?.skin;
  const activeBrowserNavigation = browserWorkspace?.navigationLayout;
  useLayoutEffect(() => {
    if (activeBrowserSkin) useUIStore.getState().setSkin(activeBrowserSkin);
    if (activeBrowserNavigation) useUIStore.getState().setNavigationLayout(activeBrowserNavigation);
  }, [activeBrowserSkin, activeBrowserNavigation]);
  const [workspaceActionsTarget, setWorkspaceActionsTarget] = useState<HTMLDivElement | null>(null);
  const assistantTabId = browserWorkspace?.assistantId ?? "assistant";
  const activeWorkspaceTab = browserWorkspace?.activeId ?? (botsTabActive ? "bots" : modelQuotasTabActive ? "model-quotas"
    : sessionDashboardOpen ? "sessions" : collaborationDashboardOpen ? "dashboard" : activeCollaboration ?? assistantTabId);
  const assistantActive = activeWorkspaceTab === assistantTabId;
  const assistantHidden = botsTabActive || modelQuotasTabActive || Boolean(browserWorkspace && !assistantActive);
  const selectWorkspaceTab = (id: string) => {
    if (browserWorkspace) { browserWorkspace.onSelect(id); return; }
    if (id !== assistantTabId && id !== "assistant") clearInlineTargets();
    if (id === "bots") setBotsTab("active"); else leaveBotsTab();
    if (id === "model-quotas") {
      setCalendarOpen(false);
      setHubOpen(false);
      setModelQuotasTab("active");
    } else leaveModelQuotasTab();
    setSessionDashboardOpen(id === "sessions");
    setCollaborationDashboardOpen(id === "dashboard");
    setActiveCollaboration(["assistant", "dashboard", "sessions", "bots", "model-quotas"].includes(id) ? null : id);
  };
  const notifications = useNotificationToasts(!webShell);
  useEffect(() => {
    if (!webShell || window.parent === window) return;
    const onMessage = (event: MessageEvent) => {
      if (readCollaborationCreate(event, window.location.origin, window.parent)) {
        setCollaborationCreateOpen(true);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [webShell]);
  const narrowViewport = useNarrowViewport();
  const webTaskSplitEnabled = useWebTaskSplitEnabled();
  const mobileDrawer = !desktopWorkspaceLayout && narrowViewport;
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false);
  const closeSidebarDrawer = () => {
    setSidebarDrawerOpen(false);
    setLandingSessionList(false);
  };
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false);
  const [filePreview, setFilePreview] = useState<FilePreviewSelection | null>(null);
  const filePreviewPath = filePreview?.path ?? null;
  const [fileRevealRequest, setFileRevealRequest] = useState<FileTreeRevealRequest | null>(null);
  const fileRevealRequestId = useRef(0);
  const fileWorkspaceGateway = useMemo(() => (
    !webShell && typeof window.agentApi?.fileWorkspaceRequest === "function"
      ? createElectronFileWorkspaceGateway(window.agentApi)
      : null
  ), [webShell]);
  const closeFileDrawer = () => {
    setFileDrawerOpen(false);
    setFileRevealRequest(null);
  };
  const openFileDrawer = () => {
    setFileDrawerOpen(true);
    if (filePreviewPath && !isWebMediaUrl(filePreviewPath)) {
      setFileRevealRequest({ path: filePreviewPath, requestId: ++fileRevealRequestId.current });
    }
  };
  useEffect(() => {
    setFilePreview(null);
    setFileRevealRequest(null);
  }, [selectedProjectId]);

  const [showAppearance, setShowAppearance] = useState(false);
  const appearancePopup = useMotionPresence(showAppearance);
  const [appearanceAnchor, setAppearanceAnchor] = useState<{ right: number; bottom: number } | null>(null);
  const [wakeTrigger, setWakeTrigger] = useState(0);
  const [wakeHeard, setWakeHeard] = useState<string | undefined>(undefined);
  const wakeHandleRef = useRef<WakeListenerHandle | null>(null);
  const wakeNativeActive = useRef(false);
  /** Voice command captured after the wake word (text + routed project) */
  const [voiceCommand, setVoiceCommand] = useState<{ text: string; projectId: string | null; sessionId?: string | null; nonce: number } | null>(null);
  /** Active two-way voice conversation: follow-up voice commands route to
   *  this session instead of creating a new one. */
  const convoRef = useRef<{ sessionId: string; until: number } | null>(null);
  /** Set while a voice command awaits session creation (arms conversation) */
  const pendingVoiceConvo = useRef(false);
  // Refs so the wake-command subscription (registered once) sees fresh state
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const invalidProjectsRef = useRef(invalidProjectIds);
  invalidProjectsRef.current = invalidProjectIds;
  const loadedProjectIdsRef = useRef(loadedProjectIds);
  loadedProjectIdsRef.current = loadedProjectIds;
  const loadingProjectIdsRef = useRef(loadingProjectIds);
  loadingProjectIdsRef.current = loadingProjectIds;
  const sidebarScrollRef = useRef<HTMLDivElement | null>(null);

  // Apply skin to the DOM
  useEffect(() => {
    document.documentElement.setAttribute("data-skin", skin);
  }, [skin]);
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

  const beginWakeListening = useCallback(() => {
    if (!window.agentApi || !wakeEnabled) return;
    if (wakeNativeActive.current || wakeHandleRef.current) return;
    const startWebFallback = () => {
      if (isASRSupported() && !wakeHandleRef.current) {
        wakeHandleRef.current = startWakeListener({
          wakeWord,
          onWake: (heard) => {
            setWakeHeard(heard);
            setWakeTrigger((t) => t + 1);
            void window.agentApi?.showWindow();
          },
          onError: (msg) => console.warn("[wake]", msg),
        });
      }
    };
    // Prefer the native macOS Speech listener — it does not depend on
    // Google's speech services, which are unreachable from CN networks.
    if (typeof window.agentApi.wakeStart === "function") {
      wakeNativeActive.current = true;
      void window.agentApi
        .wakeStart(wakeWord)
        .then((res) => {
          if (!res.ok) {
            wakeNativeActive.current = false;
            startWebFallback();
          }
        })
        .catch(() => {
          wakeNativeActive.current = false;
          startWebFallback();
        });
    } else {
      startWebFallback();
    }
  }, [wakeEnabled, wakeWord]);

  // Native wake fires from the main process (main shows the window itself);
  // here we only play the wake animation.
  useEffect(() => {
    if (!window.agentApi?.onWake) return;
    return window.agentApi.onWake((heard) => {
      wakeNativeActive.current = false;
      setWakeHeard(heard);
      setWakeTrigger((t) => t + 1);
    });
  }, []);

  // 全局唤醒快捷键：主进程已把窗口带到前台，这里展示 AI Hub 页
  useEffect(() => {
    if (!window.agentApi?.onWakeAiHub) return;
    return window.agentApi.onWakeAiHub(() => {
      setCalendarOpen(false);
      setInlineBotTarget(null);
      setInlineGroupTarget(null);
      setHubOpen(true);
    });
  }, []);

  // Voice command captured right after the wake word: route to a project
  // when its name is mentioned in the command, then hand the command to
  // ChatView which creates a session and runs the agent. No project mention
  // → plain session (projects are not a hard dependency).
  useEffect(() => {
    if (!window.agentApi?.onWakeCommand) return;
    return window.agentApi.onWakeCommand((payload) => {
      const text = (payload?.text || "").trim();
      if (!text) return;
      // Two-way conversation: route follow-ups to the existing voice session
      const convo = convoRef.current && Date.now() < convoRef.current.until ? convoRef.current : null;
      if (convo) {
        convo.until = Date.now() + 90000;
        setSelectedSessionId(convo.sessionId);
        void window.agentApi?.wakeConversation(true);
        setVoiceCommand({ text, projectId: null, sessionId: convo.sessionId, nonce: Date.now() });
        setNotice({ message: `语音追问：${text.length > 40 ? text.slice(0, 40) + "…" : text}`, type: "success", durationMs: 4000 });
        return;
      }
      const proj = projectsRef.current.find(
        (p) => p.name && text.includes(p.name) && !invalidProjectsRef.current.has(p.id),
      );
      if (proj) {
        setSelectedProjectId(proj.id);
        setExpandedProjects((prev) => { const n = new Set(prev); n.add(proj.id); return n; });
      }
      setSelectedSessionId(null);
      pendingVoiceConvo.current = true;
      setVoiceCommand({ text, projectId: proj?.id ?? null, nonce: Date.now() });
      setNotice({ message: `语音指令：${text.length > 40 ? text.slice(0, 40) + "…" : text}${proj ? `（项目：${proj.name}）` : ""}`, type: "success", durationMs: 4000 });
    });
  }, []);

  const hideToBackground = useCallback(async () => {
    if (!window.agentApi) return;
    // Start the wake loop before hiding so it never misses the wake word
    beginWakeListening();
    await window.agentApi.hideWindow();
  }, [beginWakeListening]);

  const toggleAppearance = useCallback((anchor: DOMRect) => {
    setShowSettings(false);
    setAppearanceAnchor({ right: anchor.right, bottom: anchor.bottom });
    setShowAppearance((visible) => !visible);
  }, []);

  const toggleSettings = useCallback(() => {
    setShowAppearance(false);
    setShowSettings((visible) => !visible);
  }, []);

  useEffect(() => {
    const open = () => { setShowAppearance(false); setShowSettings(true); };
    const message = (event: MessageEvent) => {
      if (window.parent !== window && event.source === window.parent
        && event.origin === location.origin && event.data?.type === OPEN_SETTINGS_EVENT) open();
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    window.addEventListener("message", message);
    return () => {
      window.removeEventListener(OPEN_SETTINGS_EVENT, open);
      window.removeEventListener("message", message);
    };
  }, []);

  useEffect(() => {
    if (!showAppearance) return;

    const syncAppearanceAnchor = () => {
      const button = document.querySelector<HTMLButtonElement>(".chat-header-action--appearance");
      if (!button) return;
      const rect = toolbarAnchor(button).getBoundingClientRect();
      if (rect.width === 0) return;
      setAppearanceAnchor((current) => (
        current?.right === rect.right && current.bottom === rect.bottom
          ? current
          : { right: rect.right, bottom: rect.bottom }
      ));
    };

    const frame = window.requestAnimationFrame(syncAppearanceAnchor);
    window.addEventListener("resize", syncAppearanceAnchor);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", syncAppearanceAnchor);
    };
  }, [showAppearance]);

  // Start wake listening as soon as the app loads (not only when hidden):
  // SFSpeechRecognizer needs a long warm-up before it reports anything, so
  // keeping it running while the window is visible makes the later wake
  // reliable. Matches are ignored by the main process while visible.
  useEffect(() => {
    if (!window.agentApi) return;
    beginWakeListening();
  }, [beginWakeListening]);

  // Stop only the web fallback when the window regains focus; the native
  // helper must stay alive to keep the recognizer warm.
  useEffect(() => {
    const onFocus = () => {
      wakeHandleRef.current?.stop();
      wakeHandleRef.current = null;
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Toggle off → stop listening entirely (both native and web fallback)
  useEffect(() => {
    if (wakeEnabled) return;
    wakeHandleRef.current?.stop();
    wakeHandleRef.current = null;
    wakeNativeActive.current = false;
    void window.agentApi?.wakeStop();
  }, [wakeEnabled]);

  // Wake-word edit → push the new word to the already-running native
  // listener (wake:start refreshes the match variants in the main process)
  useEffect(() => {
    if (!wakeEnabled || !window.agentApi) return;
    if (wakeNativeActive.current) void window.agentApi.wakeStart(wakeWord);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wakeWord]);

  useEffect(() => () => {
    wakeHandleRef.current?.stop();
  }, []);

  const allVisibleSessions = [
    ...Object.values(sessionsByProject).flat(),
    ...Object.values(childSessionsByParent).flat(),
  ];
  const searchSessions = mergeSearchSessions(
    searchSnapshot?.agentType === activeAgent ? searchSnapshot.sessions : [],
    allVisibleSessions,
    activeAgent,
  ).map(session => ({ ...session, projectId: session.projectId ?? projects.find(project => project.description === session.cwd)?.id }));
  const orderedVisibleSessions = sortPinnedSessionsFirst(
    searchSessions.filter((session) => !isPersonalAgentSessionId(session.id) && !supersededSessionIds.has(session.id)),
    (session) => pinnedSessionIdSet.has(session.id),
  );
  const collectedPinnedRootSessions = Object.entries(sessionsByProject).flatMap(
    ([projectId, sessions]) => sessions
      .filter((session) => !isPersonalAgentSessionId(session.id) && !supersededSessionIds.has(session.id) && pinnedSessionIdSet.has(session.id))
      .map((session) => ({ projectId, session, created: session.created })),
  );
  const orderedPinnedRootSessions = orderSessionsForAgent(collectedPinnedRootSessions, activeAgent);
  const pinnedRootSessions = runningFirst
    ? sortRunningSessionsFirst(
        orderedPinnedRootSessions,
        ({ session }) => isSessionRunning(session),
      )
    : orderedPinnedRootSessions;
  const allKnownSessions = searchSessions;

  const displaySessionsByProject = useMemo(() => Object.fromEntries(
    Object.entries(sessionsByProject).map(([projectId, sessions]) => [projectId,
      foldEngineThreadSessions(sessions.filter((session) => !isPersonalAgentSessionId(session.id)), engineThreadIndex),
    ]),
  ), [sessionsByProject, engineThreadIndex]);
  const searchResults = sessionQueryTrim
    ? orderedVisibleSessions.filter(session => session.title.toLowerCase().includes(sessionQueryTrim) || bodyMatches?.has(session.id))
    : null;
  const searchTree = searchOpen
    ? buildSessionTree(searchResults ? includeSessionAncestors(searchResults, orderedVisibleSessions) : orderedVisibleSessions)
    : [];
  const selectedSession = selectedSessionId
    ? allKnownSessions.find((session) => session.id === selectedSessionId)
      ?? (createdSessionReceipt?.id === selectedSessionId ? createdSessionReceipt : undefined)
      ?? (engineThreadIndex?.get(selectedSessionId)
        ? activeThreadSession(engineThreadIndex.get(selectedSessionId)!) as Session | undefined : undefined)
    : undefined;
  const selectedSessionTitle = selectedSession?.title;
  const selectedProjectPath = projects.find((project) => project.id === selectedProjectId)?.description;
  const selectedWorkspacePath = selectedSession?.cwd || selectedProjectPath || null;
  const sessionDirectory = selectedSession ? selectedWorkspacePath : null;
  const onBrowserSessionDirectory = browserWorkspace?.onSessionDirectory;
  useEffect(() => {
    if (onBrowserSessionDirectory) {
      const id = selectedSessionId ?? (selectedProjectId ? `project:${selectedProjectId}` : null);
      onBrowserSessionDirectory(id ? { id, cwd: selectedWorkspacePath } : null);
      return;
    }
    if (!webShell || window.parent === window) return;
    const session: SessionDirectory | null = selectedSessionId
      ? { id: selectedSessionId, cwd: sessionDirectory }
      : null;
    window.parent.postMessage({ type: SESSION_DIRECTORY_CHANGED, session }, window.location.origin);
  }, [webShell, selectedSessionId, selectedProjectId, selectedWorkspacePath, sessionDirectory, onBrowserSessionDirectory]);
  const sidebarProjects = projects.filter((project) => project.id !== PERSONAL_AGENT_SESSION_ID);
  const collapsibleProjectIds = sidebarProjects
    .filter((project) => !invalidProjectIds.has(project.id))
    .map((project) => project.id);
  // 失效（路径不存在、带感叹号）的目录沉到列表末尾，正常目录保持在前面。
  const orderedSidebarProjects = [
    ...sidebarProjects.filter((project) => !invalidProjectIds.has(project.id)),
    ...sidebarProjects.filter((project) => invalidProjectIds.has(project.id)),
  ];
  const allProjectsCollapsed = collapsibleProjectIds.length > 0
    && collapsibleProjectIds.every((projectId) => !expandedProjects.has(projectId));

  const {
    width: sidebarWidth, collapsed: sidebarCollapsed, dragging: sidebarDragging,
    toggle: toggleSidebar, resizeProps: sidebarResizeProps,
  } = useResizableSidebar();
  const sidebarHidden = !mobileDrawer && sidebarCollapsed;

  const [notice, setNotice] = useState<AppActionNoticeValue | null>(null);

  const applySidebarSelection = (selection: SidebarSelection) => {
    setCalendarOpen(false);
    clearInlineTargets();
    setSessionDashboardOpen(false);
    setCollaborationDashboardOpen(false);
    setActiveCollaboration(null);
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
    if (!selection.sessionId) setTodos([]);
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
    window.requestAnimationFrame(() => {
      if (sidebarScrollRef.current) sidebarScrollRef.current.scrollTop = partition.sidebarScrollTop;
    });
    if (!allSessionsLayout) {
      void loadProjects(agentType, {
        refresh: partition.workspaces.length > 0,
        since: partition.watermark,
        refreshLoadedSessions: !allSessionsLayout,
      });
    }
  };

  /**
   * 进入「新建会话」输入框：清空当前会话、选定目录并聚焦输入框。
   * 此时还没有真正 createSession —— 第一条消息发出时才按输入框里选中的
   * Agent / 目录建会话，所以可以从 Dashboard 等任意入口直接进入。
   */
  const enterNewSessionComposer = (agentType?: AgentType, workspaceId?: string) => {
    navigationRequest.current?.abort();
    navigationRequest.current = null;
    navigationHistory.current = null;
    setPendingSessionNavigation(null);
    setInitialSessionHistory(undefined);
    const targetAgent = agentType ?? activeAgentRef.current;
    const preferredPath = selectedWorkspacePath;
    if (targetAgent !== activeAgentRef.current) handleAgentChange(targetAgent);
    const partition = workspaceCacheRef.current.agents[targetAgent];
    const workspaces = partition?.workspaces ?? [];
    const matched = preferredPath
      ? workspaces.find(workspace => workspace.canCreateSession !== false && workspace.roots?.includes(preferredPath))
      : undefined;
    const remembered = partition?.selectedWorkspaceId
      && workspaces.some(workspace => workspace.canCreateSession !== false && workspace.workspaceId === partition.selectedWorkspaceId)
      ? partition.selectedWorkspaceId
      : undefined;
    const projectId = workspaceId ?? matched?.workspaceId
      ?? remembered
      ?? workspaces.find(workspace => workspace.canCreateSession !== false)?.workspaceId
      ?? null;
    // 已经按同一路径匹配上就不用再等目录刷新；否则留个待办，等 Agent 的目录列表刷新后
    // 优先切回同一个文件夹（换 Agent 时目录不该乱跳）。
    newSessionEntryRef.current = workspaceId || matched || !preferredPath ? null : { agentType: targetAgent, preferredPath };
    applySidebarSelection({ projectId, sessionId: null });
    // 清掉 store 里上一个会话的 id，避免「没选目录」时兜底回旧会话。
    useAgentStore.setState({ sessionId: null, messages: [] });
    setSessionDashboardOpen(false);
    setSessionDashboardVisible(false);
    setCollaborationDashboardOpen(false);
    setActiveCollaboration(null);
    setHubOpen(false);
    setNewSessionFocusNonce(nonce => nonce + 1);
    if (mobileDrawer) closeSidebarDrawer();
  };

  // Agent 切换后目录列表是异步刷新的：等同一个文件夹出现后再把新会话目录切过去。
  // 期间先沿用该 Agent 上次的目录，用户也可以随时手动改。
  useEffect(() => {
    const entry = newSessionEntryRef.current;
    if (!entry) return;
    if (selectedSessionId !== null) { newSessionEntryRef.current = null; return; }
    if (activeAgent !== entry.agentType) return;
    const pathMatch = entry.preferredPath
      ? projects.find(project => project.canCreateSession !== false && project.description === entry.preferredPath)
      : undefined;
    if (!pathMatch) return;
    newSessionEntryRef.current = null;
    if (pathMatch.id !== selectedProjectId) applySidebarSelection(selectProject(pathMatch.id));
  }, [activeAgent, projects, selectedProjectId, selectedSessionId]);

  const openAgentSession = (session: UnifiedSessionSummary, snapshot: AgentRailSessions, preservePagination = false) => {
    const partition = workspaceCacheRef.current.agents[session.agentType] ?? emptyAgentWorkspacePartition();
    workspaceCacheRef.current = { ...workspaceCacheRef.current, agents: { ...workspaceCacheRef.current.agents,
      [session.agentType]: { ...partition, workspaces: snapshot.workspaces, nextCursor: preservePagination ? partition.nextCursor : null,
        selectedWorkspaceId: session.projectId ?? null, selectedSessionId: session.id,
        expandedWorkspaceIds: [...new Set([...partition.expandedWorkspaceIds, ...(session.projectId ? [session.projectId] : [])])],
        sessions: Object.fromEntries(snapshot.workspaces.map(workspace => [workspace.workspaceId, {
          data: snapshot.sessions.filter(row => row.projectId === workspace.workspaceId),
          loaded: preservePagination ? partition.sessions[workspace.workspaceId]?.loaded ?? false : true,
          nextCursor: preservePagination ? partition.sessions[workspace.workspaceId]?.nextCursor ?? null : null,
        }])),
      },
    } };
    handleAgentChange(session.agentType, true);
    setSessionDashboardOpen(false); setCollaborationDashboardOpen(false); setActiveCollaboration(null);
    if (mobileDrawer) closeSidebarDrawer();
  };
  dashboardNavigation.current = intent => {
    if (intent.kind === "bots") {
      navigationRequest.current?.abort();
      navigationRequest.current = null;
      navigationHistory.current = null;
      setPendingSessionNavigation(null);
    }
    if (browserWorkspace) {
      if (intent.kind === "bots" || intent.kind === "dashboard" || intent.kind === "groups" || intent.kind === "group") {
        browserWorkspace.onNavigate(intent);
        return;
      }
      if (!assistantActive) browserWorkspace.onSelect(assistantTabId);
    }
    if (intent.kind === "bots") {
      if (webShell && window.parent !== window) {
        window.parent.postMessage({ type: SESSION_DASHBOARD_NAVIGATE, intent }, window.location.origin);
        return;
      }
      setSidebarDrawerOpen(false);
      leaveModelQuotasTab();
      setSessionDashboardOpen(false);
      setCollaborationDashboardOpen(false);
      setActiveCollaboration(null);
      setCalendarOpen(false);
      setHubOpen(false);
      setInlineGroupTarget(null);
      setInlineBotTarget(intent.sessionId ? { sessionId: intent.sessionId } : {});
      if (intent.sessionId) setBotSessionRequest({ sessionId: intent.sessionId });
      selectedSessionIdRef.current = null;
      setSelectedSessionId(null);
      return;
    }
    leaveBotsTab();
    leaveModelQuotasTab();
    if (intent.kind !== "group") clearInlineTargets();
    if (intent.kind === "session-list") {
      setSessionDashboardOpen(false);
      setCollaborationDashboardOpen(false);
      setActiveCollaboration(null);
      setHubOpen(false);
      setLandingSessionList(true);
      if (!mobileDrawer && sidebarCollapsed) toggleSidebar();
      setSidebarDrawerOpen(true);
      return;
    }
    if (webShell && window.parent !== window && ["dashboard", "groups", "group"].includes(intent.kind)) {
      window.parent.postMessage({ type: SESSION_DASHBOARD_NAVIGATE, intent }, window.location.origin);
      return;
    }
    navigationRequest.current?.abort();
    navigationHistory.current = null;
    const controller = new AbortController();
    navigationRequest.current = controller;
    setPendingSessionNavigation(intent.kind === "session" ? intent.session : null);
    if (intent.kind === "session") {
      setSessionDashboardOpen(false); setCollaborationDashboardOpen(false); setActiveCollaboration(null);
      setHubOpen(false);
      if (mobileDrawer) closeSidebarDrawer();
    }
    void (async () => {
      if (intent.kind === "dashboard") { openSessionDashboard(); return; }
      if (intent.kind === "groups") { openCollaborationDashboard(); return; }
      if (intent.kind === "new-session") { enterNewSessionComposer(); return; }
      if (intent.kind === "group") {
        const discussionId = intent.discussionId;
        openInlineGroup({ id: intent.groupId, name: intent.title } as CollaborationGroup, discussionId);
        const group = await collaborationRequest<CollaborationGroup>({ action: "group", groupId: intent.groupId });
        setInitialDiscussions(current => ({ ...current, [group.id]: discussionId }));
        openCollaboration(group); return;
      }
      if (intent.kind === "session") {
        const index = engineThreadIndexRef.current;
        const entry = index?.get(intent.session.id);
        const active = entry ? activeThreadSession(entry) : undefined;
        if (active) intent = { ...intent, session: { ...intent.session, ...active } };
      }
      const targetAgent = intent.kind === "agent" ? intent.agentType : intent.session.agentType;
      const health = runtimeHealth.some(runtime => runtime.agentType === targetAgent)
        ? runtimeHealth : await window.agentApi.getRuntimeHealth();
      if (controller.signal.aborted) return;
      if (health !== runtimeHealth) setRuntimeHealth(health);
      const unavailableMessage = agentUnavailableMessage(targetAgent, health);
      if (unavailableMessage) throw new Error(unavailableMessage);
      if (intent.kind === "agent") {
        handleAgentChange(intent.agentType);
        setSessionDashboardOpen(false); setCollaborationDashboardOpen(false); setActiveCollaboration(null);
        setSessionQuery(""); setSearchOpen(false);
        if (sidebarCollapsed) toggleSidebar();
        if (mobileDrawer) setSidebarDrawerOpen(true);
        return;
      }
      const cached = workspaceCacheRef.current.agents[intent.session.agentType];
      const snapshot = cached ? { workspaces: cached.workspaces, sessions: Object.values(cached.sessions).flatMap(entry => entry.data) } : undefined;
      const retained = selectedSessionIdRef.current !== intent.session.id
        && useAgentStore.getState().getMessagesForSession(intent.session.id).length > 0
        ? getCachedDashboardSession(intent.session, snapshot) : undefined;
      if (retained) {
        setInitialSessionHistory(undefined);
        navigationHistory.current = { controller, sessionId: retained.session.id };
        openAgentSession(retained.session, retained.snapshot, true);
        setPendingSessionNavigation(null);
        return;
      }
      const result = await resolveDashboardSession(window.agentApi, intent.session, controller.signal, snapshot);
      if (!controller.signal.aborted) {
        setInitialSessionHistory(result.initialHistory);
        openAgentSession(result.session, result.snapshot, true);
        navigationHistory.current = { controller, sessionId: result.session.id, seed: result.initialHistory };
      }
    })().catch(error => {
      if (controller.signal.aborted || error instanceof Error && error.name === "AbortError") return;
      if (error instanceof SessionNotFoundError && intent.kind === "session") {
        removeUnavailableSession(intent.session.id, intent.session.projectId, intent.session.agentType);
        setNotice({ message: "该会话已不存在，已从列表移除", type: "info" });
        return;
      }
      setNotice({ message: error instanceof Error ? error.message : "打开会话失败", type: "error", durationMs: 5000 });
    }).finally(() => {
      if (navigationRequest.current !== controller) return;
      // ChatView owns the second stage: keep the same loading surface until
      // the selected history (or its actionable error) has been restored.
      if (navigationHistory.current?.controller === controller) return;
      navigationRequest.current = null;
      setPendingSessionNavigation(null);
    });
  };

  useEffect(() => {
    document.body.dataset.agentroamChatNavigation = "ready";
    const local = (event: Event) => {
      const intent = readSessionDashboardIntent({ data: { type: SESSION_DASHBOARD_NAVIGATE, intent: (event as CustomEvent).detail }, origin: window.location.origin, source: window }, window.location.origin, window);
      if (intent) dashboardNavigation.current(intent);
    };
    const remote = (event: MessageEvent) => {
      const intent = readSessionDashboardIntent(event, window.location.origin, window.parent !== window ? window.parent : null);
      if (intent) dashboardNavigation.current(intent);
    };
    window.addEventListener(SESSION_DASHBOARD_NAVIGATE, local);
    window.addEventListener("message", remote);
    if (window.parent !== window) window.parent.postMessage({ type: SESSION_DASHBOARD_CHAT_READY, instanceId: chatNavigationInstance.current }, window.location.origin);
    const query = new URLSearchParams(location.search);
    const sessionId = query.get("session"), agent = query.get("agent");
    if (isPersonalAgentSessionId(sessionId)) dashboardNavigation.current({ kind: "bots", sessionId });
    else if (sessionId) void window.agentApi.getSession(sessionId, sessionId.startsWith("runtime:codex:")
      ? { limit: 1, view: "core" } : { limit: 1 }).then(value => {
      const session = value as UnifiedSessionSummary | null;
      if (!session?.id || !isAgentType(session.agentType)) {
        setNotice({ message: "原会话已不可用", type: "error" });
        return;
      }
      dashboardNavigation.current({ kind: "session", session });
    }).catch(error => setNotice({
      message: error instanceof Error ? `无法打开原会话（${error.message}）` : "无法打开原会话",
      type: "error",
    }));
    else if (query.get("view") === "bots") dashboardNavigation.current({ kind: "bots" });
    else if (query.get("newSession") === "1") enterNewSessionComposer();
    else if (isAgentType(agent)) dashboardNavigation.current({ kind: "agent", agentType: agent });
    return () => { delete document.body.dataset.agentroamChatNavigation; navigationRequest.current?.abort(); window.removeEventListener(SESSION_DASHBOARD_NAVIGATE, local); window.removeEventListener("message", remote); };
  }, []);

  // ── Toast notifications ─────────────────────────────────────────────────
  interface Toast {
    id: string;
    type: 'info' | 'success' | 'error';
    title: string;
    body: string;
    sessionId?: string;
  }
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);
  const addToast = useCallback((t: Omit<Toast, 'id'>) => {
    const id = crypto.randomUUID();
    setToasts((prev) => [...prev, { ...t, id }]);
    setTimeout(() => dismissToast(id), 12000);
  }, [dismissToast]);

  const browserOpenArtifact = browserWorkspace?.onOpenArtifact;
  const openArtifact = useCallback(async (path: string, line?: number) => {
    if (browserOpenArtifact) { browserOpenArtifact(path, line); return; }
    if (webShell) {
      postWebArtifactOpen(path, window, { line });
      return;
    }
    if (!fileWorkspaceGateway) return;
    if (supportsArtifactDefaultAppOpen(path) && window.agentApi?.artifactFileAction) {
      try {
        await window.agentApi.artifactFileAction(path, "open-default");
      } catch {
        addToast({
          type: "error",
          title: "无法打开 XMind 文件",
          body: "请确认文件仍在原位置，且系统已关联可打开 .xmind 的应用。",
        });
      }
      return;
    }
    if (path.startsWith("~/")) {
      const { home } = await fileWorkspaceGateway.request<{ home: string }>("hello");
      const resolved = resolveWebArtifactPath(path, null, home);
      if (!resolved) return;
      path = resolved;
    }
    setFileDrawerOpen(false);
    setFilePreview(current => !line && !current?.line && current?.path === path && current.browserPreview
      ? current : { path, browserPreview: true, line });
    setFileRevealRequest(null);
  }, [addToast, browserOpenArtifact, fileWorkspaceGateway, webShell]);

  async function loadProjects(
    agentType: AgentType = activeAgentRef.current,
    options: {
      refresh?: boolean;
      cursor?: string | null;
      since?: string | null;
      refreshLoadedSessions?: boolean;
    } = {},
  ) {
    if (!window.agentApi) return;
    const requestId = (workspaceRequestIds.current.get(agentType) ?? 0) + 1;
    workspaceRequestIds.current.set(agentType, requestId);
    setWorkspaceLoading(true);
    setWorkspaceError(null);
    try {
      const page = await window.agentApi.listAgentWorkspaces(agentType, {
        cursor: options.cursor,
        limit: 50,
        refresh: options.refresh,
        since: options.refresh ? (options.since ?? workspaceWatermark) : null,
      });
      if (activeAgentRef.current !== agentType || workspaceRequestIds.current.get(agentType) !== requestId) return;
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
        if (project.description && !(await window.agentApi!.checkProjectPath(project.description))) {
          invalid.add(project.id);
        }
      }));
      if (activeAgentRef.current !== agentType || workspaceRequestIds.current.get(agentType) !== requestId) return;
      setInvalidProjectIds(invalid);

      // Cached rows render immediately; page one then refreshes in place.
      if (options.refreshLoadedSessions !== false && !allSessionsLayout) {
        for (const projectId of cachedProjectIds) {
          if (invalid.has(projectId) || loadingProjectIdsRef.current.has(projectId)) continue;
          void loadSessions(projectId, { refresh: true, background: true });
        }
      }
    } catch (error) {
      if (activeAgentRef.current !== agentType || workspaceRequestIds.current.get(agentType) !== requestId) return;
      if (projectsRef.current.length > 0) setWorkspaceStale(true);
      setWorkspaceError(error instanceof Error ? error.message : "目录加载失败");
    } finally {
      if (activeAgentRef.current === agentType && workspaceRequestIds.current.get(agentType) === requestId) {
        setWorkspaceLoading(false);
      }
    }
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
    const agentApi = window.agentApi;
    if (!agentApi) return;
    // Directly opened sessions can have a local presentation workspace that
    // the native runtime cannot list. Their history is refreshed by ChatView.
    if (isSessionOnlyWorkspace(workspaceCacheRef.current.agents[activeAgentRef.current]?.workspaces
      .find(workspace => workspace.workspaceId === projectId))) return;
    if (!options.force && (options.cursor || options.background) && loadingProjectIdsRef.current.has(projectId)) return;
    const agentType = activeAgentRef.current;
    const requestKey = `${agentType}:${projectId}`;
    const requestId = (projectSessionRequestIds.current.get(requestKey) ?? 0) + 1;
    projectSessionRequestIds.current.set(requestKey, requestId);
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
      if (activeAgentRef.current !== agentType || projectSessionRequestIds.current.get(requestKey) !== requestId) return;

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
        if (activeAgentRef.current !== agentType || projectSessionRequestIds.current.get(requestKey) !== requestId) return;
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
      if (projectSessionRequestIds.current.get(requestKey) !== requestId) return;
      setStaleProjectIds((prev) => new Set(prev).add(projectId));
      setProjectSessionErrors((prev) => ({
        ...prev,
        [projectId]: error instanceof Error ? error.message : "会话加载失败",
      }));
    } finally {
      if (projectSessionRequestIds.current.get(requestKey) === requestId) {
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
    if (!window.agentApi) return;
    const list = await window.agentApi.listChildSessions(parentSessionId) as Session[];
    setChildSessionsByParent((prev) => ({
      ...prev,
      [parentSessionId]: list.sort((a, b) => (a.created < b.created ? -1 : 1)),
    }));
  };

  const newSessionInWindow = taskSplitOpen && !hubOpen && !calendarOpen && !sessionDashboardOpen
    && !collaborationDashboardOpen && !activeCollaboration;
  const handleNewRuntimeSession = (projectId: string, agentType: AgentType) => {
    const workspace = projectsRef.current.find(project => project.id === projectId);
    if (!workspace || workspace.canCreateSession === false) return;
    if (newSessionInWindow) { handleNewSessionWindow(agentType, workspace.description || undefined); return; }
    enterNewSessionComposer(agentType, projectId);
  };

  const handleNewSessionWindow = (agentType: AgentType = activeAgentRef.current, workspacePath = selectedWorkspacePath || undefined) => {
    void openNewSessionWindow({ agentType, workspacePath }).catch(error => {
      setNotice({ message: error instanceof Error ? error.message : "无法打开新会话窗口，请重试", type: "error" });
    });
  };
  const handleBottomNewSession = () => {
    if (newSessionInWindow) handleNewSessionWindow();
    else postDashboardIntent({ kind: "new-session" });
  };

  useEffect(() => {
    if (!window.agentApi) return;
    // Projects are the only blocking sidebar request. Settings and runtime
    // health hydrate independently; sessions load when a project is opened.
    void loadProjects(activeAgentRef.current, {
      refresh: (workspaceCacheRef.current.agents[activeAgentRef.current]?.workspaces.length ?? 0) > 0,
    });
    void useSettingsStore.getState().loadFromSystem();
    // loadProjects is stable for the lifetime of this mounted App.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!pageActive || !window.agentApi) return;
    let cancelled = false;
    let timer: number | undefined;
    const refresh = async () => {
      let delay = 30_000;
      try {
        const health = await window.agentApi.getRuntimeHealth();
        if (!cancelled) setRuntimeHealth(health);
      } catch {
        // Keep the last report and recover promptly from a temporary connection failure.
        delay = 3_000;
      } finally {
        if (!cancelled) timer = window.setTimeout(refresh, delay);
      }
    };
    void refresh();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [pageActive]);

  useEffect(() => {
    if (!runtimeHealth.length || selectedSessionIdRef.current || !agentUnavailableMessage(activeAgentRef.current, runtimeHealth)) return;
    const [firstAvailable] = availableAgentTypes(runtimeHealth);
    if (firstAvailable) handleAgentChange(firstAvailable);
    // The current sidebar selection is read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeHealth]);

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

  useEffect(() => {
    if (!window.agentApi || allSessionsLayout) return;
    let cancelled = false;
    const refresh = () => {
      if (cancelled || !isPageActive()) return;
      const visibleProjectIds = visibleWorkspaceIds(selectedProjectId, expandedProjects);
      const refreshProjectIds = refreshableWorkspaceIds(
        visibleProjectIds,
        invalidProjectsRef.current,
        loadingProjectIdsRef.current,
      );
      for (const projectId of refreshProjectIds) {
        void loadSessions(projectId, {
          refresh: true,
          background: loadedProjectIdsRef.current.has(projectId),
        });
      }
    };
    const handleVisibilityChange = () => {
      if (isPageActive()) refresh();
    };
    // The phone keeps the iframe mounted while its drawer is closed. Read
    // native recency when opening it instead of waiting for the next poll.
    if (mobileDrawer && sidebarDrawerOpen) refresh();
    const timer = window.setInterval(refresh, 10_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const parent = webShell && window.parent !== window ? window.parent : null;
    parent?.addEventListener("focus", refresh);
    parent?.addEventListener("pageshow", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      parent?.removeEventListener("focus", refresh);
      parent?.removeEventListener("pageshow", refresh);
    };
    // Visible workspaces are refreshed together so collapsed cached summaries
    // cannot leave a completed native session appearing active indefinitely.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAgent, allSessionsLayout, expandedProjects, selectedProjectId, mobileDrawer, sidebarDrawerOpen, webShell]);

  // The gateway's default working directory follows the selected project's root.
  useEffect(() => {
    if (selectedProjectId && selectedProjectPath) void window.agentApi?.setProjectWorkingDir(selectedProjectPath);
  }, [selectedProjectId, selectedProjectPath]);

  /** Project rows establish the workspace context and independently control disclosure. */
  const handleToggleProject = (projectId: string) => {
    applySidebarSelection(selectProject(projectId));
    const opening = !expandedProjects.has(projectId);
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (opening) next.add(projectId); else next.delete(projectId);
      return next;
    });
    if (opening) {
      const hasCache = loadedProjectIdsRef.current.has(projectId);
      void loadSessions(projectId, { refresh: true, background: hasCache, force: true });
    }
  };

  const importProjectPath = async (selectedPath: string) => {
    if (!window.agentApi) throw new Error("agentApi 未就绪，请重启应用");
    const normalizedPath = selectedPath.replace(/\\/g, "/");
    const segments = normalizedPath.split("/").filter(Boolean);
    const name = segments[segments.length - 1] || normalizedPath || "导入的项目";
    const result = await window.agentApi.importAgentWorkspace(
      activeAgentRef.current,
      normalizedPath,
      name,
    ) as ImportAgentWorkspaceResult;
    await loadProjects(activeAgentRef.current, { refresh: true, refreshLoadedSessions: false });
    applySidebarSelection(selectProject(result.workspace.workspaceId));
    await loadSessions(result.workspace.workspaceId, { refresh: true });
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      next.add(result.workspace.workspaceId);
      return next;
    });
    setNotice({
      message: result.existing ? "该文件夹已在当前 Agent 的目录中" : `已导入：${result.workspace.name}`,
      type: result.existing ? "info" : "success",
      durationMs: 3000,
    });
  };

  const handleImportProject = () => {
    if (!window.agentApi) {
      setNotice({ message: "agentApi 未就绪，请重启应用", type: "error" });
      return;
    }
    setHostProjectPickerOpen(true);
  };

  const handleDeleteProject = async (projectId: string) => {
    if (!window.agentApi) return;
    try {
      await window.agentApi.deleteProject(projectId);
      if (selectedProjectId === projectId) {
        setSelectedProjectId(null);
        setSelectedSessionId(null);
        setTodos([]);
      }
      setNotice({ message: "项目删除成功", type: "success" });
      await loadProjects();
    } catch (err) {
      setNotice({ message: err instanceof Error ? err.message : "项目删除失败", type: "error" });
    }
  };

  const handleProjectContextMenu = (
    event: ReactMouseEvent<HTMLElement>,
    project: Project,
    isInvalid: boolean,
  ) => {
    const showMenu = window.agentApi?.showDirectoryContextMenu;
    const path = getDesktopDirectoryContextMenuPath(project, {
      isInvalid,
      supported: typeof showMenu === "function",
      webShell,
    });
    if (!path || !showMenu) return;
    event.preventDefault();
    void showMenu(path).catch((error) => {
      setNotice({ message: error instanceof Error ? error.message : "无法打开当前文件夹", type: "error" });
    });
  };

  const requestDeleteSession = (session: Pick<Session, "id" | "agentType" | "projectId" | "title">, anchor: SidebarDeleteAnchor) => {
    setSessionDeleteRequest({ session, anchor });
  };

  const requestInvalidWorkspaceDelete = (project: Project, anchorElement: HTMLElement) => {
    const rect = anchorElement.getBoundingClientRect();
    setInvalidWorkspaceDeleteRequest({
      project,
      agentType: activeAgentRef.current,
      anchor: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
    });
  };

  const confirmInvalidWorkspaceDelete = async () => {
    if (!window.agentApi || !invalidWorkspaceDeleteRequest || invalidWorkspaceDeletePending) return;
    const { project, agentType } = invalidWorkspaceDeleteRequest;
    setInvalidWorkspaceDeletePending(true);
    try {
      await window.agentApi.removeInvalidAgentWorkspace(agentType, project.id);
      if (activeAgentRef.current === agentType && selectedProjectIdRef.current === project.id) {
        applySidebarSelection(EMPTY_SIDEBAR_SELECTION);
      }
      setNotice({ message: `已移除失效目录「${project.name}」`, type: "success" });
      if (activeAgentRef.current === agentType) await loadProjects(agentType, { refresh: true });
    } catch (err) {
      setNotice({ message: err instanceof Error ? err.message : "目录删除失败", type: "error" });
    } finally {
      setInvalidWorkspaceDeletePending(false);
      setInvalidWorkspaceDeleteRequest(null);
    }
  };

  const removeUnavailableSession = (sessionId: string, projectId: string | undefined, agentType: AgentType) => {
    const ownerProjectId = projectId ?? selectedProjectIdRef.current;
    if (ownerProjectId) {
      const requestKey = `${agentType}:${ownerProjectId}`;
      projectSessionRequestIds.current.set(
        requestKey,
        (projectSessionRequestIds.current.get(requestKey) ?? 0) + 1,
      );
    }
    const removal = removeSessionFromCollections(
      sessionsByProjectRef.current,
      childSessionsByParentRef.current,
      [],
      sessionId,
    );
    setDeletedSessionIds(previous => [...new Set([...previous, ...removal.removedIds])]);
    removeSessionsFromAllSessionsCache(removal.removedIds);
    sessionsByProjectRef.current = removal.sessionsByProject;
    childSessionsByParentRef.current = removal.childSessionsByParent;
    setSessionsByProject(removal.sessionsByProject);
    setChildSessionsByParent(removal.childSessionsByParent);
    removePinnedSessions(removal.removedIds);
    const partition = workspaceCacheRef.current.agents[agentType];
    if (partition) {
      const cache = {
        ...workspaceCacheRef.current,
        agents: {
          ...workspaceCacheRef.current.agents,
          [agentType]: removeSessionIdsFromWorkspacePartition(partition, removal.removedIds),
        },
      };
      workspaceCacheRef.current = cache;
      writeAgentWorkspaceCache(cache);
    }
    if (selectedSessionIdRef.current && removal.removedIds.includes(selectedSessionIdRef.current)) {
      applySidebarSelection({ projectId: selectedProjectIdRef.current, sessionId: null });
    }
    void refreshEngineThreadIndex();
    setAllSessionsRevision(revision => revision + 1);
    if (ownerProjectId && agentType === activeAgentRef.current) void loadSessions(ownerProjectId, { refresh: true, background: true });
  };

  const handleSessionNotFound = (sessionId: string) => {
    if (selectedSessionIdRef.current !== sessionId) return;
    const session = Object.values(sessionsByProjectRef.current).flat().find(item => item.id === sessionId);
    removeUnavailableSession(sessionId, session?.projectId, session?.agentType ?? activeAgentRef.current);
    setNotice({ message: "该会话已不存在，已从列表移除", type: "info" });
  };

  const confirmDeleteSession = async () => {
    if (!window.agentApi || !sessionDeleteRequest || sessionDeletePending) return;
    const { session } = sessionDeleteRequest;
    setSessionDeletePending(true);
    try {
      await window.agentApi.deleteSession(session.id);
      removeUnavailableSession(session.id, session.projectId, session.agentType);
      setNotice({ message: "会话删除成功", type: "success" });
      setSessionDeleteRequest(null);
    } catch (err) {
      setNotice({ message: err instanceof Error ? err.message : "会话删除失败", type: "error" });
    } finally {
      setSessionDeletePending(false);
    }
  };

  const renderProjectSession = (session: Session, projectId: string) => {
    const isActiveSession = selectedSessionId === session.id;
    const visualState = getSidebarSessionVisualState(sessionActivity(session, projectId));
    const children = childSessionsByParent[session.id] ?? [];
    const child = Boolean(session.parentSessionId);
    const expanded = projectSessionDisclosure.expandedIds.has(session.id);

    return (
      <div key={session.id} className="sidebar-session-tree">
        <SidebarSessionRow
          session={{
            id: session.id,
            title: session.title,
            visualState,
            statusLabel: SIDEBAR_SESSION_STATUS_LABELS[visualState],
            completedAt: sessionCompletedAt(session),
            occupiedExternally: session.agentType !== "codex"
              && session.occupancy === "owned-externally",
            canDelete: session.canDelete,
            active: isActiveSession,
            child,
            expanded,
            compatibility: session.compatibility,
            pinned: pinnedSessionIdSet.has(session.id),
          }}
          onSelect={() => {
            if (mobileDrawer) closeSidebarDrawer();
            applySidebarSelection(selectSession(projectId, session.id));
          }}
          onToggleChildren={children.length ? () => projectSessionDisclosure.toggle(session.id) : undefined}
          onPin={child ? undefined : () => togglePinnedSession(session.id)}
          deleteLabel={child ? "删除子会话" : undefined}
          onDelete={(anchor) => requestDeleteSession(session, anchor)}
        />
        {expanded && children.length > 0 && <div className="sidebar-session-children" role="group" aria-label={`${session.title}的子会话`}>
          {children.map(item => renderProjectSession(item, projectId))}
        </div>}
      </div>
    );
  };

  const renderSearchSession = ({ session, children }: SessionTreeNode<Session>): React.ReactNode => {
    const visualState = getSidebarSessionVisualState(sessionActivity(session));
    const expanded = searchSessionDisclosure.expandedIds.has(session.id);
    return <div key={session.id}>
      <SidebarSessionRow
        session={{
          id: session.id,
          title: session.title,
          visualState,
          statusLabel: SIDEBAR_SESSION_STATUS_LABELS[visualState],
          completedAt: sessionCompletedAt(session),
          occupiedExternally: session.agentType !== "codex" && session.occupancy === "owned-externally",
          canDelete: session.canDelete,
          active: selectedSessionId === session.id,
          child: Boolean(session.parentSessionId),
          expanded,
          compatibility: session.compatibility,
          pinned: pinnedSessionIdSet.has(session.id),
        }}
        onSelect={() => {
          const projectId = session.projectId && projects.some((p) => p.id === session.projectId)
            ? session.projectId : null;
          applySidebarSelection(selectSession(projectId, session.id));
          setSearchOpen(false);
          if (mobileDrawer) closeSidebarDrawer();
        }}
        onPin={session.parentSessionId ? undefined : () => togglePinnedSession(session.id)}
        onToggleChildren={children.length ? () => searchSessionDisclosure.toggle(session.id) : undefined}
        onDelete={(anchor) => requestDeleteSession(session, anchor)}
      />
      {expanded && children.length > 0 && <div className="sidebar-session-children" role="group" aria-label={`${session.title}的子会话`}>
        {children.map(renderSearchSession)}
      </div>}
    </div>;
  };

  const workspaceTreeOpen = browserWorkspace?.treeOpen ?? fileDrawerOpen;
  const workspacePreviewOpen = browserWorkspace?.previewOpen ?? Boolean(filePreviewPath);
  const workspaceFileClasses = `${fileWorkspaceGateway || browserWorkspace ? " file-workspace-capable" : ""}${workspaceTreeOpen ? " file-workspace-open" : ""}${workspacePreviewOpen ? " file-workspace-preview-open" : ""}`;
  const fileWorkspaceContent = browserWorkspace ? browserWorkspace.files : fileWorkspaceGateway && (fileDrawerOpen || filePreviewPath) && (
    <Suspense fallback={<SessionLoading label="正在打开文件" />}><FileWorkspaceDrawer
      treeOpen={fileDrawerOpen}
      gateway={fileWorkspaceGateway}
      cwd={selectedWorkspacePath}
      selection={filePreview}
      revealRequest={fileRevealRequest}
      onSelectPath={path => setFilePreview(current => !path ? null : current?.path === path ? current : { path })}
      onClose={closeFileDrawer}
      onToggleTree={fileDrawerOpen ? closeFileDrawer : openFileDrawer}
    /></Suspense>
  );

  const chatHeaderProps = {
    onOpenSettings: toggleSettings,
    settingsOpen: showSettings,
    appearanceOpen: showAppearance,
    onToggleAppearance: toggleAppearance,
    onHideToBackground: () => void hideToBackground(),
    hideToBackgroundTitle: wakeEnabled ? `隐藏到后台（说“${wakeWord}”唤醒）` : "隐藏到后台",
    onOpenBots: browserWorkspace || window.parent === window ? () => dashboardNavigation.current({ kind: "bots" }) : undefined,
    onOpenSessionDashboard: desktopWorkspaceLayout ? openSessionDashboard : undefined,
    onOpenCollaborationDashboard: desktopWorkspaceLayout ? openCollaborationDashboard : undefined,
    onToggleFiles: browserWorkspace?.onToggleFiles ?? (fileWorkspaceGateway ? () => {
      if (hasDesktopWorkspaceTabs && activeWorkspaceTab !== "bots") selectWorkspaceTab("assistant");
      if (fileDrawerOpen) closeFileDrawer(); else openFileDrawer();
    } : undefined),
    onOpenCalendar: !webShell ? () => {
      if (hasDesktopWorkspaceTabs) selectWorkspaceTab("assistant");
      openCalendar();
    } : undefined,
    onOpenModelQuotas: !webShell ? () => selectWorkspaceTab("model-quotas") : undefined,
  };

  const sidebarSearch = <button
    type="button"
    className="sidebar-search-field"
    onClick={() => { searchSessionDisclosure.collapseAll(); setSearchOpen(true); setSearchListLimit(10); }}
    title="搜索会话"
    aria-label="搜索会话"
  >
    <Search size={15} aria-hidden="true" />
    <span>搜索会话</span>
    <kbd>⌘ K</kbd>
  </button>;

  return (
    <UpdateNotice api={window.agentApi} enabled={document.body.dataset.nativeApp !== "1" && (!webShell || window.parent === window)}
      product={webShell ? "AgentRoam CLI" : "AgentRoam"} scope={webShell ? "cli" : "desktop"}
      hint={webShell ? "更新期间电脑服务会短暂重启" : undefined}>
    <WorkspaceShell desktopLayout={desktopWorkspaceLayout}
      nativePlatform={!webShell && /Mac/.test(navigator.platform) ? "darwin" : undefined}
      viewportHeight={webShell ? "100dvh" : "100vh"}
      sidebarCollapsed={sidebarHidden} sidebarDragging={sidebarDragging}
      tabs={hasWorkspaceTabs && <DesktopWorkspaceTabs
        desktopAppearance={desktopWorkspaceLayout}
        browserTabs={browserWorkspace ? { tabs: browserWorkspace.tabs, onReorder: browserWorkspace.onReorder } : undefined}
        sessionDashboardVisible={sessionDashboardVisible}
        modelQuotasVisible={modelQuotasTab !== "closed"}
        activeId={activeWorkspaceTab}
        onActionsTarget={hasDesktopWorkspaceTabs ? setWorkspaceActionsTarget : undefined}
        onSelect={selectWorkspaceTab}
        onClose={browserWorkspace?.onClose ?? (id => {
          if (id === "bots") {
            setBotsTab("closed");
          } else if (id === "model-quotas") {
            setModelQuotasTab("closed");
          } else if (id === "sessions") {
            setSessionDashboardVisible(false); setSessionDashboardOpen(false);
          } else if (id === "dashboard") {
            setCollaborationDashboardVisible(false);
            setCollaborationDashboardOpen(false);
          } else {
            setCollaborationTabs(current => current.filter(group => group.id !== id));
            if (activeCollaboration === id) setActiveCollaboration(null);
          }
        })}
      />}>
      <SupervisionNotifier onOpen={openSessionDashboard}/>
      {collaborationCreateOpen && createPortal(<CollaborationCreateDialog
        cwd={selectedWorkspacePath || undefined}
        health={runtimeHealth}
        onClose={() => setCollaborationCreateOpen(false)}
        onCreated={group => {
          setCollaborationCreateOpen(false);
          setCollaborationGroupsRevision(revision => revision + 1);
          setAllSessionsRevision(revision => revision + 1);
          openCollaboration(group);
        }}
      />, document.body)}
      {botsTabVisible && <div className="collab-desktop-overlay" style={{ display: botsTabActive ? undefined : "none" }}>
        <Suspense fallback={<WorkspaceTabLoading tab="bots" />}>
          <PersonalAgentWorkspace visible={botsTabActive} sessionRequest={botSessionRequest} onOpenExecution={session => dashboardNavigation.current({ kind: "session", session })}
            workspaceHeaderActions={hasDesktopWorkspaceTabs ? {
              ...chatHeaderProps, filesOpen: workspaceTreeOpen, desktopTarget: botsTabActive ? workspaceActionsTarget : null,
              browserActions: browserWorkspace?.headerActions,
              headerAccessory: browserWorkspace?.headerAccessory,
            } : undefined}
            onOpenArtifact={openArtifact} fileWorkspace={botsTabActive ? fileWorkspaceContent : undefined} />
        </Suspense>
      </div>}
      {modelQuotasTab !== "closed" && <div className="collab-desktop-overlay" style={{ display: modelQuotasTabActive ? undefined : "none" }}>
        {modelQuotasTabActive && <ChatHeaderActions {...chatHeaderProps} desktopTarget={workspaceActionsTarget} />}
        <Suspense fallback={<WorkspaceTabLoading tab="model-quotas" />}>
          <ModelQuotasPage visible={modelQuotasTabActive} />
        </Suspense>
      </div>}
      {browserWorkspace?.panes}
      {(activeCollaboration || collaborationDashboardOpen || sessionDashboardOpen) && <div className="collab-desktop-overlay">
        <div className={`workspace-page-body${browserWorkspace ? ` app-main${workspaceFileClasses}` : ""}`}>
          <div className="collab-desktop-body">
            <Suspense fallback={<WorkspaceTabLoading tab={sessionDashboardOpen ? "session-dashboard" : collaborationDashboardOpen ? "collaboration-dashboard" : "collaboration"} />}>
              {sessionDashboardOpen ? <SessionDashboard
                onNewSession={browserWorkspace ? () => dashboardNavigation.current({ kind: "new-session" }) : handleBottomNewSession}
                onOpenGroup={item => dashboardNavigation.current({ kind: "group", groupId: item.group.id, title: item.group.name, discussionId: item.discussionId })}
                onOpenSession={session => dashboardNavigation.current({ kind: "session", session })}
                onViewAgent={agentType => dashboardNavigation.current({ kind: "agent", agentType })}
                onViewGroups={openCollaborationDashboard}
                onClose={() => {
                  if (browserWorkspace) browserWorkspace.onClose(activeWorkspaceTab);
                  else { setSessionDashboardOpen(false); setSessionDashboardVisible(false); }
                }}
              /> : collaborationDashboardOpen ? <CollaborationDashboard cwd={selectedWorkspacePath || undefined}
                onOpen={openCollaboration}
                onClose={() => {
                  if (browserWorkspace) browserWorkspace.onClose(activeWorkspaceTab);
                  else { setCollaborationDashboardOpen(false); setCollaborationDashboardVisible(false); }
                }}
                onChanged={(id, group) => {
                  if (browserWorkspace) { browserWorkspace.onGroupChanged(id, group?.name); return; }
                  setCollaborationGroupsRevision(revision => revision + 1);
                  setCollaborationTabs(current => group ? current.map(item => item.id === id ? group : item) : current.filter(item => item.id !== id));
                  if (!group && activeCollaboration === id) setActiveCollaboration(null);
                }}
              /> : activeCollaboration && <CollaborationPage
                key={`${activeCollaboration}-${browserWorkspace?.group?.revision ?? collaborationGroupsRevision}`}
                groupId={activeCollaboration}
                initialDiscussionId={browserWorkspace?.group?.discussionId ?? initialDiscussions[activeCollaboration]}
              />}
            </Suspense>
          </div>
          {browserWorkspace && fileWorkspaceContent}
        </div>
      </div>}
      <DesktopLiveControlBanner />
      {!mobileDrawer && !assistantHidden && <AgentSessionRail hidden={!sidebarHidden}
        value={activeAgent} health={runtimeHealth} selectedSessionId={selectedSessionId}
        getActivity={sessionActivity} onChange={handleAgentChange}
        onSelect={openAgentSession}
        onNewSession={agentType => {
          if (newSessionInWindow) handleNewSessionWindow(agentType);
          else enterNewSessionComposer(agentType);
        }}
      />}
      {/* Web mobile: drawer mask + hamburger */}
      {mobileDrawer && sidebarDrawerOpen && (
        <div
          className="mobile-drawer-scrim"
          onClick={closeSidebarDrawer}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.45)", zIndex: 1150 }}
        />
      )}
      {mobileDrawer && !sidebarDrawerOpen && !botsTabActive && (
        <button
          className="mobile-drawer-toggle"
          onClick={() => setSidebarDrawerOpen(true)}
          aria-label="会话列表"
          aria-expanded={false}
          style={{
            position: "fixed",
            top: "calc(env(safe-area-inset-top) + 8px)",
            left: 10,
            zIndex: 1250,
            width: 34,
            height: 34,
            borderRadius: 9,
            border: "1px solid var(--border-default)",
            background: "var(--bg-glass, rgba(18,20,28,.82))",
            color: "var(--text-secondary)",
            display: "grid",
            placeItems: "center",
            backdropFilter: "blur(8px)",
            WebkitAppRegion: "no-drag",
            cursor: "pointer",
          } as React.CSSProperties}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M3 6h18M3 12h18M3 18h18" />
          </svg>
        </button>
      )}
      <div className="app-accent-glow" style={{
        position: "absolute",
        top: "-120px",
        left: "-80px",
        width: 320,
        height: 320,
        borderRadius: "50%",
        background: "radial-gradient(circle, var(--accent-glow) 0%, transparent 70%)",
        pointerEvents: "none",
        zIndex: 0,
      }} />

      <aside
        className={`app-sidebar${navigationLayout === "agent-rail" ? " has-agent-navigation" : ""}${allSessionsLayout ? " has-all-sessions" : ""}`}
        id="workspace-sidebar"
        aria-hidden={assistantHidden || sidebarHidden || (mobileDrawer && !sidebarDrawerOpen)}
        ref={element => { if (element) element.inert = assistantHidden || sidebarHidden || (mobileDrawer && !sidebarDrawerOpen); }}
        style={{
          width: sidebarWidth,
          flexShrink: 0,
          marginLeft: sidebarHidden ? -sidebarWidth : 0,
          display: "flex",
          flexDirection: "column",
          background: "var(--bg-surface)",
          borderRight: "1px solid var(--border-subtle)",
          paddingTop: hasDesktopWorkspaceTabs ? 0 : !webShell ? 56 : browserWorkspace ? 8 : 12,
          position: "relative",
          zIndex: 10,
          overflow: "hidden",
          ...(mobileDrawer ? {
            position: "fixed" as const,
            top: 0,
            bottom: 0,
            left: 0,
            width: landingSessionList ? "100%" : "min(82vw, 320px)",
            zIndex: 1200,
            transform: sidebarDrawerOpen ? "translateX(0)" : "translateX(-103%)",
            transition: "transform .24s ease",
            boxShadow: "12px 0 32px rgba(0,0,0,.5)",
            padding: "calc(env(safe-area-inset-top) + 12px) 0 0",
          } : {}),
        }}
      >
        {!webShell && !hasDesktopWorkspaceTabs && <div className="sidebar-window-drag-region" aria-hidden="true" />}
        {/* Logo / brand */}
        {!hasDesktopWorkspaceTabs && (navigationLayout === "agent-rail" ? <AgentWorkspaceHeader
          value={activeAgent}
          health={runtimeHealth}
          onClose={mobileDrawer || webShell && document.body.dataset.nativeApp === "1"
            ? () => { if (mobileDrawer) closeSidebarDrawer(); else toggleSidebar(); }
            : undefined}
        /> : <div className="app-sidebar-brand" style={{
          padding: "0 20px 10px",
        }}>
          <div className="sidebar-brand-row">
            <div className="sidebar-brand-mark" aria-hidden="true">
              <AgentBrandIcon agentType="customer-agent" size={24} />
            </div>
            <span className="sidebar-brand-name">{landingSessionList ? "Agents" : "AgentRoam"}</span>
            <div className="sidebar-brand-actions">
              {landingSessionList
                ? <button type="button" className="ui-icon-button" aria-label={mobileDrawer ? "收起会话列表" : "恢复侧栏布局"}
                    onClick={closeSidebarDrawer}><X size={16} /></button>
                : <SidebarLayoutSwitcher />}
            </div>
          </div>
        </div>)}

        {allSessionsLayout ? <AllSessionsSidebar
          deletedSessionIds={deletedSessionIds}
          supersededSessionIds={supersededSessionIds}
          selectedSessionId={inlineBotTarget || inlineGroupTarget ? null : selectedSessionId}
          pendingSession={createdSessionReceipt}
          runningSessionId={runningSessionId}
          needsInput={sessionsNeedingInput}
          pinnedIds={pinnedSessionIds}
          revision={allSessionsRevision}
          searchAction={hasDesktopWorkspaceTabs ? <SidebarLayoutSwitcher /> : undefined}
          selectedBotId={inlineBotTarget?.botId ?? null}
          selectedGroupId={inlineGroupTarget?.groupId ?? null}
          onOpenBot={openInlineBot}
          onOpenGroup={group => openInlineGroup(group)}
          onCreateBot={() => setBotPanelView({ kind: "settings" })}
          onCreateGroup={() => setCollaborationCreateOpen(true)}
          onCreateSession={handleBottomNewSession}
          onSelect={session => dashboardNavigation.current({ kind: "session", session })}
          onPin={togglePinnedSession}
          onDelete={requestDeleteSession}
        /> : <>
        {desktopWorkspaceLayout && (hasDesktopWorkspaceTabs
          ? <div className="sidebar-search-row">{sidebarSearch}<SidebarLayoutSwitcher /></div>
          : sidebarSearch)}
        <AgentWorkspaceSwitcher
          vertical={navigationLayout === "agent-rail"}
          value={activeAgent}
          health={runtimeHealth}
          onChange={handleAgentChange}
        />

        {!desktopWorkspaceLayout && sidebarSearch}

        <div className="sidebar-project-toolbar">
          <div className="sidebar-project-heading">
            <span className="sidebar-project-title">目录</span>
            <span className="sidebar-project-count" aria-label={`${sidebarProjects.length} 个目录`}>{sidebarProjects.length}</span>
          </div>
          <div className="sidebar-project-actions">
            <button
              type="button"
              onClick={(event) => {
                if (allProjectsCollapsed) handleExpandAllSessions(); else handleCollapseAllSessions();
                blurDeactivatedPointerToggle(event, allProjectsCollapsed);
              }}
              title={allProjectsCollapsed ? "展开全部目录" : "折叠全部目录"}
              aria-label={allProjectsCollapsed ? "展开全部目录" : "折叠全部目录"}
              aria-pressed={allProjectsCollapsed}
              disabled={collapsibleProjectIds.length === 0}
              className={`ui-icon-button sidebar-collapse-all${allProjectsCollapsed ? " is-active" : ""}`}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {allProjectsCollapsed ? (
                  <>
                    <path d="m7 6 5 5 5-5" />
                    <path d="m7 13 5 5 5-5" />
                  </>
                ) : (
                  <>
                    <path d="m17 11-5-5-5 5" />
                    <path d="m17 18-5-5-5 5" />
                  </>
                )}
              </svg>
            </button>
            <button
              type="button"
              onClick={(event) => {
                setRunningFirst(!runningFirst);
                blurDeactivatedPointerToggle(event, runningFirst);
              }}
              title={runningFirst ? "按新建时间排序" : "进行中会话优先"}
              aria-label={runningFirst ? "按新建时间排序" : "进行中会话优先"}
              aria-pressed={runningFirst}
              className={`ui-icon-button sidebar-session-sort${runningFirst ? " is-active" : ""}`}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 6h10M3 12h7M3 18h4" />
                <path d="m15 9 3-3 3 3M18 6v12" />
              </svg>
            </button>
            <SidebarRefreshButton
              loading={workspaceLoading}
              error={sidebarProjects.length > 0 ? null : workspaceError}
              onRefresh={() => void loadProjects(activeAgent, { refresh: true })}
            />
            <button
              type="button"
              onClick={() => void handleImportProject()}
              title="导入目录"
              aria-label="导入目录"
              className="ui-icon-button"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>
        </div>

        {/* Project + session list */}
        <div
          ref={sidebarScrollRef}
          className="app-sidebar-scroll"
          onPointerDownCapture={blurActiveTextEntry}
          onScroll={(event) => {
            const element = event.currentTarget;
            const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
            if (nearBottom && workspaceNextCursor && !workspaceLoading) {
              void loadProjects(activeAgent, { cursor: workspaceNextCursor });
            }
            if (mobileDrawer) {
              const viewport = element.getBoundingClientRect();
              const projectBlocks = element.querySelectorAll<HTMLElement>("[data-sidebar-project-id]");
              for (const block of projectBlocks) {
                const projectId = block.dataset.sidebarProjectId;
                if (!projectId || !expandedProjects.has(projectId)) continue;
                const bounds = block.getBoundingClientRect();
                if (bounds.bottom < viewport.top || bounds.bottom > viewport.bottom + 120) continue;
                const nextCursor = sessionNextCursors[projectId];
                if (nextCursor && !loadingProjectIdsRef.current.has(projectId)) {
                  void loadSessions(projectId, { cursor: nextCursor });
                }
              }
            }
          }}
          style={{ minHeight: 0, flex: 1, overflow: "auto", padding: "0 10px" }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 2, marginBottom: 12 }}>
            {pinnedRootSessions.length > 0 && (
              <section className="sidebar-pinned-section" aria-label="置顶会话">
                <div className="sidebar-pinned-heading">置顶</div>
                {pinnedRootSessions.map(({ projectId, session }) => renderProjectSession(session, projectId))}
              </section>
            )}
            {orderedSidebarProjects.map((project) => {
              const isSelected = selectedProjectId === project.id && selectedSessionId === null;
              const isExpanded = expandedProjects.has(project.id);
              const hasLoadedProject = loadedProjectIds.has(project.id);
              const isProjectLoading = loadingProjectIds.has(project.id);
              const projectSessionError = projectSessionErrors[project.id];
              const projectSessions = displaySessionsByProject[project.id] ?? [];
              const unpinnedProjectSessions = projectSessions.filter(
                (session) => !pinnedSessionIdSet.has(session.id),
              );
              const orderedProjectSessions = runningFirst
                ? sortRunningSessionsFirst(unpinnedProjectSessions, isSessionRunning)
                : unpinnedProjectSessions;
              const projSessions = orderedProjectSessions;
              const manySession = projSessions.length > 10;
              const isInvalid = invalidProjectIds.has(project.id);
              return (
                <div
                  key={project.id}
                  className="sidebar-project-block"
                  data-sidebar-project-id={project.id}
                  aria-busy={isProjectLoading}
                >
                  {/* Project row */}
                  <div
                    className={`sidebar-row sidebar-project-row${isInvalid ? " sidebar-project-row--invalid" : ""} ${isSelected && !isInvalid ? "sidebar-row-active" : ""}`}
                    onContextMenu={(event) => handleProjectContextMenu(event, project, isInvalid)}
                    style={{ paddingRight: 4 }}
                  >
                    <button
                      className="sidebar-project-button"
                      onClick={() => {
                        if (isInvalid) return;
                        handleToggleProject(project.id);
                      }}
                      disabled={isInvalid}
                      aria-expanded={isExpanded}
                      aria-pressed={isSelected}
                      title={isInvalid ? `路径不存在：${project.description}` : project.name}
                      style={{
                        flex: 1,
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        minWidth: 0,
                        padding: "8px 10px",
                        border: "none",
                        background: "transparent",
                        color: isInvalid ? "var(--text-muted)" : (isSelected ? "var(--accent)" : "var(--text-secondary)"),
                        fontSize: 13,
                        fontWeight: isSelected && !isInvalid ? 600 : 400,
                        cursor: isInvalid ? "not-allowed" : "pointer",
                        textAlign: "left" as const,
                        transition: "color 0.15s",
                      }}
                    >
                      {isInvalid ? (
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.6 }}>
                          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
                        </svg>
                      ) : project.canCreateSession === false ? (
                        <History size={13} aria-hidden="true" style={{ flexShrink: 0, opacity: isSelected ? 1 : 0.5 }} />
                      ) : (
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: isSelected ? 1 : 0.5 }}>
                          {isExpanded
                            ? <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6A2 2 0 0 1 18.46 20H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
                            : <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />}
                        </svg>
                      )}
                      <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {project.name}
                      </span>
                    </button>
                    {activeAgent === "customer-agent" && !webShell && !isInvalid && project.canCreateSession !== false ? (
                      <button
                        onClick={(e) => { e.stopPropagation(); void handleDeleteProject(project.id); }}
                        title="删除目录"
                        aria-label={`删除目录：${project.name}`}
                        className="sidebar-project-delete sidebar-row-action ui-icon-button ui-icon-button--small ui-icon-button--danger"
                        style={{
                          flexShrink: 0,
                        }}
                      >
                        <SidebarDeleteIcon />
                      </button>
                    ) : isInvalid ? (
                      <button
                        onClick={(e) => { e.stopPropagation(); requestInvalidWorkspaceDelete(project, e.currentTarget); }}
                        title="删除失效目录"
                        aria-label={`删除失效目录：${project.name}`}
                        className="sidebar-project-delete sidebar-row-action ui-icon-button ui-icon-button--small ui-icon-button--danger"
                        style={{
                          flexShrink: 0,
                        }}
                      >
                        <SidebarDeleteIcon />
                      </button>
                    ) : null}
                    {!isInvalid && project.canCreateSession !== false && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleNewRuntimeSession(project.id, activeAgent);
                        }}
                        title={`在 ${project.name} 中新建会话`}
                        aria-label={`在 ${project.name} 中新建会话`}
                        disabled={isInvalid || runtimeHealth.find(runtime => runtime.agentType === activeAgent)?.available === false}
                        className="sidebar-runtime-create sidebar-project-add-action ui-icon-button ui-icon-button--small"
                      >
                        <Plus size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>

                  {/* Sessions under this project — collapsible, scrollable when > 10 */}
                  <div style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(0, 1fr)",
                    gridTemplateRows: isExpanded ? "minmax(0, 1fr)" : "minmax(0, 0fr)",
                    overflow: "clip",
                    opacity: isExpanded ? 1 : 0,
                    transition: "grid-template-rows 0.45s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s ease",
                  }}>
                    <div
                      className="sidebar-project-sessions"
                      onScroll={(event) => {
                        const element = event.currentTarget;
                        const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
                        const nextCursor = sessionNextCursors[project.id];
                        if (nearBottom && nextCursor && !isProjectLoading) {
                          void loadSessions(project.id, { cursor: nextCursor });
                        }
                      }}
                      style={{ display: "flex", flexDirection: "column", minHeight: 0, gap: 1, marginTop: 2, paddingLeft: 10, paddingBottom: 4, ...(manySession && !mobileDrawer ? { maxHeight: 280, overflowY: "auto" as const } : {}) }}
                    >
                      {projSessions.map((session) => renderProjectSession(session, project.id))}
                      {isProjectLoading && !hasLoadedProject && (
                        <div style={{ color: "var(--text-muted)", fontSize: 11, padding: "4px 10px", opacity: 0.7 }}>
                          正在加载会话...
                        </div>
                      )}
                      {projectSessionError && !sessionNextCursors[project.id] && (
                        <div
                          title={projectSessionError}
                          style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--danger)", fontSize: 11, padding: "4px 10px" }}
                        >
                          <span style={{ flex: 1 }}>会话加载失败</span>
                          <button
                            type="button"
                            onClick={() => void loadSessions(project.id, { refresh: hasLoadedProject, background: hasLoadedProject })}
                            style={{ border: 0, background: "transparent", color: "inherit", fontSize: 11, cursor: "pointer", padding: 0 }}
                          >
                            重试
                          </button>
                        </div>
                      )}
                      {staleProjectIds.has(project.id) && !projectSessionError && (
                        <div className="sidebar-cache-state">显示缓存，会话将在下次刷新时更新</div>
                      )}
                      {projectSessions.length === 0 && hasLoadedProject && !isProjectLoading && !projectSessionError && (
                        <div style={{ color: "var(--text-muted)", fontSize: 11, padding: "4px 10px", opacity: 0.7 }}>
                          暂无会话
                        </div>
                      )}
                      <SidebarSessionPagination
                        cursor={sessionNextCursors[project.id] ?? null}
                        expanded={isExpanded && hasLoadedProject && !isInvalid}
                        loading={isProjectLoading}
                        error={projectSessionError}
                        nestedScroll={manySession && !mobileDrawer}
                        projectName={project.name}
                        onLoadMore={() => {
                          const cursor = sessionNextCursors[project.id];
                          if (cursor) void loadSessions(project.id, { cursor });
                        }}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
            {sidebarProjects.length === 0 && workspaceLoading && (
              <div className="sidebar-directory-skeleton" aria-hidden="true">
                {[0, 1, 2].map(row => <div key={row}><span /><span /></div>)}
              </div>
            )}
            {sidebarProjects.length === 0 && !workspaceLoading && !workspaceError && (
              <div style={{
                color: "var(--text-muted)", fontSize: 12,
                padding: "24px 10px", textAlign: "center", opacity: 0.7,
              }}>
                暂无目录
              </div>
            )}
            {workspaceError && sidebarProjects.length > 0 && (
              <div className="sidebar-cache-state sidebar-cache-state--action" role="status" title={workspaceError}>
                <span>当前显示缓存目录</span>
                {!workspaceLoading && (
                  <button type="button" onClick={() => void loadProjects(activeAgent, { refresh: true })}>重试</button>
                )}
              </div>
            )}
            {workspaceStale && !workspaceError && (
              <div className="sidebar-cache-state">当前显示缓存目录</div>
            )}
            {workspaceError && sidebarProjects.length === 0 && (
              <div className="sidebar-load-error" title={workspaceError}>
                <span>目录加载失败</span>
                <button type="button" onClick={() => void loadProjects(activeAgent, { refresh: false })}>重试</button>
              </div>
            )}
          </div>
        </div>

        </>}
        <div className="sidebar-bottom-action">
          {!allSessionsLayout && <CollaborationLauncher refreshKey={collaborationGroupsRevision} onOpen={openCollaboration}/>}
          <button
            type="button"
            className="sidebar-new-session-primary"
            title="新建会话"
            onClick={handleBottomNewSession}
          >
            <Plus size={16} aria-hidden="true" />
            <span>新建会话</span>
          </button>
        </div>

      </aside>

      {sessionDeleteRequest && (
        <SidebarDeleteConfirmation
          message={sessionDeletionConfirmation(sessionDeleteRequest.session)}
          anchor={sessionDeleteRequest.anchor}
          mobile={mobileDrawer}
          pending={sessionDeletePending}
          onCancel={() => setSessionDeleteRequest(null)}
          onConfirm={() => void confirmDeleteSession()}
        />
      )}

      {invalidWorkspaceDeleteRequest && (
        <SidebarDeleteConfirmation
          title="删除失效目录"
          message={`目录「${invalidWorkspaceDeleteRequest.project.name}」的路径（${invalidWorkspaceDeleteRequest.project.description || "未知"}）已不存在。确定从目录列表移除？历史会话记录会保留。`}
          anchor={invalidWorkspaceDeleteRequest.anchor}
          mobile={mobileDrawer}
          pending={invalidWorkspaceDeletePending}
          onCancel={() => setInvalidWorkspaceDeleteRequest(null)}
          onConfirm={() => void confirmInvalidWorkspaceDelete()}
        />
      )}

      {!mobileDrawer && (
      <div
        className={`app-sidebar-resizer${sidebarDragging ? " is-dragging" : ""}`}
        {...sidebarResizeProps}
        role="separator"
        aria-label="调整目录与会话列表宽度"
        aria-controls="workspace-sidebar"
        aria-orientation="vertical"
        aria-valuemin={220}
        aria-valuemax={480}
        aria-valuenow={sidebarWidth}
        tabIndex={sidebarCollapsed ? -1 : 0}
        hidden={sidebarCollapsed && !sidebarDragging}
        style={{
          left: sidebarCollapsed ? 0 : sidebarWidth,
        }}
      />
      )}

      {searchOpen && (
        <div
          onClick={() => setSearchOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1300,
            background: "rgba(17,24,39,0.34)",
            backdropFilter: "blur(2px)",
            WebkitBackdropFilter: "blur(2px)",
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "center",
            padding: "12vh 16px 16px",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "min(560px, 100%)",
              maxHeight: "64vh",
              display: "flex",
              flexDirection: "column",
              borderRadius: 12,
              border: "1px solid var(--border-default)",
              background: "var(--bg-surface)",
              boxShadow: "0 18px 48px rgba(17,24,39,0.28)",
              overflow: "hidden",
            }}
          >
            <div style={{ padding: 10, borderBottom: "1px solid var(--border-subtle)" }}>
              <input
                autoFocus
                value={sessionQuery}
                onChange={(e) => setSessionQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setSearchOpen(false); }}
                placeholder="搜索所有会话（标题或目录）…"
                aria-label="搜索所有会话"
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--border-default)",
                  background: "var(--bg-glass)",
                  color: "var(--text-primary)",
                  fontSize: 14,
                  outline: "none",
                  fontFamily: "var(--font-body)",
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div style={{ overflowY: "auto", padding: 8 }}>
              {searchLoading && <div role="status">正在加载所有会话</div>}
              {searchError && <div role="alert">{searchError}</div>}
              {sessionQueryTrim && searchResults && searchResults.length > 0 && (
                <div style={{
                  padding: "4px 10px 3px",
                  fontSize: 9,
                  fontWeight: 700,
                  letterSpacing: "0.08em",
                  textTransform: "uppercase",
                  color: "var(--text-muted)",
                }}>{searchResults.length} 个结果</div>
              )}
              {bodySearchIndexing && <div role="status">正在索引历史正文</div>}
              {bodySearchLoading && !searchLoading && searchTree.length === 0 && <div role="status">正在搜索正文</div>}
              {!bodySearchLoading && !searchLoading && !searchError && sessionQueryTrim && searchTree.length === 0 && (
                <div style={{ color: "var(--text-muted)", fontSize: 12, padding: "16px 10px", textAlign: "center", opacity: 0.7 }}>
                  无匹配会话
                </div>
              )}
              {!searchLoading && !searchError && !sessionQueryTrim && searchTree.length === 0 && (
                <div style={{ color: "var(--text-muted)", fontSize: 12, padding: "16px 10px", textAlign: "center", opacity: 0.7 }}>
                  暂无会话
                </div>
              )}
              {(sessionQueryTrim ? searchTree : searchTree.slice(0, searchListLimit)).map(renderSearchSession)}
              {!sessionQueryTrim && searchTree.length > searchListLimit && (
                <button
                  type="button"
                  onClick={() => setSearchListLimit((limit) => limit + 10)}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    border: 0,
                    borderTop: "1px solid var(--border-subtle)",
                    background: "transparent",
                    color: "var(--text-muted)",
                    fontSize: 12,
                    cursor: "pointer",
                    textAlign: "center",
                  }}
                >更多…</button>
              )}
            </div>
          </div>
        </div>
      )}
      <AppActionNotice notice={notice} onDismiss={setNotice} />
      <SessionCompletionTracker viewedSessionId={
        assistantHidden || calendarOpen || hubOpen || inlineBotTarget || inlineGroupTarget || sessionDashboardOpen || collaborationDashboardOpen || activeCollaboration
          || pendingSessionNavigation ? null : selectedSessionId
      } />

      <main aria-hidden={assistantHidden || undefined} ref={element => { if (element) element.inert = assistantHidden; }}
        className={`app-main${workspaceFileClasses}`} style={{
        visibility: assistantHidden ? "hidden" : undefined,
        flex: 1,
        minWidth: 0,
        marginLeft: sidebarHidden ? 56 : 0,
        overflow: "hidden",
        background: "var(--bg-workspace)",
        position: "relative",
        zIndex: 5,
      }}>
        <div className="app-chat-surface"
          aria-hidden={pendingSessionNavigation ? true : undefined}
          ref={element => { if (element) element.inert = Boolean(pendingSessionNavigation); }}
          style={{
          height: "100%",
          paddingTop: 0,
          display: hubOpen || calendarOpen || inlineBotTarget || inlineGroupTarget ? "none" : undefined,
          background: "var(--chat-history-bg)",
        }}>
          <DesktopTaskWorkspace
            onSplitChange={setTaskSplitOpen}
            enabled={webTaskSplitEnabled || (!webShell && !isBrowserRuntime())}
            onOpenCalendar={openCalendar}
            onFocusSession={session => {
              selectedSessionIdRef.current = session.id;
              selectedProjectIdRef.current = session.projectId ?? null;
              setCreatedSessionReceipt(session);
              setSelectedSessionId(session.id);
              setSelectedProjectId(session.projectId ?? null);
            }}
            onNavigateSession={session => dashboardNavigation.current({ kind: "session", session })}
            onSessionCreated={session => {
              if (session.projectId && session.agentType === activeAgentRef.current) {
                const projectId = session.projectId;
                setSessionsByProject(previous => ({ ...previous, [projectId]: [
                  session, ...(previous[projectId] ?? []).filter(item => item.id !== session.id),
                ] }));
              }
              setAllSessionsRevision(revision => revision + 1);
            }}
          ><ChatView
            {...chatHeaderProps}
            desktopHeaderTarget={browserWorkspace?.fullscreen ? null : hasDesktopWorkspaceTabs ? (botsTabActive || modelQuotasTabActive ? null : workspaceActionsTarget) : undefined}
            desktopWorkspaceActive={assistantActive}
            workspaceHeaderActions={browserWorkspace ? { ...chatHeaderProps, filesOpen: workspaceTreeOpen,
              browserActions: browserWorkspace.headerActions,
              headerAccessory: browserWorkspace.headerAccessory,
            } : undefined}
            onOpenTaskSplit={hasDesktopWorkspaceTabs ? () => selectWorkspaceTab(assistantTabId) : undefined}
            sidebarCollapsed={sidebarHidden}
            onToggleSidebar={!mobileDrawer ? toggleSidebar : undefined}
            activeAgentType={activeAgent}
            selectedProjectId={selectedProjectId}
            selectedSessionId={selectedSessionId}
            sessionTitle={selectedSessionTitle}
            sessionDesktopEnabled={!botsTabActive}
            sessionSummary={selectedSession}
            initialSessionHistory={initialSessionHistory}
            sessionNavigationPending={Boolean(pendingSessionNavigation)}
            onSessionHistorySettled={handleSessionHistorySettled}
            onSessionNotFound={handleSessionNotFound}
            workspacePath={selectedWorkspacePath}
            workspaceSource={projects.find(project => project.id === selectedProjectId)?.source}
            runtimeHealth={runtimeHealth}
            onSelectAgent={enterNewSessionComposer}
            workspaces={sidebarProjects.map(project => ({
              id: project.id,
              name: project.name,
              path: project.description,
              canCreateSession: project.canCreateSession,
            }))}
            onSelectWorkspace={projectId => {
              // 用户手动选目录即视为最终选择，不再等「同一文件夹」自动回填。
              newSessionEntryRef.current = null;
              applySidebarSelection(selectProject(projectId));
              setExpandedProjects(prev => new Set(prev).add(projectId));
            }}
            onPickWorkspaceFolder={() => void handleImportProject()}
            focusComposerNonce={newSessionFocusNonce}
            voiceCommand={voiceCommand}
            fileDrawerOpen={workspaceTreeOpen}
            onOpenArtifact={openArtifact}
            onSessionCreated={(sessionId, pendingSession) => {
              setCreatedSessionReceipt(pendingSession ?? null);
              const projectId = selectedProjectIdRef.current;
              if (projectId && pendingSession) {
                const key = `${pendingSession.agentType}:${projectId}`;
                projectSessionRequestIds.current.set(key, (projectSessionRequestIds.current.get(key) ?? 0) + 1);
                loadingProjectIdsRef.current.delete(projectId);
                setLoadingProjectIds(new Set(loadingProjectIdsRef.current));
                const next = { ...sessionsByProjectRef.current, [projectId]: [
                  { ...pendingSession, projectId },
                  ...(sessionsByProjectRef.current[projectId] ?? []).filter(session => session.id !== sessionId),
                ] };
                sessionsByProjectRef.current = next;
                setSessionsByProject(next);
              }
              applySidebarSelection({ projectId, sessionId });
              setAllSessionsRevision(revision => revision + 1);
              // Arm two-way voice conversation for voice-originated sessions
              if (pendingVoiceConvo.current) {
                pendingVoiceConvo.current = false;
                convoRef.current = { sessionId, until: Date.now() + 90000 };
                void window.agentApi?.wakeConversation(true);
              }
              // Native discovery can omit a newly created empty thread. Sending
              // must proceed with the create receipt, without waiting for history.
              if (projectId && activeAgentRef.current === "customer-agent") {
                void loadSessions(projectId, { pendingSession, background: true });
              }
            }}
            onSubSessionCreated={async (parentSessionId) => {
              await loadChildSessions(parentSessionId);
            }}
            onSelectSession={(sessionId, summary, engineSwitch) => {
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
            }}
            onParallelSessionSelected={session => {
              navigationRequest.current?.abort();
              navigationRequest.current = null;
              navigationHistory.current = null;
              setPendingSessionNavigation(null);
              setInitialSessionHistory(undefined);
              if (activeAgentRef.current !== session.agentType) handleAgentChange(session.agentType);
              setCreatedSessionReceipt(session);
              const projectId = session.projectId && projectsRef.current.some(project => project.id === session.projectId)
                ? session.projectId : null;
              applySidebarSelection({ projectId, sessionId: session.id });
              useAgentStore.getState().setSessionId(session.id);
              setAllSessionsRevision(revision => revision + 1);
            }}
            onSubAgentEvent={(ev) => {
              if (ev.type === 'started') {
                addToast({ type: 'info', title: `子会话已启动`, body: `${ev.agentName}：${ev.task.slice(0, 60)}`, sessionId: ev.subSessionId });
              } else if (ev.type === 'completed') {
                addToast({ type: 'success', title: `子会话已完成`, body: `${ev.agentName}：${ev.task.slice(0, 60)}`, sessionId: ev.subSessionId });
              } else {
                addToast({ type: 'error', title: `子会话出错`, body: `${ev.agentName}：${ev.task.slice(0, 60)}`, sessionId: ev.subSessionId });
              }
            }}
            onMessageSent={(sessionId, latestMessage, messageId) => {
              if (isPersonalAgentSessionId(sessionId)) return;
              showSentPreview(sessionId, latestMessage, messageId);
              // Optimistically update title immediately — no DB sync here
              setSessionsByProject((prev) => {
                const updated: Record<string, Session[]> = {};
                for (const [pid, sessions] of Object.entries(prev)) {
                  updated[pid] = sessions.map((s) =>
                    s.id === sessionId
                      ? { ...s, title: latestMessage.slice(0, 60) || s.title }
                      : s
                  );
                }
                return updated;
              });
            }}
            onRunComplete={async (projId, completedSessionId) => {
              const currentConversation = convoRef.current;
              const renewedConversation = renewVoiceConversation(currentConversation, completedSessionId);
              convoRef.current = renewedConversation;
              if (renewedConversation !== currentConversation) {
                void window.agentApi?.wakeConversation(true);
              }
              const projectId = projId || selectedProjectId;
              if (projectId) {
                await loadSessions(projectId, { refresh: true, background: true });
              }
            }}
          /></DesktopTaskWorkspace>
        </div>

        {calendarOpen && (
          <Suspense fallback={<WorkspaceTabLoading tab="calendar" />}><CalendarView loadOverview={loadCalendarOverview} onClose={() => setCalendarOpen(false)} initialTaskId={notificationTaskId} focusKey={calendarFocusKey} spreadUndated={!webShell} /></Suspense>
        )}

        {!browserWorkspace && (inlineBotTarget || inlineGroupTarget) && <div className="session-inline-surface">
          {inlineBotTarget && <Suspense fallback={<WorkspaceTabLoading tab="bots" />}>
            <PersonalAgentWorkspace
              inline={Boolean(inlineBotTarget.botId || inlineBotTarget.sessionId)}
              botTarget={inlineBotTarget}
              visible
              sessionRequest={botSessionRequest}
              onOpenExecution={session => dashboardNavigation.current({ kind: "session", session })}
              workspaceHeaderActions={hasDesktopWorkspaceTabs ? {
                ...chatHeaderProps, filesOpen: workspaceTreeOpen, desktopTarget: workspaceActionsTarget,
              } : undefined}
              onOpenArtifact={openArtifact}
              fileWorkspace={fileWorkspaceContent}
            />
          </Suspense>}
          {inlineGroupTarget && <Suspense fallback={<WorkspaceTabLoading tab="collaboration" />}>
            <CollaborationPage
              key={`${inlineGroupTarget.groupId}:${inlineGroupTarget.discussionId ?? ""}`}
              groupId={inlineGroupTarget.groupId}
              initialDiscussionId={inlineGroupTarget.discussionId ?? initialDiscussions[inlineGroupTarget.groupId]}
            />
          </Suspense>}
        </div>}

        {pendingSessionNavigation && <SessionLoading className="session-navigation-loading" />}

        {/* AI Hub（多 AI 网页聚合）：与 ChatView 互斥显示 */}
        {hubOpen && (
          <Suspense fallback={<WorkspaceTabLoading tab="aihub" />}><AIHubView conversationId={selectedSessionId} onExit={() => setHubOpen(false)} /></Suspense>
        )}

        {(browserWorkspace ? assistantActive : !assistantHidden) && !inlineBotTarget && !inlineGroupTarget && fileWorkspaceContent}

        {/* modal moved to portal below */}
      </main>

      {showSettings && <SettingsDialog tab={settingsTab} onSelect={setSettingsTab} onClose={() => setShowSettings(false)} />}
      {botPanelView && <Suspense fallback={null}><PersonalAgentPanel view={botPanelView}
        onClose={() => setBotPanelView(undefined)}
        onOpenSession={(session, botId) => {
          setBotPanelView(undefined);
          setInlineGroupTarget(null);
          setInlineBotTarget({ botId, sessionId: session.id });
          selectedSessionIdRef.current = null;
          setSelectedSessionId(null);
          setAllSessionsRevision(revision => revision + 1);
        }}
        onSaveBot={(bot, created) => {
          setAllSessionsRevision(revision => revision + 1);
          if (created) {
            setBotPanelView(undefined);
            openInlineBot(bot);
          }
        }}
      /></Suspense>}

      <div className="noise-overlay" />

      {/* ── Appearance panel ── */}
      {appearancePopup.mounted && appearanceAnchor && createPortal(
        <div
          {...appearancePopup.layerProps}
          data-task-page-overlay=""
          onClick={() => setShowAppearance(false)}
          style={{ position: "fixed", inset: 0, zIndex: 10000, WebkitAppRegion: "no-drag" } as React.CSSProperties}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="appearance-panel"
            style={{
              position: "absolute",
              right: Math.max(12, window.innerWidth - appearanceAnchor.right),
              top: appearanceAnchor.bottom + 8,
              width: "min(320px, calc(100vw - 24px))",
              maxHeight: `calc(100dvh - ${appearanceAnchor.bottom + 20}px)`,
              overflowY: "auto",
              background: "var(--bg-surface)",
              border: "1px solid var(--border-default)",
              borderRadius: "var(--radius-md)",
              boxShadow: "var(--shadow-md)",
              padding: "16px",
              display: "flex",
              flexDirection: "column",
              gap: 16,
              backdropFilter: "blur(14px)",
              WebkitBackdropFilter: "blur(14px)",
            }}
          >
            {/* Skins */}
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", textTransform: "uppercase" as const, letterSpacing: "0.08em", marginBottom: 8 }}>皮肤</div>
              <div className="appearance-choices">
                {SKINS.map((s) => (
                  <button
                    key={s.id}
                    aria-pressed={skin === s.id}
                    onClick={() => setSkin(s.id)}
                    className={`appearance-choice ${skin === s.id ? "appearance-choice-active" : ""}`}
                  >
                    <span className="appearance-swatch" style={{
                      background: `linear-gradient(135deg, ${s.preview[0]} 55%, ${s.preview[1]} 55%)`,
                    }} />
                    <span className="appearance-choice-label" style={{ fontWeight: skin === s.id ? 600 : 400 }}>{s.label}</span>
                    {skin === s.id && (
                      <svg className="appearance-choice-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m5 12 4 4L19 6" />
                      </svg>
                    )}
                  </button>
                ))}
              </div>
            </div>

          </div>
        </div>,
        document.body,
      )}

      {/* ── Wake-up animation overlay ── */}
      <HostProjectPicker
        open={hostProjectPickerOpen}
        onCancel={() => setHostProjectPickerOpen(false)}
        onConfirm={async (path) => {
          await importProjectPath(path);
          setHostProjectPickerOpen(false);
        }}
      />

      <WakeOverlay trigger={wakeTrigger} heardText={wakeHeard} />

      {notifications.items.length > 0 && createPortal(
        <ToastNotifications
          items={notifications.items}
          onDismiss={notifications.consume}
          onClearAll={notifications.clearAll}
          onOpen={notification => {
            notifications.consume(notification);
            window.dispatchEvent(new CustomEvent("agentroam:notification-open", { detail: notification }));
          }}
        />,
        document.body,
      )}

      {/* ── Toast notifications (bottom-right) ── */}
      {toasts.length > 0 && notifications.items.length === 0 && createPortal(
        <div style={{
          position: "fixed",
          bottom: 24,
          right: 24,
          zIndex: 20000,
          display: "flex",
          flexDirection: "column",
          gap: 10,
          alignItems: "flex-end",
          pointerEvents: "none",
        }}>
          {toasts.map((toast) => (
            <div
              key={toast.id}
              style={{
                pointerEvents: "auto",
                width: 320,
                background: "var(--bg-surface)",
                border: `1px solid ${toast.type === 'error' ? 'rgba(220,38,38,0.25)' : toast.type === 'success' ? 'rgba(5,150,105,0.25)' : 'var(--border-default)'}`,
                borderLeft: `3px solid ${toast.type === 'error' ? 'var(--danger)' : toast.type === 'success' ? 'var(--success)' : 'var(--accent)'}`,
                borderRadius: "var(--radius-md)",
                boxShadow: "var(--shadow-md)",
                padding: "12px 14px",
                animation: "fadeInUp 0.22s var(--ease-out)",
                backdropFilter: "blur(12px)",
                WebkitBackdropFilter: "blur(12px)",
              }}
            >
              {/* Header row */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                <span style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: toast.type === 'error' ? 'var(--danger)' : toast.type === 'success' ? 'var(--success)' : 'var(--accent)',
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                }}>
                  {toast.type === 'error' ? '✕' : toast.type === 'success' ? '✓' : '◎'} {toast.title}
                </span>
                <button
                  onClick={() => dismissToast(toast.id)}
                  title="关闭"
                  style={{
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    color: "var(--text-muted)",
                    fontSize: 14,
                    lineHeight: 1,
                    padding: "2px 4px",
                    borderRadius: 4,
                    transition: "color 0.15s",
                  }}
                  onMouseEnter={e => (e.currentTarget.style.color = "var(--text-primary)")}
                  onMouseLeave={e => (e.currentTarget.style.color = "var(--text-muted)")}
                >×</button>
              </div>
              {/* Body */}
              <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5, wordBreak: "break-all" }}>
                {toast.body}
              </p>
              {/* Jump-to-session button */}
              {toast.sessionId && (
                <button
                  onClick={() => { setSelectedSessionId(toast.sessionId!); dismissToast(toast.id); }}
                  style={{
                    marginTop: 8,
                    padding: "4px 10px",
                    fontSize: 11,
                    fontWeight: 500,
                    background: "var(--accent-dim)",
                    color: "var(--accent)",
                    border: "1px solid var(--border-glow)",
                    borderRadius: 6,
                    cursor: "pointer",
                    transition: "background 0.15s",
                    WebkitAppRegion: "no-drag",
                  } as React.CSSProperties}
                  onMouseEnter={e => (e.currentTarget.style.background = "var(--accent-glow)")}
                  onMouseLeave={e => (e.currentTarget.style.background = "var(--accent-dim)")}
                >
                  进入会话 →
                </button>
              )}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </WorkspaceShell>
    </UpdateNotice>
  );
}
