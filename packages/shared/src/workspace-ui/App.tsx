import { useWorkspaceCatalog } from "./lib/workspaces/use-workspace-catalog";
import { useWorkspaceRefresh } from "./lib/workspaces/use-workspace-refresh";
import { useSearchShortcuts } from "./lib/workspaces/use-search-shortcuts";
import { useWorkspaceSearch } from "./lib/workspaces/use-workspace-search";
import { useSessionRemoval } from "./lib/workspaces/use-session-removal";
import WorkspaceDirectoryList from "./components/workspaces/WorkspaceDirectoryList";
import WorkspaceSearchDialog from "./components/workspaces/WorkspaceSearchDialog";
import { SessionToasts, useSessionToasts } from "./components/notifications/SessionToasts";
import { useMotionPresence } from "../motion/presence";
import WorkspaceTabLoading from "../console/WorkspaceTabLoading";
import { toolbarAnchor } from "../console/toolbar-anchor";
import { usePageActive } from "./lib/connection/page-activity";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  CalendarDays,
  ChevronDown,
  History,
  MessageSquarePlus,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  Plus,
  Search,
  Settings,
  SquareTerminal,
  X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import ChatView from "./components/chat/ChatView";
import HeaderActionMenu from "./components/workspaces/HeaderActionMenu";
import WorkspaceTabContent, { workspaceTabTitle, type LocalWorkspaceTab } from "./components/workspaces/WorkspaceTabContent";
import type { DesktopLiveConnection } from "./components/workspaces/DesktopRemoteDesktopTab";
import TaskSessionPicker from "./components/workspaces/TaskSessionPicker";
import {
  closeConversationTab,
  selectConversationTab,
  splitConversationTabs,
  type ConversationSide,
  type ConversationTabId,
  type ConversationTabLayout,
} from "./components/workspaces/conversation-tab-layout";
import WorkspaceTabs from "../workspace/WorkspaceTabs";
import AllSessionsSidebar from "./components/sessions/AllSessionsSidebar";
import CloudWorkspaceSessions, { type CloudSessionRow } from "./components/sessions/CloudWorkspaceSessions";
import { readDesktopWorkspaceScope } from "./lib/connection/desktop-workspace";
import { createCloudWorkspaceApi } from "./lib/connection/cloud-workspace";
import { createSharedAgentApi } from "./lib/connection/shared-service";
import { useWebAuth } from "../web-console/computers/useWebAuth";
import { openWebWorkspaceDevices } from "../browser/workspace-window";
import type { DesktopWorkspaceAccount } from "./SharedServiceRoot";
import { showSentPreview } from "./stores/sessionPreviewStore";
import SidebarRefreshButton from "./components/sessions/SidebarRefreshButton";
import CollaborationCreateDialog from "./components/collaboration/CollaborationCreateDialog";
import SupervisionNotifier from "./components/collaboration/supervision/SupervisionNotifier";
import { SessionNotFoundError } from "./lib/session-history/session-load-recovery";
import { getCachedDashboardSession, resolveDashboardSession } from "./lib/workspaces/dashboard-session-navigation";
import { postDashboardIntent } from "./lib/workspaces/dashboard-navigation-delivery";
import { LATEST_SESSION_HISTORY_PAGE_SIZE, type SessionHistorySeed } from "./lib/session-history/session-history";
import type { AgentRailSessions } from "./lib/workspaces/agent-rail-sessions";
import {
  isAgentType, type CollaborationGroup, readCollaborationCreate, supportsArtifactDefaultAppOpen,
  isWebMediaUrl, projectSessionActivity, type SessionActivity,
} from "@agent/core/browser";
import { readSessionDashboardIntent } from "../browser/session-dashboard-bridge";
import type { SidebarContentFilter } from "./lib/sessions/unified-sidebar-groups";
import {
  SESSION_DASHBOARD_NAVIGATE,
  SESSION_DASHBOARD_CHAT_READY,
  SESSION_DASHBOARD_APPLIED,
  type SessionDashboardIntent,
} from "../contracts/session-dashboard-navigation";
import { activeThreadSession } from "./lib/sessions/engine-thread-index";
import WorkspaceShell from "../workspace/WorkspaceShell";
import type { BrowserWorkspace } from "../workspace/BrowserWorkspace";
import {
  CLOSE_SETTINGS_EVENT,
  OPEN_FILE_MANAGER_EVENT,
  OPEN_REMOTE_DESKTOP_TAB_EVENT,
  OPEN_SETTINGS_EVENT,
  WEB_SETTINGS_ACTION_EVENT,
} from "./web/shellEvents";
import UpdateNotice from "./components/updates/UpdateNotice";
import SettingsDialog, { type SettingsTab } from "./components/settings/SettingsDialog";
import DesktopLiveControlBanner from "@agent/remote-desktop/ui/desktop/DesktopLiveControlBanner";
import { renewVoiceConversation } from "./lib/voice/voice-command";
import {
  getSidebarSessionVisualState,
  sessionCompletedAt,
  hasPendingSessionQuestion,
  SIDEBAR_SESSION_STATUS_LABELS,
} from "./lib/workspaces/sidebar-session-status";
import { selectProject, selectSession } from "./lib/workspaces/sidebar-selection";
import { sessionDeletionConfirmation } from "./lib/sessions/session-deletion";
import WakeOverlay from "./components/WakeOverlay";
import ToastNotifications from "./components/notifications/ToastNotifications";
import { useNotificationToasts } from "./lib/notifications/use-notification-toasts";
import AgentWorkspaceSwitcher from "./components/workspaces/AgentWorkspaceSwitcher";
import { agentUnavailableMessage, availableAgentTypes } from "./lib/agents/agent-availability";
import AgentWorkspaceHeader from "./components/workspaces/AgentWorkspaceHeader";
import SidebarLayoutSwitcher from "./components/sessions/SidebarLayoutSwitcher";
import SessionLoading from "./components/sessions/SessionLoading";
import CloudAccountButton from "./components/settings/account/CloudAccountButton";
import MobilePairingButton from "./components/connection/MobilePairingButton";
import { accountWorkspaceDeviceUrl } from "../web-console/computers/workspace-device-route";
import "./styles/sidebar-navigation.css";
import "./styles/personal-agent.css";
import { PERSONAL_AGENT_SESSION_ID, isPersonalAgentSessionId } from "../contracts/personal-agent";
import type { PersonalAgentPanelView } from "./components/agents/PersonalAgentPanel";
import AgentSessionRail from "./components/sessions/AgentSessionRail";
import AgentBrandIcon from "./components/agents/AgentBrandIcon";
import SidebarDeleteConfirmation from "./components/sessions/SidebarDeleteConfirmation";
import SidebarSessionRow from "./components/sessions/SidebarSessionRow";
import SessionCompletionTracker from "./components/session-execution/SessionCompletionTracker";
import HostProjectPicker from "./components/workspaces/HostProjectPicker";
import AppActionNotice, { type AppActionNoticeValue } from "./components/notifications/AppActionNotice";
import type { FileTreeRevealRequest } from "../file-workspace/fileTreeReveal";
import type { FilePreviewSelection } from "../file-workspace/FilePreview";
import type { AgentApi, AgentType, ImportAgentWorkspaceResult, RuntimeHealth, UnifiedSessionSummary } from "../contracts/agent-api";
import { emptyAgentWorkspacePartition } from "./lib/workspaces/agent-workspace-cache";
import { useSettingsStore } from "./stores/settingsStore";
import { useAgentStore } from "./stores/agentStore";
import { useQuestionClosures } from "./lib/chat/question-closures";
import { useUIStore, SKINS } from "./stores/uiStore";
import { useWakeListener } from "./lib/voice/use-wake-listener";
import { getDesktopDirectoryContextMenuPath } from "./lib/workspaces/sidebar-directory-context-menu";
import { isWebShell, useNarrowViewport } from "./web/webLayout";
import { createElectronFileWorkspaceGateway } from "./lib/workspaces/electron-file-workspace-gateway";
import { postWebArtifactOpen, resolveWebArtifactPath } from "../browser/artifact-links";
import { SESSION_DIRECTORY_CHANGED, type SessionDirectory } from "../browser/session-directory-bridge";
import { useResizableSidebar } from "./lib/workspaces/use-resizable-sidebar";
import { type SessionTreeNode } from "./lib/sessions/session-tree";
import { useSessionDisclosure } from "./lib/sessions/use-session-disclosure";
import { type Project, type Session, shouldRefreshWorkspaceSessions } from "./lib/workspaces/workspace-session-state";

const CollaborationDashboard = lazy(() => import("./components/collaboration/CollaborationDashboard"));
const PersonalAgentWorkspace = lazy(() => import("./components/agents/PersonalAgentWorkspace"));
const PersonalAgentPanel = lazy(() => import("./components/agents/PersonalAgentPanel"));
const CollaborationPage = lazy(() => import("./components/collaboration/CollaborationPage"));
const AIHubView = lazy(() => import("./components/live-view/AIHubView"));
const CalendarView = lazy(() => import("./components/calendar/CalendarView"));

const loadCalendarOverview = async (from: string, to: string) => {
  const api = window.agentApi;
  if (!api?.calendarOverview) throw new Error("当前服务不支持日历，请更新共享服务。");
  return api.calendarOverview({ from, to });
};
const FileWorkspaceDrawer = lazy(() => import("./components/file-workspace/FileWorkspaceDrawer"));

function blurDeactivatedPointerToggle(
  event: React.MouseEvent<HTMLButtonElement>,
  wasActive: boolean,
): void {
  if (wasActive && event.detail > 0) event.currentTarget.blur();
}

export default function App({ browserWorkspace, desktopAccount }: { browserWorkspace?: BrowserWorkspace; desktopAccount?: DesktopWorkspaceAccount } = {}) {
  const browserAuth = useWebAuth(!desktopAccount && !browserWorkspace && isWebShell() && document.body.dataset.nativeApp !== "1");
  const accountOrigin = browserWorkspace?.accountOrigin || browserAuth.accountConsoleOrigin || undefined;
  const browserAccountId = browserWorkspace?.accountId || browserAuth.accountId;
  const browserAccountName = browserWorkspace?.accountName || browserAuth.accountName;
  const browserAccountAvatarUrl = browserWorkspace?.accountAvatarUrl || browserAuth.accountAvatarUrl;
  const browserLogout = browserWorkspace?.onLogout || (browserAccountName ? browserAuth.logout : undefined);
  const openBrowserDevices = browserWorkspace?.onOpenDevices ?? (accountOrigin || browserAuth.status === "authenticated" && browserAuth.authMode === "cloud"
    ? () => openWebWorkspaceDevices(accountOrigin) : undefined);
  const account = desktopAccount?.account;
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);
  const desktopScope = typeof window.sharedServiceApi?.cloudAccountStatus === "function"
    ? readDesktopWorkspaceScope(window.location.search) : undefined;
  const accountId = account?.loggedIn ? account.accountId : undefined;
  const localDesktop = !desktopScope || desktopScope.target === account?.deviceId;

  const preferredNavigationLayout = useUIStore((s) => s.navigationLayout);
  const [landingSessionList, setLandingSessionList] = useState(false);
  const [showFilteredCatalog, setShowFilteredCatalog] = useState(false);
  const navigationLayout = showFilteredCatalog || !localDesktop ? "all-sessions" : preferredNavigationLayout;
  const allSessionsLayout = navigationLayout === "all-sessions";

  const setTodos = useAgentStore((s) => s.setTodos);

  const [notice, setNotice] = useState<AppActionNoticeValue | null>(null);
  const catalog = useWorkspaceCatalog({
    allSessionsLayout,
    getApi: () => window.agentApi,
    activateConversation(activateMainConversation) {
      if (activateMainConversation) setActiveConversationTabId(null);
      setCalendarOpen(false);
      clearInlineTargets();
      setCollaborationDashboardOpen(false);
      setActiveCollaboration(null);
    },
    clearTodos: () => setTodos([]),
  });
  const {
    activeAgent, selectedSessionId, engineThreadIndex, setCreatedSessionReceipt,
    setSelectedSessionId, selectedProjectId, selectedSessionIdRef, staleProjectIds,
    projectSessionErrors, setExpandedProjects, projects, invalidProjectIds, loadingProjectIdsRef,
    loadedProjectIdsRef, activeAgentRef, loadSessions, projectsRef, invalidProjectsRef,
    setSelectedProjectId, childSessionsByParent, supersededSessionIds, createdSessionReceipt,
    expandedProjects, handleAgentChange, workspaceCacheRef, applySidebarSelection,
    engineThreadIndexRef, loadProjects, selectedProjectIdRef, invalidateProjectSessions,
    sessionsByProjectRef, setSessionsByProject, setAllSessionsRevision, allSessionsRevision,
    workspaceLoading, workspaceError, loadChildSessions,
    selectConversation,
  } = catalog;
  const {
    removeUnavailableSession, requestDeleteSession, deletedSessionIds,
    requestInvalidWorkspaceDelete, sessionDeleteRequest, sessionDeletePending,
    setSessionDeleteRequest, confirmDeleteSession, invalidWorkspaceDeleteRequest,
    invalidWorkspaceDeletePending, setInvalidWorkspaceDeleteRequest, confirmInvalidWorkspaceDelete,
    handleSessionNotFound,
  } = useSessionRemoval(catalog, setNotice);
  const [hostProjectPickerOpen, setHostProjectPickerOpen] = useState(false);
  const selectedDesktop = account?.directory?.devices.find(device => device.id === desktopScope?.target);
  const desktopLiveTransport = desktopAccount && desktopScope?.target !== "cloud" ? window.sharedServiceApi.terminalSocket : undefined;
  const desktopLiveConnection: DesktopLiveConnection | undefined = desktopLiveTransport && (localDesktop || accountId)
    ? { transport: desktopLiveTransport, mode: localDesktop ? "local-remote-desktop" : "remote-desktop" } : undefined;
  const desktopCloudAccount = desktopScope?.target === "cloud" ? undefined : accountId;
  const cloudAccount = desktopCloudAccount || (accountOrigin ? browserAccountId : undefined);
  const desktopScopeLabel = desktopScope?.target === "cloud" ? "服务器会话"
    : desktopAccount ? localDesktop ? `${account?.deviceName || "本机"}${desktopScope ? " · 公网连接" : " · 本地连接"}`
      : `${selectedDesktop?.name ?? "远程电脑"}${selectedDesktop?.online === false ? " · 离线" : ""}` : undefined;
  const workspaceScopeLabel = desktopScopeLabel ?? (openBrowserDevices
    ? accountOrigin ? browserWorkspace?.workspaceDeviceName || "当前电脑" : "服务器会话" : undefined);
  const openWorkspaceDevices = accountId ? () => setDevicePickerOpen(true) : openBrowserDevices;
  const desktopCloudSettings = desktopScope?.target === "cloud";
  const browserCloudSettings = browserWorkspace
    ? Boolean(browserWorkspace.accountName && !accountOrigin)
    : browserAuth.authMode === "cloud";
  const activeSettingsScope = desktopCloudSettings || browserCloudSettings ? "cloud" : "device";
  const settingsAccountId = accountId ?? (browserWorkspace && accountOrigin ? browserAccountId : undefined);
  const browserSettingsTransport = !accountId;
  const cloudSettingsApi = useMemo(() => settingsAccountId && activeSettingsScope !== "cloud"
    ? createCloudWorkspaceApi(settingsAccountId, browserSettingsTransport) : undefined,
  [settingsAccountId, activeSettingsScope, browserSettingsTransport]);
  const localSettingsApi = useMemo(() => desktopCloudSettings
    ? createSharedAgentApi(window.sharedServiceApi, window.desktopDeviceApi) : undefined, [desktopCloudSettings]);
  const localSettingsDevice = desktopAccount
    ? desktopCloudSettings || localDesktop
    : !accountOrigin && !browserWorkspace?.workspaceDeviceName && ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const settingsDeviceName = desktopAccount
    ? localSettingsDevice ? account?.deviceName : selectedDesktop?.name
    : browserWorkspace?.workspaceDeviceName;
  const settingsTargets = desktopAccount || browserWorkspace ? {
    device: desktopAccount || !browserCloudSettings ? {
      label: settingsDeviceName || "当前设备",
      shortLabel: localSettingsDevice ? "本机" : undefined,
      api: localSettingsApi,
      remoteDevice: !desktopCloudSettings && !localDesktop,
    } : undefined,
    cloud: activeSettingsScope === "cloud" || cloudSettingsApi ? { label: "云端工作区", api: cloudSettingsApi } : undefined,
  } : undefined;
  const [runtimeHealth, setRuntimeHealth] = useState<RuntimeHealth[]>([]);
  const pageActive = usePageActive();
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
  const projectSessionDisclosure = useSessionDisclosure();
  const searchSessionDisclosure = useSessionDisclosure();

  const [showSettings, setShowSettings] = useState(false);
  // AI Hub（多 AI 网页聚合）：打开时内容区切换为 AIHubView，ChatView 保持挂载仅隐藏
  const [hubOpen, setHubOpen] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [storedConversationTabs, setConversationTabs] = useState<LocalWorkspaceTab[]>([]);
  const conversationTabs = storedConversationTabs.filter(tab => !tab.server || tab.server.accountId === cloudAccount);
  const [cloudSessionRevision, refreshCloudSessions] = useState(0);
  const [conversationLayout, setConversationLayout] = useState<ConversationTabLayout>({ activeId: null, companion: null });
  const activeConversationTabId = conversationTabs.some(tab => tab.id === conversationLayout.activeId) ? conversationLayout.activeId : null;
  const setActiveConversationTabId = useCallback((id: ConversationTabId) => {
    setConversationLayout(layout => selectConversationTab(layout, id));
  }, []);
  const activeConversationTab = conversationTabs.find(tab => tab.id === activeConversationTabId);
  useEffect(() => {
    setConversationTabs(tabs => tabs.some(tab => tab.server && tab.server.accountId !== cloudAccount)
      ? tabs.filter(tab => !tab.server || tab.server.accountId === cloudAccount) : tabs);
    setConversationLayout(layout => {
      const stale = storedConversationTabs.filter(tab => tab.server && tab.server.accountId !== cloudAccount);
      return stale.reduce((next, tab) => closeConversationTab(next, tab.id), layout);
    });
  }, [cloudAccount, storedConversationTabs]);
  const [conversationTitleTarget, setConversationTitleTarget] = useState<HTMLDivElement | null>(null);
  const [conversationToolsTarget, setConversationToolsTarget] = useState<HTMLDivElement | null>(null);
  const [draggedConversationTab, setDraggedConversationTab] = useState<string | null>(null);
  const [conversationDropSide, setConversationDropSide] = useState<ConversationSide | null>(null);
  const [conversationPickerOpen, setConversationPickerOpen] = useState(false);
  const [inlineBotTarget, setInlineBotTarget] = useState<{ botId?: string; sessionId?: string } | null>(null);
  const [inlineGroupTarget, setInlineGroupTarget] = useState<{ groupId: string; discussionId?: string } | null>(null);
  const [sessionListFilter, setSessionListFilter] = useState<SidebarContentFilter>("all");
  const [botPanelView, setBotPanelView] = useState<PersonalAgentPanelView>();
  const clearInlineTargets = () => { setInlineBotTarget(null); setInlineGroupTarget(null); };
  const [notificationTaskId, setNotificationTaskId] = useState<string>();
  const [calendarFocusKey, setCalendarFocusKey] = useState(0);
  useEffect(() => {
    let navigationVersion = 0;
    const open = (target: { taskId?: string; sessionId?: string }) => {
      if (!target.taskId && !target.sessionId) return;
      const version = ++navigationVersion;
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
  const [botsTab, setBotsTab] = useState<"closed" | "inactive" | "active">("closed");
  const botsTabActive = botsTab === "active";
  const botsTabVisible = botsTab !== "closed";
  const activeCollaboration = desktopActiveCollaboration;
  const collaborationDashboardOpen = desktopCollaborationDashboardOpen;
  /** 新建会话输入框聚焦序号：从 Dashboard 等入口进入时递增，触发 composer focus。 */
  const [newSessionFocusNonce, setNewSessionFocusNonce] = useState(0);
  const [initialSessionHistory, setInitialSessionHistory] = useState<SessionHistorySeed>();
  const [pendingSessionNavigation, setPendingSessionNavigation] = useState<{ id: string; title: string } | null>(null);
  /** 进入新建会话态后，等待目标 Agent 的目录列表就绪再落定目录。 */
  const newSessionEntryRef = useRef<{ agentType: AgentType; preferredPath: string | null } | null>(null);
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
  const openInlineBot = (target: { botId?: string; sessionId?: string }) => {
    setActiveConversationTabId(null);
    if (browserWorkspace && !assistantActive) browserWorkspace.onSelect(assistantTabId);
    leaveBotsTab();
    setCalendarOpen(false);
    setHubOpen(false);
    setCollaborationDashboardOpen(false); setCollaborationDashboardVisible(false);
    setActiveCollaboration(null);
    setInlineGroupTarget(null);
    setInlineBotTarget(target);
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    if (mobileDrawer) closeSidebarDrawer();
  };
  const openInlineGroup = (groupId: string, discussionId?: string) => {
    setActiveConversationTabId(null);
    if (browserWorkspace && !assistantActive) browserWorkspace.onSelect(assistantTabId);
    leaveBotsTab();
    setInlineBotTarget(null);
    setCalendarOpen(false);
    setHubOpen(false);
    setCollaborationDashboardOpen(false);
    setActiveCollaboration(null);
    setInlineGroupTarget({ groupId, discussionId });
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    if (mobileDrawer) closeSidebarDrawer();
  };
  const openCollaborationDashboard = () => {
    setActiveConversationTabId(null);
    if (browserWorkspace) { dashboardNavigation.current({ kind: "groups" }); return; }
    clearInlineTargets();
    leaveBotsTab();
    setCalendarOpen(false);
    setCollaborationDashboardVisible(true);
    setCollaborationDashboardOpen(true);
    setActiveCollaboration(null);
  };
  const [collaborationCreateOpen, setCollaborationCreateOpen] = useState(false);
  const [collaborationGroupsRevision, setCollaborationGroupsRevision] = useState(0);
  const openCollaboration = (group: CollaborationGroup) => {
    openInlineGroup(group.id);
  };
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("settings");

  // ── Appearance & voice preferences ─────────────────────────────────────
  const skin = useUIStore((s) => s.skin);
  const wakeEnabled = useUIStore((s) => s.wakeEnabled);
  const wakeWord = useUIStore((s) => s.wakeWord);
  const setSkin = useUIStore((s) => s.setSkin);
  const runningFirst = useUIStore((s) => s.runningFirst);
  const setRunningFirst = useUIStore((s) => s.setRunningFirst);
  const pinnedSessionIds = useUIStore((s) => s.pinnedSessionIds);
  const togglePinnedSession = useUIStore((s) => s.togglePinnedSession);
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
  const activeBrowserSkin = browserWorkspace?.skin;
  const activeBrowserNavigation = browserWorkspace?.navigationLayout;
  useLayoutEffect(() => {
    if (activeBrowserSkin) useUIStore.getState().setSkin(activeBrowserSkin);
    if (activeBrowserNavigation) useUIStore.getState().setNavigationLayout(activeBrowserNavigation);
  }, [activeBrowserSkin, activeBrowserNavigation]);
  const assistantTabId = browserWorkspace?.assistantId ?? "assistant";
  const activeWorkspaceTab = browserWorkspace?.activeId
    ?? (botsTabActive ? "bots" : collaborationDashboardOpen ? "dashboard" : activeCollaboration ?? assistantTabId);
  const assistantActive = activeWorkspaceTab === assistantTabId;
  const assistantHidden = botsTabActive || Boolean(browserWorkspace && browserWorkspace.activeId !== assistantTabId);
  const conversationWorkspaceVisible = assistantActive && !calendarOpen && !hubOpen && !inlineBotTarget && !inlineGroupTarget;
  const mainHidden = assistantHidden;
  const visibleNotificationSessionId = conversationWorkspaceVisible
    ? activeConversationTab ? activeConversationTab.server ? undefined : activeConversationTab.session?.id : selectedSessionId ?? undefined
    : undefined;
  useEffect(() => { void window.agentApi?.setNotificationVisible?.({ sessionId: visibleNotificationSessionId }); }, [visibleNotificationSessionId]);
  const selectWorkspaceTab = (id: string) => {
    if (browserWorkspace) { browserWorkspace.onSelect(id); return; }
    if (id !== assistantTabId) clearInlineTargets();
    if (id === "bots") setBotsTab("active"); else leaveBotsTab();
    setCollaborationDashboardOpen(id === "dashboard");
    setActiveCollaboration([assistantTabId, "dashboard", "bots"].includes(id) ? null : id);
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
  const canSplitConversation = desktopWorkspaceLayout && !narrowViewport;
  const companion = conversationLayout.companion;
  const visibleCompanion = canSplitConversation && conversationWorkspaceVisible
    && (companion?.id === null || conversationTabs.some(tab => tab.id === companion?.id)) ? companion : null;
  const primaryConversationVisible = conversationWorkspaceVisible && (activeConversationTabId === null || visibleCompanion?.id === null);
  const mobileDrawer = !desktopWorkspaceLayout && narrowViewport;
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false);
  const openMobileSessionList = () => {
    setLandingSessionList(true);
    setSidebarDrawerOpen(true);
  };
  const closeSidebarDrawer = () => {
    setSidebarDrawerOpen(false);
    setLandingSessionList(false);
    setShowFilteredCatalog(false);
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
      setFileRevealRequest({
        path: filePreviewPath, requestId: ++fileRevealRequestId.current, sessionRoot: fileWorkspacePath,
      });
    }
  };
  useEffect(() => {
    setFilePreview(null);
    setFileRevealRequest(null);
  }, [selectedProjectId, activeConversationTabId]);

  const [showAppearance, setShowAppearance] = useState(false);
  const appearancePopup = useMotionPresence(showAppearance);
  const [appearanceAnchor, setAppearanceAnchor] = useState<{ right: number; bottom: number } | null>(null);
  const { wakeTrigger, wakeHeard } = useWakeListener(wakeEnabled, wakeWord);
  /** Voice command captured after the wake word (text + routed project) */
  const [voiceCommand, setVoiceCommand] = useState<{ text: string; projectId: string | null; sessionId?: string | null; nonce: number } | null>(null);
  /** Active two-way voice conversation: follow-up voice commands route to
   *  this session instead of creating a new one. */
  const convoRef = useRef<{ sessionId: string; until: number } | null>(null);
  /** Set while a voice command awaits session creation (arms conversation) */
  const pendingVoiceConvo = useRef(false);

  // Apply skin to the DOM
  useEffect(() => {
    document.documentElement.setAttribute("data-skin", skin);
  }, [skin]);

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

  const toggleAppearance = useCallback((anchor: DOMRect) => {
    setShowSettings(false);
    setAppearanceAnchor({ right: anchor.right, bottom: anchor.bottom });
    setShowAppearance((visible) => !visible);
  }, []);

  const toggleSettings = useCallback(() => {
    setShowAppearance(false);
    setSettingsTab("settings");
    setShowSettings((visible) => !visible);
  }, []);

  useEffect(() => {
    const open = () => { setShowAppearance(false); setSettingsTab("settings"); setShowSettings(true); };
    const close = () => setShowSettings(false);
    const message = (event: MessageEvent) => {
      if (window.parent === window || event.source !== window.parent || event.origin !== location.origin) return;
      if (event.data?.type === OPEN_SETTINGS_EVENT && event.data.tab !== "default-home") open();
      if (event.data?.type === CLOSE_SETTINGS_EVENT) close();
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    window.addEventListener(CLOSE_SETTINGS_EVENT, close);
    window.addEventListener("message", message);
    return () => {
      window.removeEventListener(OPEN_SETTINGS_EVENT, open);
      window.removeEventListener(CLOSE_SETTINGS_EVENT, close);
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

  const workspaceSearch = useWorkspaceSearch(catalog, pinnedSessionIdSet, runningFirst, isSessionRunning);
  const {
    selectedSession, setSessionQuery, setSearchOpen, catalogSearchOpen, searchOpen,
    setCatalogSearchOpen, setSearchListLimit,
  } = workspaceSearch;
  const selectedSessionTitle = selectedSession?.title;
  const selectedProjectPath = projects.find((project) => project.id === selectedProjectId)?.description;
  const selectedWorkspacePath = selectedSession?.cwd || selectedProjectPath || null;
  const fileWorkspaceTab = activeConversationTab?.kind === "conversation" ? activeConversationTab : undefined;
  const fileWorkspaceSessionId = fileWorkspaceTab ? fileWorkspaceTab.session?.id : selectedSessionId;
  const fileWorkspaceProjectId = fileWorkspaceTab ? fileWorkspaceTab.draft.projectId : selectedProjectId;
  const fileWorkspacePath = fileWorkspaceTab ? fileWorkspaceTab.session?.cwd || fileWorkspaceTab.draft.cwd || null : selectedWorkspacePath;
  const onBrowserSessionDirectory = browserWorkspace?.onSessionDirectory;
  useEffect(() => {
    if (onBrowserSessionDirectory) {
      const id = fileWorkspaceSessionId ?? (fileWorkspaceProjectId ? `project:${fileWorkspaceProjectId}` : null);
      onBrowserSessionDirectory(id ? { id, cwd: fileWorkspacePath } : null);
      return;
    }
    if (!webShell || window.parent === window) return;
    const session: SessionDirectory | null = fileWorkspaceSessionId
      ? { id: fileWorkspaceSessionId, cwd: fileWorkspacePath }
      : null;
    window.parent.postMessage({ type: SESSION_DIRECTORY_CHANGED, session }, window.location.origin);
  }, [webShell, fileWorkspaceSessionId, fileWorkspaceProjectId, fileWorkspacePath, onBrowserSessionDirectory]);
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
    setCollaborationDashboardOpen(false); setActiveCollaboration(null);
    if (mobileDrawer) closeSidebarDrawer();
  };
  dashboardNavigation.current = intent => {
    setActiveConversationTabId(null);
    if (intent.kind === "bots" || intent.kind === "group" || intent.kind === "groups" || intent.kind === "session-list") {
      navigationRequest.current?.abort();
      navigationRequest.current = null;
      navigationHistory.current = null;
      setPendingSessionNavigation(null);
    }
    if (browserWorkspace) {
      if (!assistantActive) browserWorkspace.onSelect(assistantTabId);
    }
    if (intent.kind === "bots" && intent.sessionId) {
      openInlineBot({ sessionId: intent.sessionId });
      return;
    }
    if (intent.kind === "group") {
      openInlineGroup(intent.groupId, intent.discussionId);
      return;
    }
    leaveBotsTab();
    clearInlineTargets();
    if (intent.kind === "session-list" || intent.kind === "bots" || intent.kind === "groups") {
      setCollaborationDashboardOpen(false);
      setActiveCollaboration(null);
      setHubOpen(false);
      setSessionListFilter(intent.kind === "bots" ? "bot" : intent.kind === "groups" ? "group" : "all");
      setShowFilteredCatalog(intent.kind !== "session-list");
      setLandingSessionList(true);
      if (!mobileDrawer && sidebarCollapsed) toggleSidebar();
      setSidebarDrawerOpen(true);
      return;
    }
    navigationRequest.current?.abort();
    navigationHistory.current = null;
    const controller = new AbortController();
    navigationRequest.current = controller;
    setPendingSessionNavigation(intent.kind === "session" ? intent.session : null);
    if (intent.kind === "session") {
      setCollaborationDashboardOpen(false); setActiveCollaboration(null);
      setHubOpen(false);
      if (mobileDrawer) closeSidebarDrawer();
    }
    void (async () => {
      if (intent.kind === "new-session") { enterNewSessionComposer(); return; }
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
        setCollaborationDashboardOpen(false); setActiveCollaboration(null);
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
    else if (query.get("view") === "collaboration-dashboard") dashboardNavigation.current({ kind: "groups" });
    else if (query.get("view") === "collaboration" || query.get("view") === "session-dashboard") {
      const groupId = query.get("groupId");
      if (groupId) dashboardNavigation.current({ kind: "group", groupId, title: "", discussionId: query.get("discussionId") ?? undefined });
      else dashboardNavigation.current({ kind: "groups" });
    }
    else if (query.get("newSession") === "1") enterNewSessionComposer();
    else if (isAgentType(agent)) dashboardNavigation.current({ kind: "agent", agentType: agent });
    return () => { delete document.body.dataset.agentroamChatNavigation; navigationRequest.current?.abort(); window.removeEventListener(SESSION_DASHBOARD_NAVIGATE, local); window.removeEventListener("message", remote); };
  }, []);

  const { toasts, addToast, dismissToast } = useSessionToasts();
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

  const handleNewRuntimeSession = (projectId: string, agentType: AgentType) => {
    const workspace = projectsRef.current.find(project => project.id === projectId);
    if (!workspace || workspace.canCreateSession === false) return;
    enterNewSessionComposer(agentType, projectId);
  };

  const handleBottomNewSession = () => {
    postDashboardIntent({ kind: "new-session" });
  };

  useEffect(() => { void useSettingsStore.getState().loadFromSystem(); }, [accountId]);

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

  useWorkspaceRefresh(catalog, { allSessionsLayout, mobileDrawer, sidebarDrawerOpen, webShell });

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
      cwd={fileWorkspacePath}
      selection={filePreview}
      revealRequest={fileRevealRequest}
      onSelectPath={path => setFilePreview(current => !path ? null : current?.path === path ? current : { path })}
      onClose={closeFileDrawer}
      onToggleTree={fileDrawerOpen ? closeFileDrawer : openFileDrawer}
    /></Suspense>
  );
  const showConversationFileWorkspace = !activeConversationTab || Boolean(fileWorkspaceTab) || primaryConversationVisible;
  const onOpenFileManager = browserWorkspace?.onOpenFileManager ?? (fileWorkspaceGateway ? openFileDrawer
    : webShell && window.parent !== window ? () => window.parent.postMessage({ type: OPEN_FILE_MANAGER_EVENT }, window.location.origin)
      : undefined);

  const chatHeaderProps = {
    onOpenSettings: toggleSettings,
    settingsOpen: showSettings,
    appearanceOpen: showAppearance,
    onToggleAppearance: toggleAppearance,
    onOpenBots: browserWorkspace || window.parent === window ? () => dashboardNavigation.current({ kind: "bots" }) : undefined,
    onOpenCollaborationDashboard: desktopWorkspaceLayout ? openCollaborationDashboard : undefined,
  };

  const appearanceChoices = (
    <div className="appearance-choices">
      {SKINS.map((s) => (
        <button
          type="button"
          key={s.id}
          aria-pressed={skin === s.id}
          onClick={() => {
            setSkin(s.id);
            if (webShell && !browserWorkspace && window.parent !== window) window.parent.postMessage({
              type: WEB_SETTINGS_ACTION_EVENT, action: "appearance", skin: s.id,
            }, location.origin);
          }}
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
  );

  const openSessionSearch = () => {
    if (allSessionsLayout) setCatalogSearchOpen(true);
    else { searchSessionDisclosure.collapseAll(); setSearchOpen(true); setSearchListLimit(10); }
  };
  useSearchShortcuts(openSessionSearch);
  const sidebarSearch = <button type="button" className="ui-icon-button sidebar-search-trigger"
    title="搜索会话" aria-label="搜索会话" aria-expanded={allSessionsLayout ? catalogSearchOpen : searchOpen}
    onClick={() => allSessionsLayout && catalogSearchOpen ? setCatalogSearchOpen(false) : openSessionSearch()}>
    <Search size={16} aria-hidden="true" />
  </button>;
  const canOpenRemoteDesktop = Boolean(desktopLiveConnection || window.browserLiveApi);
  const addConversationTab = (kind: "conversation" | "terminal" | "remote-desktop") => {
    const remoteDesktop = kind === "remote-desktop";
    if (remoteDesktop && !canOpenRemoteDesktop) return;
    const id = remoteDesktop ? `remote-desktop-${desktopScope?.target ?? "local"}`
      : `workspace-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const draft = activeConversationTab?.draft ?? {
      agentType: activeAgent,
      projectId: selectedProjectId,
      cwd: selectedWorkspacePath ?? "",
      workspaceSource: projects.find(project => project.id === selectedProjectId)?.source,
    };
    setConversationTabs(tabs => tabs.some(tab => tab.id === id) ? tabs : [...tabs, {
      id, kind, draft, ...(remoteDesktop ? {
        deviceName: desktopLiveConnection
          ? localDesktop ? account?.deviceName || "本机" : selectedDesktop?.name ?? "远程电脑"
          : browserWorkspace?.workspaceDeviceName || "当前电脑",
      } : {}),
    }]);
    setActiveConversationTabId(id);
  };
  const openDesktopLiveTab = () => {
    if (!canOpenRemoteDesktop) return;
    selectWorkspaceTab(assistantTabId);
    clearInlineTargets();
    setCalendarOpen(false);
    setHubOpen(false);
    setShowSettings(false);
    if (mobileDrawer) closeSidebarDrawer();
    addConversationTab("remote-desktop");
  };
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin === location.origin && window.parent !== window && event.source === window.parent
        && event.data?.type === OPEN_REMOTE_DESKTOP_TAB_EVENT) openDesktopLiveTab();
    };
    window.addEventListener("message", receive);
    window.addEventListener(OPEN_REMOTE_DESKTOP_TAB_EVENT, openDesktopLiveTab);
    return () => {
      window.removeEventListener("message", receive);
      window.removeEventListener(OPEN_REMOTE_DESKTOP_TAB_EVENT, openDesktopLiveTab);
    };
  }, [openDesktopLiveTab]);
  const openedDesktopView = useRef(false);
  useEffect(() => {
    if (openedDesktopView.current || !desktopLiveConnection
      || new URLSearchParams(window.location.search).get("workspaceView") !== "remote-desktop") return;
    openedDesktopView.current = true;
    openDesktopLiveTab();
  }, [desktopLiveConnection, openDesktopLiveTab]);
  const removeConversationTab = (id: string) => {
    setConversationTabs(tabs => tabs.filter(tab => tab.id !== id));
    setConversationLayout(layout => closeConversationTab(layout, id));
  };
  const openConversationInTab = async (sessionId: string) => {
    setConversationPickerOpen(false);
    if (sessionId === selectedSessionId) { setActiveConversationTabId(null); return; }
    const open = conversationTabs.find(tab => !tab.server && tab.session?.id === sessionId);
    if (open) { setActiveConversationTabId(open.id); return; }
    try {
      const session = await window.agentApi.getSession(sessionId, { limit: LATEST_SESSION_HISTORY_PAGE_SIZE, view: "core" }) as UnifiedSessionSummary;
      const id = `workspace-session-${session.id}`;
      const draft = { agentType: session.agentType, projectId: session.projectId ?? null, cwd: session.cwd ?? "" };
      setConversationTabs(tabs => tabs.some(tab => tab.id === id) ? tabs : [...tabs, { id, kind: "conversation", session, draft }]);
      setActiveConversationTabId(id);
    } catch {
      setNotice({ message: "无法在新页签打开会话，请重试", type: "error" });
    }
  };
  const openCloudSession = (api: AgentApi, row?: CloudSessionRow) => {
    if (!cloudAccount) return;
    const existing = row && conversationTabs.find(tab => tab.server?.accountId === cloudAccount
      && (tab.session?.id ?? tab.server.sessionId) === row.id);
    const id = existing?.id ?? (row ? `server-${cloudAccount}-${row.id}` : `server-${crypto.randomUUID()}`);
    if (!existing) {
      setConversationTabs(tabs => tabs.some(tab => tab.id === id) ? tabs : [...tabs, {
        id, kind: "conversation", draft: { agentType: row?.session?.agentType ?? "customer-agent", projectId: null, cwd: "" },
        server: { accountId: cloudAccount, api, title: row?.title ?? "新建服务器会话", sessionId: row?.id, botId: row?.bot?.id },
      }]);
    }
    selectWorkspaceTab(assistantTabId);
    clearInlineTargets();
    setCalendarOpen(false);
    setHubOpen(false);
    setActiveConversationTabId(id);
    if (mobileDrawer) closeSidebarDrawer();
  };
  const cloudSessions = cloudAccount && <CloudWorkspaceSessions key={cloudAccount} accountId={cloudAccount}
    browserOrigin={desktopCloudAccount ? undefined : accountOrigin}
    selectedId={activeConversationTab?.server ? activeConversationTab.session?.id ?? activeConversationTab.server.sessionId : undefined}
    revision={cloudSessionRevision} onOpen={openCloudSession} />;
  const createInConversation = <HeaderActionMenu label="新建" panelLabel="新建内容" aboveWorkspace focusOnOpen
    panelClassName="conversation-create-menu" icon={<Plus size={17} aria-hidden="true" />}>
    <div className="desktop-header-menu__item">
      <button type="button" data-default onClick={() => addConversationTab("conversation")}>
        <MessageSquarePlus size={16} aria-hidden="true" />新建会话
      </button>
    </div>
    <div className="desktop-header-menu__item">
      <button type="button" onClick={() => addConversationTab("terminal")}><SquareTerminal size={16} aria-hidden="true" />终端</button>
    </div>
    {canOpenRemoteDesktop && <div className="desktop-header-menu__item">
      <button type="button" onClick={openDesktopLiveTab}><Monitor size={16} aria-hidden="true" />远程桌面</button>
    </div>}
    <div className="desktop-header-menu__item">
      <button type="button" onClick={() => setConversationPickerOpen(true)}><History size={16} aria-hidden="true" />打开已有会话</button>
    </div>
  </HeaderActionMenu>;
  const showConversationTabs = conversationWorkspaceVisible && conversationTabs.length > 0;
  const tabSide = (id: ConversationTabId): ConversationSide | undefined => {
    if (!visibleCompanion) return undefined;
    if (id === visibleCompanion.id) return visibleCompanion.side;
    if (id === activeConversationTabId) return visibleCompanion.side === "left" ? "right" : "left";
  };
  const setTabDragging = (id: string | null) => {
    setDraggedConversationTab(id);
    setConversationDropSide(null);
  };
  const sharedConversationHeader = showConversationTabs && <header
    className="chat-top-bar chat-top-bar--desktop chat-top-bar--conversation-tabs workspace-local-tab-header">
    {mobileDrawer ? <button type="button" className="ui-icon-button sidebar-visibility-toggle" aria-label="会话列表"
      aria-expanded={sidebarDrawerOpen} aria-controls="workspace-sidebar" onClick={openMobileSessionList}>
      <PanelLeftOpen size={17} aria-hidden="true" />
    </button> : <button type="button" className="ui-icon-button sidebar-visibility-toggle" onClick={toggleSidebar}
      aria-label={sidebarHidden ? "展开目录与会话列表" : "收起目录与会话列表"}
      title={sidebarHidden ? "展开目录与会话列表" : "收起目录与会话列表"}
      aria-expanded={!sidebarHidden} aria-controls="workspace-sidebar">
      {sidebarHidden ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}
    </button>}
    <WorkspaceTabs conversation tabs={[
      { id: assistantTabId, title: selectedSessionTitle ?? "会话", reorderable: canSplitConversation },
      ...conversationTabs.map(tab => ({ id: tab.id, title: workspaceTabTitle(tab), closable: true, reorderable: canSplitConversation,
        icon: tab.kind === "remote-desktop" ? <Monitor size={14} aria-hidden="true" /> : undefined })),
    ]} activeId={activeConversationTabId ?? assistantTabId} activeTabActions={<div className="workspace-tab-title-target" ref={setConversationTitleTarget} />}
      onSelect={id => setActiveConversationTabId(id === assistantTabId ? null : id)} onClose={removeConversationTab} onTabDrag={setTabDragging} />
    <div className="chat-title-actions workspace-tab-tools">
      <div className="workspace-tab-tools-target" ref={setConversationToolsTarget} />
      {browserWorkspace?.headerAccessory}
      {visibleCompanion && <button type="button" className="ui-icon-button" title="退出分屏" aria-label="退出分屏"
        onClick={() => setConversationLayout(layout => ({ ...layout, companion: null }))}><PanelRightClose size={17} aria-hidden="true" /></button>}
      {createInConversation}
    </div>
  </header>;
  const conversationHeader = {
    conversationHeaderTargets: showConversationTabs ? { title: conversationTitleTarget, tools: conversationToolsTarget } : undefined,
    showSessionTitleActions: desktopWorkspaceLayout && conversationWorkspaceVisible,
    sidebarCollapsed: sidebarHidden,
    onToggleSidebar: !mobileDrawer ? toggleSidebar : undefined,
    workspaceHeaderActions: { ...chatHeaderProps, onOpenFileManager,
      filesOpen: browserWorkspace || fileWorkspaceGateway ? workspaceTreeOpen : undefined,
      headerAccessory: !showConversationTabs && <>
      {browserWorkspace?.headerAccessory}
      {conversationWorkspaceVisible && createInConversation}
    </> },
  };
  const openConversationIds = new Set(conversationTabs.flatMap(tab => tab.session && !tab.server ? [tab.session.id] : []));
  if (selectedSessionId) openConversationIds.add(selectedSessionId);
  const openAutomation = () => {
    setActiveConversationTabId(null);
    selectWorkspaceTab(assistantTabId);
    clearInlineTargets();
    setHubOpen(false);
    setNotificationTaskId(undefined);
    setCalendarFocusKey(key => key + 1);
    setCalendarOpen(true);
    if (mobileDrawer) closeSidebarDrawer();
  };

  return (
    <UpdateNotice api={window.agentApi} enabled={document.body.dataset.nativeApp !== "1" && (!webShell || window.parent === window)}
      product={webShell ? "AgentRoam CLI" : "AgentRoam"} scope={webShell ? "cli" : "desktop"}
      hint={webShell ? "更新期间电脑服务会短暂重启" : undefined}>
    <WorkspaceShell desktopLayout={desktopWorkspaceLayout}
      nativePlatform={!webShell && /Mac/.test(navigator.platform) ? "darwin" : undefined}
      viewportHeight={webShell ? "100dvh" : "100vh"}
      sidebarCollapsed={sidebarHidden} sidebarDragging={sidebarDragging}>
      <SupervisionNotifier onOpen={() => dashboardNavigation.current({ kind: "groups" })} />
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
          <PersonalAgentWorkspace visible={botsTabActive} onOpenExecution={session => dashboardNavigation.current({ kind: "session", session })}
            workspaceHeaderActions={desktopWorkspaceLayout ? {
              ...chatHeaderProps, filesOpen: workspaceTreeOpen,
              headerAccessory: browserWorkspace?.headerAccessory,
            } : undefined}
            onOpenArtifact={openArtifact} fileWorkspace={botsTabActive ? fileWorkspaceContent : undefined} />
        </Suspense>
      </div>}
      {browserWorkspace?.panes}
      {(activeCollaboration || collaborationDashboardOpen) && <div className="collab-desktop-overlay">
        <div className={`workspace-page-body${browserWorkspace ? ` app-main${workspaceFileClasses}` : ""}`}>
          <div className="collab-desktop-body">
            <Suspense fallback={<WorkspaceTabLoading tab={collaborationDashboardOpen ? "collaboration-dashboard" : "collaboration"} />}>
              {collaborationDashboardOpen ? <CollaborationDashboard cwd={selectedWorkspacePath || undefined}
                onOpen={openCollaboration}
                onClose={() => {
                  if (browserWorkspace) browserWorkspace.onClose(activeWorkspaceTab);
                  else { setCollaborationDashboardOpen(false); setCollaborationDashboardVisible(false); }
                }}
                onChanged={(id, group) => {
                  setCollaborationGroupsRevision(revision => revision + 1);
                  setCollaborationTabs(current => group ? current.map(item => item.id === id ? group : item) : current.filter(item => item.id !== id));
                  if (!group && activeCollaboration === id) setActiveCollaboration(null);
                }}
              /> : activeCollaboration && <CollaborationPage
                key={`${activeCollaboration}-${collaborationGroupsRevision}`}
                groupId={activeCollaboration}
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
        onNewSession={enterNewSessionComposer}
      />}
      {/* Web mobile: drawer mask + hamburger */}
      {mobileDrawer && sidebarDrawerOpen && !landingSessionList && (
        <div
          className="mobile-drawer-scrim"
          onClick={closeSidebarDrawer}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.45)", zIndex: 1150 }}
        />
      )}
      {mobileDrawer && !sidebarDrawerOpen && !botsTabActive && !calendarOpen && !showConversationTabs && (
        <button
          className="mobile-drawer-toggle"
          onClick={openMobileSessionList}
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
        data-session-list-page={mobileDrawer && landingSessionList ? "" : undefined}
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
          paddingTop: !webShell ? 48 : 8,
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
        {!webShell && <div className="sidebar-window-drag-region" aria-hidden="true" />}
        {/* Logo / brand */}
        {navigationLayout === "agent-rail" ? <AgentWorkspaceHeader
          searchAction={sidebarSearch}
          value={activeAgent}
          health={runtimeHealth}
          onClose={mobileDrawer || webShell && document.body.dataset.nativeApp === "1"
            ? () => { if (mobileDrawer) closeSidebarDrawer(); else toggleSidebar(); }
            : undefined}
        /> : <div className="app-sidebar-brand" style={{
          padding: "0 14px 4px",
        }}>
          <div className="sidebar-brand-row">
            <div className="sidebar-brand-mark" aria-hidden="true">
              <AgentBrandIcon agentType="customer-agent" size={24} />
            </div>
            <span className="sidebar-brand-name">AgentRoam</span>
            <div className="sidebar-brand-actions">
              {sidebarSearch}
              <SidebarLayoutSwitcher layout={navigationLayout} onSelect={() => setShowFilteredCatalog(false)} />
              {landingSessionList && <button type="button" className="ui-icon-button" aria-label={mobileDrawer ? "收起会话列表" : "恢复侧栏布局"}
                onClick={closeSidebarDrawer}><X size={16} /></button>}
            </div>
          </div>
        </div>}

        <nav className="sidebar-primary-actions" aria-label="会话操作">
          <button type="button" aria-pressed={calendarOpen} onClick={openAutomation}>
            <CalendarDays size={16} aria-hidden="true" /><span>自动化</span>
          </button>
          <button type="button" onClick={handleBottomNewSession}>
            <MessageSquarePlus size={16} aria-hidden="true" /><span>新建会话</span>
          </button>
          {workspaceScopeLabel && <div className="sidebar-device-location">
            {openWorkspaceDevices ? <button type="button" aria-label={`切换电脑，当前 ${workspaceScopeLabel}`} aria-haspopup="dialog"
              aria-expanded={accountId ? devicePickerOpen : undefined} onClick={openWorkspaceDevices}>
              <Monitor size={16} aria-hidden="true" /><span>{workspaceScopeLabel}</span><ChevronDown size={13} aria-hidden="true" />
            </button> : <span><Monitor size={16} aria-hidden="true" /><span>{workspaceScopeLabel}</span></span>}
          </div>}
        </nav>
        {!allSessionsLayout && cloudSessions}

        {allSessionsLayout ? <AllSessionsSidebar
          cloudSessions={cloudSessions}
          deletedSessionIds={deletedSessionIds}
          supersededSessionIds={supersededSessionIds}
          selectedSessionId={inlineBotTarget || inlineGroupTarget || activeConversationTab?.server ? null : selectedSessionId}
          pendingSession={createdSessionReceipt}
          runningSessionId={runningSessionId}
          needsInput={sessionsNeedingInput}
          pinnedIds={pinnedSessionIds}
          revision={allSessionsRevision}
          searchOpen={catalogSearchOpen} onCloseSearch={() => setCatalogSearchOpen(false)}
          selectedBotId={inlineBotTarget?.botId ?? null}
          selectedGroupId={inlineGroupTarget?.groupId ?? null}
          contentFilter={sessionListFilter}
          onContentFilterChange={setSessionListFilter}
          onOpenBot={bot => openInlineBot({ botId: bot.id })}
          onOpenGroup={group => openInlineGroup(group.id)}
          onCreateBot={() => setBotPanelView({ kind: "settings" })}
          onCreateGroup={() => setCollaborationCreateOpen(true)}
          onSelect={session => dashboardNavigation.current({ kind: "session", session })}
          onPin={togglePinnedSession}
          onDelete={requestDeleteSession}
        /> : <>
        <AgentWorkspaceSwitcher
          vertical={navigationLayout === "agent-rail"}
          value={activeAgent}
          health={runtimeHealth}
          onChange={handleAgentChange}
        />

        <div className="sidebar-project-toolbar">
          <div className="sidebar-project-heading">
            <span className="sidebar-project-title">工作区</span>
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

        <WorkspaceDirectoryList
          catalog={catalog}
          search={workspaceSearch}
          orderedSidebarProjects={orderedSidebarProjects}
          pinnedSessionIdSet={pinnedSessionIdSet}
          runningFirst={runningFirst}
          runtimeHealth={runtimeHealth}
          mobileDrawer={mobileDrawer}
          webShell={webShell}
          isSessionRunning={isSessionRunning}
          renderProjectSession={renderProjectSession}
          handleProjectContextMenu={handleProjectContextMenu}
          handleToggleProject={handleToggleProject}
          handleDeleteProject={handleDeleteProject}
          requestInvalidWorkspaceDelete={requestInvalidWorkspaceDelete}
          handleNewRuntimeSession={handleNewRuntimeSession}
        />

        </>}
        <div className="sidebar-bottom">
          <div className="sidebar-footer">
            <CloudAccountButton sidebar accountName={browserAccountName} accountAvatarUrl={browserAccountAvatarUrl} desktopAccount={desktopAccount}
              onLogout={browserLogout}
              devicePickerOpen={devicePickerOpen} onDevicePickerChange={setDevicePickerOpen}
              onOpenDevices={openBrowserDevices} />
            {!webShell && localDesktop && typeof window.sharedServiceApi?.mobilePairing === "function" && <MobilePairingButton
              workspaceUrl={account?.loggedIn && account.serverUrl && account.deviceId
                ? accountWorkspaceDeviceUrl(account.serverUrl, account.deviceId) : undefined} />}
            <button type="button" className="ui-icon-button" title="设置" aria-label="设置" aria-haspopup="dialog"
              aria-expanded={showSettings} onClick={toggleSettings}>
              <Settings size={14} aria-hidden="true" />
            </button>
          </div>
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

      <WorkspaceSearchDialog search={workspaceSearch} renderSearchSession={renderSearchSession} />
      <AppActionNotice notice={notice} onDismiss={setNotice} />
      <SessionCompletionTracker viewedSessionId={collaborationDashboardOpen || activeCollaboration || pendingSessionNavigation
        ? null : visibleNotificationSessionId ?? null} />

      <main aria-hidden={mainHidden || undefined} ref={element => { if (element) element.inert = mainHidden; }}
        className={`app-main${showConversationFileWorkspace ? workspaceFileClasses : ""}`} style={{
        visibility: mainHidden ? "hidden" : undefined,
        flex: 1,
        minWidth: 0,
        marginLeft: sidebarHidden ? 56 : 0,
        overflow: "hidden",
        background: "var(--bg-workspace)",
        position: "relative",
        zIndex: 5,
      }}>
        <div className="workspace-conversation-area" hidden={!conversationWorkspaceVisible}>
        {sharedConversationHeader}
        <div className="workspace-conversation-content" data-split={visibleCompanion ? "" : undefined}>
        <div className="app-chat-surface" data-pane-side={tabSide(null)}
          onPointerDownCapture={visibleCompanion ? () => setActiveConversationTabId(null) : undefined}
          onFocusCapture={visibleCompanion ? () => setActiveConversationTabId(null) : undefined}
          aria-hidden={pendingSessionNavigation ? true : undefined}
          ref={element => { if (element) element.inert = Boolean(pendingSessionNavigation); }}
          style={{
          height: "100%",
          paddingTop: 0,
          display: primaryConversationVisible ? undefined : "none",
          background: visibleCompanion ? undefined : "var(--chat-history-bg)",
        }}>
          <ChatView
            {...chatHeaderProps}
            {...conversationHeader}
            desktopHeaderTarget={browserWorkspace?.fullscreen ? null : undefined}
            desktopWorkspaceActive={assistantActive && !activeConversationTab}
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
            onOpenArtifact={openArtifact}
            onSessionCreated={(sessionId, pendingSession) => {
              setCreatedSessionReceipt(pendingSession ?? null);
              const projectId = selectedProjectIdRef.current;
              if (projectId && pendingSession) {
                invalidateProjectSessions(pendingSession.agentType, projectId);
                const next = { ...sessionsByProjectRef.current, [projectId]: [
                  { ...pendingSession, projectId },
                  ...(sessionsByProjectRef.current[projectId] ?? []).filter(session => session.id !== sessionId),
                ] };
                sessionsByProjectRef.current = next;
                setSessionsByProject(next);
              }
              applySidebarSelection({ projectId, sessionId }, false);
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
            onSelectSession={selectConversation}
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
          />
        </div>

        {conversationTabs.map(tab => {
          const focused = conversationWorkspaceVisible && tab.id === activeConversationTabId;
          const visible = focused || visibleCompanion?.id === tab.id;
          return <section key={tab.id} className="workspace-local-tab" hidden={!visible} aria-label={workspaceTabTitle(tab)} data-pane-side={tabSide(tab.id)}
            onPointerDownCapture={visibleCompanion ? () => setActiveConversationTabId(tab.id) : undefined}
            onFocusCapture={visibleCompanion ? () => setActiveConversationTabId(tab.id) : undefined}>
            <div className="workspace-local-tab-body"><WorkspaceTabContent tab={tab} active={visible} focused={focused} health={runtimeHealth}
              openIds={openConversationIds} conversationHeader={conversationHeader} desktopLiveConnection={desktopLiveConnection}
              onChange={next => {
                setConversationTabs(tabs => tabs.map(current => current.id === next.id ? next : current));
                if (next.session?.id && next.session.id !== tab.session?.id) {
                  if (tab.server) refreshCloudSessions(revision => revision + 1);
                  else setAllSessionsRevision(revision => revision + 1);
                }
              }}
              onClose={() => removeConversationTab(tab.id)} /></div>
          </section>;
        })}
        {draggedConversationTab && canSplitConversation && <div className="workspace-conversation-drop" aria-hidden="true">
            {(["left", "right"] as const).map(side => <div key={side} data-drop-side={side} data-highlighted={conversationDropSide === side}
              onDragOver={event => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setConversationDropSide(side);
              }}
              onDragLeave={() => setConversationDropSide(current => current === side ? null : current)}
              onDrop={event => {
                event.preventDefault();
                const id = event.dataTransfer.getData("application/x-agentroam-workspace-tab");
                if (id === draggedConversationTab) {
                  const tabIds = [assistantTabId, ...conversationTabs.map(tab => tab.id)];
                  const index = tabIds.indexOf(id);
                  const adjacent = tabIds[index - 1] ?? tabIds[index + 1];
                  if (index >= 0) {
                    setConversationLayout(layout => splitConversationTabs(layout, id === assistantTabId ? null : id, side,
                      adjacent === assistantTabId ? null : adjacent));
                  }
                }
                setTabDragging(null);
              }}><span>{side === "left" ? "在左侧分屏" : "在右侧分屏"}</span></div>)}
          </div>}
        </div>
        </div>
        {conversationPickerOpen && <TaskSessionPicker openIds={openConversationIds}
          onChoose={session => { void openConversationInTab(session.id); }} onClose={() => setConversationPickerOpen(false)} />}

        {calendarOpen && (
          <Suspense fallback={<WorkspaceTabLoading tab="calendar" />}><CalendarView loadOverview={loadCalendarOverview} onClose={() => setCalendarOpen(false)} initialTaskId={notificationTaskId} focusKey={calendarFocusKey} spreadUndated={desktopWorkspaceLayout} /></Suspense>
        )}

        {assistantActive && (inlineBotTarget || inlineGroupTarget) && <div className="session-inline-surface">
          {inlineBotTarget && <Suspense fallback={<WorkspaceTabLoading tab="bots" />}>
            <PersonalAgentWorkspace
              inline={Boolean(inlineBotTarget.botId || inlineBotTarget.sessionId)}
              botTarget={inlineBotTarget}
              visible
              sidebarCollapsed={sidebarHidden}
              onToggleSidebar={!mobileDrawer ? toggleSidebar : undefined}
              onOpenExecution={session => dashboardNavigation.current({ kind: "session", session })}
              workspaceHeaderActions={desktopWorkspaceLayout ? {
                ...chatHeaderProps, filesOpen: workspaceTreeOpen,
                headerAccessory: browserWorkspace?.headerAccessory,
              } : undefined}
              onOpenArtifact={openArtifact}
              fileWorkspace={fileWorkspaceContent}
            />
          </Suspense>}
          {inlineGroupTarget && <Suspense fallback={<WorkspaceTabLoading tab="collaboration" />}>
            <CollaborationPage
              key={`${inlineGroupTarget.groupId}:${inlineGroupTarget.discussionId ?? ""}`}
              groupId={inlineGroupTarget.groupId}
              initialDiscussionId={inlineGroupTarget.discussionId}
            />
          </Suspense>}
        </div>}

        {!activeConversationTab && pendingSessionNavigation && <SessionLoading className="session-navigation-loading" />}

        {/* AI Hub（多 AI 网页聚合）：与 ChatView 互斥显示 */}
        {hubOpen && (
          <Suspense fallback={<WorkspaceTabLoading tab="aihub" />}><AIHubView conversationId={selectedSessionId} onExit={() => setHubOpen(false)} /></Suspense>
        )}

        {showConversationFileWorkspace && !activeConversationTab?.server && (browserWorkspace ? assistantActive : !assistantHidden) && !inlineBotTarget && !inlineGroupTarget && fileWorkspaceContent}

        {/* modal moved to portal below */}
      </main>

      {showSettings && <SettingsDialog tab={settingsTab} onSelect={setSettingsTab}
        workspaceScope={activeSettingsScope}
        settingsTargets={settingsTargets}
        browserActions={browserWorkspace?.headerActions}
        appearanceContent={appearanceChoices}
        computersContent={browserWorkspace?.computersSettings}
        remoteDevice={!localDesktop}
        desktopAccount={account}
        deviceLabel={desktopAccount
          ? desktopScope?.target === "cloud" ? "云端工作区"
            : localDesktop ? account?.deviceName || "本机" : selectedDesktop?.name || "所选电脑"
          : workspaceScopeLabel}
        onOpenRemoteDesktop={desktopLiveConnection ? openDesktopLiveTab : undefined}
        onClose={() => setShowSettings(false)} />}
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
            openInlineBot({ botId: bot.id, sessionId: bot.mainSessionId });
          }
        }}
      /></Suspense>}

      <div className="noise-overlay" />

      {/* ── Appearance panel ── */}
      {appearancePopup.mounted && appearanceAnchor && createPortal(
        <div
          {...appearancePopup.layerProps}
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
              {appearanceChoices}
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

      {notifications.items.length === 0 && <SessionToasts toasts={toasts} dismissToast={dismissToast} onSelect={setSelectedSessionId} />}
    </WorkspaceShell>
    </UpdateNotice>
  );
}
