"use client";

import "../../motion/install";
// /web — remote console. Terminal IS the app (fullscreen).
// - phone: terminal fullscreen; file tree = right-edge drawer; preview = sheet
// - Desktop browsers: one shared work area, mounted by the WebApp entry

import { useListMotion, useTabMotion } from "../../motion/layout";
import dynamic from "./client-only-component";
import { CONSOLE_CSS } from "../../console/console-styles";
import { consoleFrameUrl, consoleOrigin, nativeConsole } from "../../console/console-environment";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Activity, ArrowLeft, ExternalLink, Bot, CalendarDays, FolderOpen, Globe, House, Image as ImageIcon, SlidersHorizontal, X, LayoutGrid, MessagesSquare, MonitorUp, PieChart, Plus, RefreshCw, Smartphone, SquareTerminal, UsersRound } from "lucide-react";
import RunningSessionsIcon from "../../console/RunningSessionsIcon";
import PwaInstallButton from "./PwaInstallButton";
import { computerManagementAction } from "../computers/ComputerManagementAction";
import type { CloudDevice } from "../computers/cloud-device-directory";
import ComputerSwitcher, { type ComputerToolbarPanel } from "../computers/ComputerSwitcher";
import ComputerPagePane from "../computers/ComputerPagePane";
import DefaultHomeDialog from "./DefaultHomeDialog";
import WelcomePortraitDialog from "../../console/WelcomePortraitDialog";
import {
  DEFAULT_WEB_CONSOLE_HOME,
  readWebConsoleHome,
  type WebConsoleHome,
  type FileWorkspaceGateway,
  type PinnedCommand,
  defaultPinnedCommands,
  WEBAPP_BROWSER_EVENT_TYPE,
  WEBAPP_BROWSER_BINARY_FRAME_TYPE,
  WEBAPP_BROWSER_RESPONSE_TYPE,
  readWebBrowserRequest,
  isWebMediaUrl,
  readWebArtifactOpenRequest,
  type WebArtifactOpenRequest,
  readWebShellOpenBrowserLive,
  WEB_SHELL_NEW_TERMINAL_HASH,
  readWebShellOpenTerminal,
  readLiveFramePacket,
  LIVE_FRAME_PACKET_TYPE,
  DEFAULT_NAVIGATION_LAYOUT,
  NAVIGATION_LAYOUT_MESSAGE,
  type NavigationLayout,
  readCollaborationChanged,
  readCollaborationOpen,
  readRemoteDesktopFullscreen,
  REMOTE_DESKTOP_CLOSE_TYPE,
  REMOTE_DESKTOP_VISIBILITY_TYPE,
  REMOTE_DESKTOP_CONTENT_READY_TYPE,
} from "@agent/core/browser";
import type { ComputerPage } from "../computers/ComputerPageDialog";
import ResponsiveToolbar, { type ToolbarAction, type ToolbarItem } from "../../console/ResponsiveToolbar";
import UpdateNotice, { UpdateCheckButton, useUpdateCheck } from "../../workspace-ui/components/updates/UpdateNotice";
import { MOBILE_BOT_HOME, MOBILE_BOT_MORE, MOBILE_BOT_SETTINGS } from "../../console/mobile-bot-home";
import { HttpClient } from "../../infrastructure/http/http-client";
import { createHttpUpdateApi } from "../../infrastructure/http/http-update-api";
import { useComputerSettings } from "../computers/useComputerSettings";
import { forwardWebProjectRequest } from "../files/projectFrameBridge";
import type { FileTreeRevealRequest } from "../files/fileTreeReveal";
import type { FilePreviewSelection } from "../files/FilePreview";
import { useGateway } from "../../console/useGateway";
import { useFrameActivity } from "./useFrameActivity";
import AuthGate, { type WebAuthController } from "../computers/AuthGate";
import HistoryPanel from "../terminal/HistoryPanel";
import ThemePicker from "./ThemePicker";
import { readNavigationLayoutPreference, UI_PREFERENCES_KEY } from "./navigation-layout-preference";
import { resetHorizontalScroll, resolveVisualViewport } from "../../console/mobileViewport";
import { DEFAULT_THEME_ID, resolveWebTheme, type WebThemeId } from "../../console/themes";
import { readWebappTabSwipeMessage } from "../tabs/webappTabSwipe";
import { readWebappReadyMessage } from "./webappReady";
import { readSessionDashboardIntent } from "../../browser/session-dashboard-bridge";
import { readSessionDirectoryChanged, type SessionDirectory } from "../../browser/session-directory-bridge";
import { SESSION_DASHBOARD_NAVIGATE, type SessionDashboardIntent } from "../../contracts/session-dashboard-navigation";

import WorkspaceTabLoading from "../../console/WorkspaceTabLoading";
import CollaborationPane from "../tabs/CollaborationPane";
import DeferredTabContent from "../tabs/DeferredTabContent";
import { COLLABORATION_DASHBOARD_TAB, withCollaborationDashboard, SESSION_DASHBOARD_TAB, withSessionDashboard, REMOTE_DESKTOP_TAB, withRemoteDesktopTab, CALENDAR_TAB, withCalendarTab, MODEL_QUOTAS_TAB, BOTS_TAB, withBotsTab, parseWorkspaceSnapshot, restoreWorkspaceTabs, type ConsoleTab } from "../tabs/console-tabs";
import { resolveWebArtifactPath } from "../../browser/artifact-links";
import type { BrowserWorkspace } from "../../workspace/BrowserWorkspace";
import { OPEN_SETTINGS_EVENT, readSettingsFullscreen } from "../../workspace-ui/web/shellEvents";
import type { WorkspaceHeaderAction } from "../../workspace/WorkspaceHeaderAction";
import { WORKSPACE_SESSION_ROUTE } from "../../browser/workspace-window";
import { observeWebTaskSplit } from "../../workspace-ui/web/webTaskSplit";
import { mobileSessionListUrl, PHONE_VIEWPORT } from "../../workspace-ui/web/mobileSessionReload";
import WideWorkspaceFrame from "../tabs/WideWorkspaceFrame";
import WebappTabFrame from "../tabs/WebappTabFrame";

const TerminalPane = dynamic(() => import("../../console/TerminalPane"), { ssr: false, loading: () => <WorkspaceTabLoading tab="terminal" overlay /> });
const FileTree = dynamic(() => import("../files/FileTree"), { ssr: false });
const FilePreview = dynamic(() => import("../files/FilePreview"), { ssr: false });
const FlowStudioPane = dynamic(() => import("../tabs/FlowStudioPane"), { ssr: false, loading: () => <WorkspaceTabLoading tab="flowstudio" overlay /> });
const FileWorkspaceDrawer = dynamic(() => import("../../file-workspace/FileWorkspaceDrawer"), { ssr: false });
function BrowserConsole(props: Parameters<typeof AuthenticatedConsole>[0]) {
  const { csrfToken } = props.auth;
  const updateApi = useMemo(() => {
    const client = new HttpClient();
    client.setCsrfToken(csrfToken);
    return createHttpUpdateApi(client);
  }, [csrfToken]);
  return <UpdateNotice api={updateApi} product="电脑上的 AgentRoam CLI" scope="cli"
    hint="更新期间当前连接的电脑服务会短暂重启。此页面会继续检查更新结果。" installLabel="更新这台电脑">
    <AuthenticatedConsole {...props} />
  </UpdateNotice>;
}

interface WebConsolePageProps {
  workspaceApp?: ComponentType<{ browserWorkspace?: BrowserWorkspace }>;
  onSharedWorkspaceReady?: () => void;
}

export default function WebConsolePage({ workspaceApp, onSharedWorkspaceReady }: WebConsolePageProps = {}) {
  const [wideBrowser, setWideBrowser] = useState(false);
  useEffect(() => {
    // Only the outer console chooses a frame. The wide frame supplies its own workspaceApp.
    if (workspaceApp || nativeConsole()) return;
    return observeWebTaskSplit(window, setWideBrowser);
  }, [workspaceApp]);

  return (
    <AuthGate>
      {(auth, onWorkspaceReady) => wideBrowser ? <WideWorkspaceFrame onReady={onWorkspaceReady} /> : nativeConsole() ? (
        <AuthenticatedConsole auth={auth} onWorkspaceReady={onWorkspaceReady}
          workspaceApp={workspaceApp} onSharedWorkspaceReady={onSharedWorkspaceReady} />
      ) : (
        <BrowserConsole auth={auth} onWorkspaceReady={onWorkspaceReady}
          workspaceApp={workspaceApp} onSharedWorkspaceReady={onSharedWorkspaceReady} />
      )}
    </AuthGate>
  );
}

// Built-in webapp agent tab (@agent/webapp at /app) — always present, never
// deletable; "+" adds regular terminal tabs.
const WEBAPP_TAB = { id: "webapp-agent", title: "智能助手", kind: "webapp" } as const;

function putBotsFirst(tabs: ConsoleTab[]): ConsoleTab[] {
  return [{ ...BOTS_TAB }, ...tabs.filter(tab => tab.id !== BOTS_TAB.id)];
}


function readInitialWebThemeId(): WebThemeId {
  if (typeof document === "undefined") return DEFAULT_THEME_ID;
  return resolveWebTheme(document.getElementById("web-theme-root")?.dataset.webTheme).id;
}

// Shell → webapp iframe skin sync; the webapp bridge listens for this type.
const WEBAPP_SKIN_MESSAGE_TYPE = "agent-web-shell:skin:v1";

function AuthenticatedConsole({
  auth,
  onWorkspaceReady,
  workspaceApp: WorkspaceApp,
  onSharedWorkspaceReady,
}: {
  auth: WebAuthController;
  onWorkspaceReady: () => void;
} & WebConsolePageProps) {
  const inlineWorkspace = Boolean(WorkspaceApp);
  const openCloudAgents = useCallback(async (deviceId: string, sessionId?: string) => {
    const path = `/api/cloud-devices/${encodeURIComponent(deviceId)}/open`;
    const response = await fetch(sessionId ? path + "?session=" + encodeURIComponent(sessionId) : path, {
      method: "POST", headers: { "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}",
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? "无法打开该电脑");
    const destination = new URL(body.url);
    if (destination.protocol !== "https:" || destination.pathname !== "/cloud-console") throw new Error("电脑连接地址无效");
    window.location.assign(destination.href);
  }, [auth.csrfToken]);
  const [selectedPage, setSelectedPage] = useState<ComputerPage | null>(null);
  const [computerToolbarPanel, setComputerToolbarPanel] = useState<ComputerToolbarPanel | null>(null);
  const closeComputerToolbarPanel = useCallback(() => {
    setComputerToolbarPanel(null);
    document.querySelector<HTMLButtonElement>('button[aria-label="更多功能"]')?.focus();
  }, []);
  const activityTrackRef = useRef<HTMLDivElement>(null);
  const [pageReloadKey, setPageReloadKey] = useState(0);
  const selectComputerPage = useCallback((page: ComputerPage | null) => {
    if (page?.openMode === "new-tab") { window.open(page.url, "_blank", "noopener,noreferrer"); return; }
    setSelectedPage(page);
  }, []);
  const updateComputerPage = useCallback((page: ComputerPage | null) => setSelectedPage(page?.openMode === "current" ? page : null), []);
  const webappFrameRef = useRef<HTMLIFrameElement>(null);
  const botsFrameRef = useRef<HTMLIFrameElement>(null);
  const remoteDesktopFrameRef = useRef<HTMLIFrameElement>(null);
  const calendarFrameRef = useRef<HTMLIFrameElement>(null);
  const quotaFrameRef = useRef<HTMLIFrameElement>(null);
  const collaborationDashboardFrame = useRef<HTMLIFrameElement | null>(null);
  const sessionDashboardFrame = useRef<HTMLIFrameElement | null>(null);
  const pendingSessionNavigation = useRef<SessionDashboardIntent | null>(null);
  const pendingBotNavigation = useRef<Extract<SessionDashboardIntent, { kind: "bots" }> | null>(null);
  const mainFrameReady = useRef(false);
  const pendingSettings = useRef(false);
  const openSettings = useCallback(() => {
    setSelectedPage(null);
    setActiveTerminalId(WEBAPP_TAB.id);
    if (!mainFrameReady.current) pendingSettings.current = true;
    else if (inlineWorkspace) window.dispatchEvent(new Event(OPEN_SETTINGS_EVENT));
    else webappFrameRef.current?.contentWindow?.postMessage({ type: OPEN_SETTINGS_EVENT }, location.origin);
  }, [inlineWorkspace]);
  const sendAssistantIntent = useCallback((intent: SessionDashboardIntent) => {
    if (!mainFrameReady.current) pendingSessionNavigation.current = intent;
    else if (inlineWorkspace) window.dispatchEvent(new CustomEvent(SESSION_DASHBOARD_NAVIGATE, { detail: intent }));
    else webappFrameRef.current?.contentWindow?.postMessage({ type: SESSION_DASHBOARD_NAVIGATE, intent }, location.origin);
  }, [inlineWorkspace]);
  const [collaborationFrameRevisions, setCollaborationFrameRevisions] = useState<Record<string, number>>({});
  const collaborationFrames = useRef(new Map<string, HTMLIFrameElement>());
  const [remoteDesktopReadyEpoch, setRemoteDesktopReadyEpoch] = useState(0);
  const [remoteDesktopFullscreen, setRemoteDesktopFullscreen] = useState(false);
  const [settingsFullscreenOwner, setSettingsFullscreenOwner] = useState<{ source: MessageEventSource; tabId: string | null } | null>(null);
  const [sessionDesktopFullscreenTab, setSessionDesktopFullscreenTab] = useState<string | null>(null);
  const [botsFrameReadyEpoch, setBotsFrameReadyEpoch] = useState(0);
  const [remoteDesktopContentReady, setRemoteDesktopContentReady] = useState(false);
  const desktopPreviewSource = useRef<Window | null>(null);
  const browserFrameAck = useRef<(channelId: number, sequence: number) => void>(() => {});
  const forwardBrowserBinary = useCallback((frame: Uint8Array) => {
    const packet = readLiveFramePacket(frame);
    if (!packet || packet.type !== LIVE_FRAME_PACKET_TYPE.watcherFrame) return;
    browserFrameAck.current(packet.channelId, packet.sequence);
    for (const target of [inlineWorkspace ? window : webappFrameRef.current?.contentWindow, botsFrameRef.current?.contentWindow, remoteDesktopFrameRef.current?.contentWindow]) {
      if (!target) continue;
      const payload = packet.payload.slice().buffer;
      target.postMessage({
        type: WEBAPP_BROWSER_BINARY_FRAME_TYPE,
        channelId: packet.channelId,
        sequence: packet.sequence,
        data: payload,
      }, window.location.origin, [payload]);
    }
  }, [inlineWorkspace]);
  const { state, epoch, rpc, onEvent, onTerminalData, onTerminalReset, sendTerminalInput } = useGateway(forwardBrowserBinary, auth.getWsNonce, auth.refresh);
  const fileWorkspaceGateway = useMemo<FileWorkspaceGateway>(() => ({
    request: <T,>(
      method: Parameters<FileWorkspaceGateway["request"]>[0],
      params?: Record<string, unknown>,
      timeoutMs?: number,
    ) => rpc<T>(method, params, timeoutMs),
    subscribe: (_type, listener) => onEvent("fs:event", listener),
  }), [onEvent, rpc]);
  browserFrameAck.current = (channelId, sequence) => {
    void rpc("browser:frame-ack", { channelId, sequence }).catch(() => undefined);
  };
  const [linkedSession, setLinkedSession] = useState<string | null>(null);
  const [initialSearch] = useState(() => typeof location === "undefined" ? "" : location.search);
  const [tabs, setTabs] = useState<ConsoleTab[]>([{ ...WEBAPP_TAB }]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(WEBAPP_TAB.id);
  const [phoneUi, setPhoneUi] = useState(false);
  const [viewportReady, setViewportReady] = useState(false);
  const [homeInitialized, setHomeInitialized] = useState(false);
  const initialHomeApplied = useRef(false);
  const [defaultHome, setDefaultHome] = useState<WebConsoleHome>(DEFAULT_WEB_CONSOLE_HOME);
  const [defaultHomeDialogOpen, setDefaultHomeDialogOpen] = useState(false);
  const [welcomePortraitDialogOpen, setWelcomePortraitDialogOpen] = useState(false);
  const [agentsEntryRequest, setAgentsEntryRequest] = useState(0);
  const [agentsAwaitingDevice, setAgentsAwaitingDevice] = useState(false);
  const [botMenuAnchor, setBotMenuAnchor] = useState<{ left: number; centerY: number } | null>(null);
  const closeBotMenu = useCallback(() => setBotMenuAnchor(null), []);
  const openBotsTab = useCallback(() => {
    setSelectedPage(null);
    setAgentsAwaitingDevice(false);
    setTabs(withBotsTab);
    setActiveTerminalId(BOTS_TAB.id);
  }, []);
  const requestAgentsEntry = useCallback(() => {
    setSelectedPage(null);
    setActiveTerminalId(WEBAPP_TAB.id);
    setAgentsAwaitingDevice(true);
    setAgentsEntryRequest(current => current + 1);
  }, []);
  const openAgentsList = useCallback(() => {
    const intent: SessionDashboardIntent = { kind: "session-list" };
    sendAssistantIntent(intent);
    setSelectedPage(null);
    setActiveTerminalId(WEBAPP_TAB.id);
    setAgentsAwaitingDevice(false);
  }, [sendAssistantIntent]);
  const returnToDefaultHome = useCallback(() => {
    if (defaultHome === "bots") openBotsTab();
    else openAgentsList();
  }, [defaultHome, openAgentsList, openBotsTab]);
  useEffect(() => {
    const viewport = window.matchMedia(PHONE_VIEWPORT);
    const sync = () => {
      const phone = Boolean(nativeConsole()) || viewport.matches;
      setPhoneUi(phone);
      setViewportReady(true);
      if (!phone) closeBotMenu();
    };
    sync();
    viewport.addEventListener("change", sync);
    return () => viewport.removeEventListener("change", sync);
  }, [closeBotMenu]);
  const addTerminal = useCallback(() => {
    if (tabs.length >= 8) return;
    const addedId = `t-web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    setTabs((current) => {
      if (current.length >= 8) return current;
      return [...current, { id: addedId, title: `Terminal ${current.length + 1}` }];
    });
    setSelectedPage(null);
    setActiveTerminalId(addedId);
  }, [tabs.length]);
  useFrameActivity(activityTrackRef, activeTerminalId, !selectedPage);
  const [cwdByTerminal, setCwdByTerminal] = useState<Record<string, string>>({});
  const tabsHydrated = useRef(false);
  const [workspaceRestored, setWorkspaceRestored] = useState(false);
  const [workspaceRestoreAttempt, setWorkspaceRestoreAttempt] = useState(0);
  const workspaceStorageKey = `agentroam:workspace:${typeof window === "undefined" ? "" : consoleOrigin()}:${auth.user?.id ?? ""}`;
  const activeCloudDeviceStorageKey = `${workspaceStorageKey}:active-cloud-device`;
  const [activeCloudDevice, setActiveCloudDevice] = useState<Pick<CloudDevice, "nodeId" | "name"> | null>(null);
  useEffect(() => {
    if (auth.authMode !== "cloud") {
      setActiveCloudDevice(null);
      return;
    }
    try {
      const saved = JSON.parse(localStorage.getItem(activeCloudDeviceStorageKey) ?? "null") as Partial<Pick<CloudDevice, "nodeId" | "name">> | null;
      setActiveCloudDevice(typeof saved?.nodeId === "string" && saved.nodeId
        ? { nodeId: saved.nodeId, name: typeof saved.name === "string" ? saved.name : "" }
        : null);
    } catch {
      setActiveCloudDevice(null);
    }
  }, [activeCloudDeviceStorageKey, auth.authMode]);
  const selectCloudDevice = useCallback((device: CloudDevice | null) => {
    const selection = device ? { nodeId: device.nodeId, name: device.name } : null;
    setActiveCloudDevice(selection);
    try {
      if (selection) localStorage.setItem(activeCloudDeviceStorageKey, JSON.stringify(selection));
      else localStorage.removeItem(activeCloudDeviceStorageKey);
    } catch { /* Keep the selection in this tab when storage is unavailable. */ }
  }, [activeCloudDeviceStorageKey]);
  const fillByTerminal = useRef(new Map<string, (command: string, submit?: boolean) => void>());
  const pendingCommandByTerminal = useRef(new Map<string, string>());
  const registerTerminalFill = useCallback((id: string, fill: (command: string, submit?: boolean) => void) => {
    fillByTerminal.current.set(id, fill);
    const timer = window.setTimeout(() => {
      if (fillByTerminal.current.get(id) !== fill) return;
      const pending = pendingCommandByTerminal.current.get(id);
      if (!pending) return;
      pendingCommandByTerminal.current.delete(id);
      fill(pending, true);
    }, 180);
    return () => {
      window.clearTimeout(timer);
      if (fillByTerminal.current.get(id) === fill) fillByTerminal.current.delete(id);
    };
  }, []);
  const fillActiveCommand = useCallback((command: string) => {
    if (!activeTerminalId || tabs.find((tab) => tab.id === activeTerminalId)?.kind) return;
    const fill = fillByTerminal.current.get(activeTerminalId);
    if (fill) fill(command);
    else rpc("term:input", { id: activeTerminalId, data: `\x15${command}` }).catch(() => {});
    setDrawerOpen(false);
  }, [activeTerminalId, rpc, tabs]);
  const [deviceStateLoaded, setDeviceStateLoaded] = useState(false);
  const [terminalScroll, setTerminalScroll] = useState<Record<string, number>>({});
  const [filePreview, setFilePreview] = useState<FilePreviewSelection | null>(null);
  const artifactRequestId = useRef(0);
  const previewPath = filePreview?.path ?? null;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"files"|"history">("files");
  const [fileTreeRoot,setFileTreeRoot]=useState<string|null>(null);
  const [fileTreeFollow,setFileTreeFollow]=useState(true);
  const [webappSessionDirectory, setWebappSessionDirectory] = useState<SessionDirectory | null>(null);
  const sessionDirectory = activeTerminalId === WEBAPP_TAB.id ? webappSessionDirectory : null;
  const fileTreeScope = sessionDirectory ? `session:${sessionDirectory.id}` : inlineWorkspace ? activeTerminalId ?? WEBAPP_TAB.id : "console";
  const [fileTreeReveal, setFileTreeReveal] = useState<{ scope: string; request: FileTreeRevealRequest } | null>(null);
  const fileTreeRevealRequest = fileTreeReveal?.scope === fileTreeScope ? fileTreeReveal.request : null;
  useEffect(() => {
    setFileTreeReveal(current => current?.scope === fileTreeScope ? current : null);
  }, [fileTreeScope]);
  const latestFileTreeScope = useRef(fileTreeScope);
  latestFileTreeScope.current = fileTreeScope;
  const fileContext = useRef(fileTreeScope);
  useEffect(() => {
    if (inlineWorkspace && fileContext.current !== fileTreeScope) setFilePreview(null);
    fileContext.current = fileTreeScope;
  }, [fileTreeScope, inlineWorkspace]);
  const setWorkspaceDrawer = (open: boolean) => {
    if (open) {
      setDrawerTab("files");
      if (previewPath && !isWebMediaUrl(previewPath)) setFileTreeReveal({
        scope: fileTreeScope,
        request: { path: previewPath, requestId: ++artifactRequestId.current, rootAtParent: !sessionDirectory },
      });
    }
    setDrawerOpen(open);
  };
  const toggleFileDrawer = () => {
    setSelectedPage(null);
    if (inlineWorkspace) { setWorkspaceDrawer(!drawerOpen); return; }
    if (!drawerOpen && sessionDirectory) {
      setDrawerTab("files");
      setFileTreeReveal(null);
    }
    setDrawerOpen(!drawerOpen);
  };
  const [keybarHidden,setKeybarHidden]=useState(false);
  const [keyOrder,setKeyOrder]=useState<string[]>([]);
  const [pinnedCommands,setPinnedCommands]=useState<PinnedCommand[]>(defaultPinnedCommands());
  const [themeId,setThemeId]=useState<WebThemeId>(readInitialWebThemeId);
  const [navigationLayout, setNavigationLayout] = useState<NavigationLayout>(DEFAULT_NAVIGATION_LAYOUT);
  const [navigationLayoutLoaded, setNavigationLayoutLoaded] = useState(false);
  useEffect(() => {
    const restore = () => {
      try { setNavigationLayout(readNavigationLayoutPreference(window.localStorage)); }
      catch { /* Keep the default when browser storage is inaccessible. */ }
      setNavigationLayoutLoaded(true);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === UI_PREFERENCES_KEY || event.key === null) restore();
    };
    restore();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const [preferencesLoaded,setPreferencesLoaded]=useState(false);
  const computerConfiguration = useComputerSettings(auth.csrfToken);
  const [webappReady, setWebappReady] = useState(false);
  const activeTheme = resolveWebTheme(themeId);
  const agentsTabActive = activeTerminalId === WEBAPP_TAB.id;
  const mobileBotHome = phoneUi && !selectedPage && activeTerminalId === BOTS_TAB.id;
  const cloudTabs = auth.authMode === "cloud" && tabs.length > 1;
  const cloudBotSurface = auth.authMode === "cloud" && !selectedPage && activeTerminalId === BOTS_TAB.id;
  const postBotHome = useCallback(() => {
    botsFrameRef.current?.contentWindow?.postMessage({
      type: MOBILE_BOT_HOME,
      home: phoneUi ? {
        username: auth.user?.username ?? "?",
        connected: state.connected,
        accent: activeTheme.keybar.accent,
        accentText: activeTheme.keybar.accentText,
        authMode: auth.authMode,
        accountId: auth.user?.id,
        activeNodeId: activeCloudDevice?.nodeId,
        activeNodeName: activeCloudDevice?.name,
      } : null,
    }, window.location.origin);
  }, [phoneUi, auth.authMode, auth.user?.id, auth.user?.username, state.connected, activeTheme.keybar.accent, activeTheme.keybar.accentText, activeCloudDevice]);
  useEffect(() => { postBotHome(); }, [postBotHome]);
  useEffect(() => { if (!mobileBotHome) closeBotMenu(); }, [mobileBotHome, closeBotMenu]);
  const swipeStart = useRef<{ x: number; y: number; axis: "pending"|"horizontal"|"vertical"; pointerId: number } | null>(null);
  const [swipeDelta,setSwipeDelta]=useState(0);
  const [swiping,setSwiping]=useState(false);
  const draggedTab = useRef<string | null>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  useTabMotion(tabBarRef, activeTerminalId);
  useListMotion(tabBarRef, tabs.map(tab => tab.id).join(","), ".terminal-tab");
  const postSkinToWebapp = useCallback((skin: WebThemeId) => {
    const frames = [webappFrameRef.current, botsFrameRef.current, remoteDesktopFrameRef.current, calendarFrameRef.current, quotaFrameRef.current, collaborationDashboardFrame.current, sessionDashboardFrame.current, ...collaborationFrames.current.values()];
    for (const frame of frames) frame?.contentWindow?.postMessage(
      { type: WEBAPP_SKIN_MESSAGE_TYPE, skin },
      window.location.origin,
    );
  }, []);
  const postCsrfToWebapp = useCallback(() => {
    if (auth.authMode !== "cloud") return;
    const frames = [webappFrameRef.current, botsFrameRef.current, remoteDesktopFrameRef.current, calendarFrameRef.current, quotaFrameRef.current];
    const targets = frames.map(frame => frame?.contentWindow);
    if (inlineWorkspace) targets.push(window);
    for (const target of targets) target?.postMessage({ type: "agent-cloud:csrf:v1", csrfToken: auth.csrfToken }, window.location.origin);
  }, [auth.authMode, auth.csrfToken, inlineWorkspace]);
  useEffect(() => { postCsrfToWebapp(); }, [postCsrfToWebapp]);
  const postAppearanceToWebapp = useCallback(() => {
    postSkinToWebapp(themeId);
    postCsrfToWebapp();
    if (!navigationLayoutLoaded) return;
    const frames = [webappFrameRef.current, remoteDesktopFrameRef.current, collaborationDashboardFrame.current, sessionDashboardFrame.current, ...collaborationFrames.current.values()];
    for (const frame of frames) frame?.contentWindow?.postMessage(
      { type: NAVIGATION_LAYOUT_MESSAGE, navigationLayout }, window.location.origin,
    );
  }, [themeId, navigationLayout, navigationLayoutLoaded, postCsrfToWebapp, postSkinToWebapp]);
  useEffect(() => {
    postAppearanceToWebapp();
  }, [postAppearanceToWebapp]);
  // Keep the OS chrome on the active skin: iOS home-screen apps paint the
  // status-bar strip with the page background, Android tints it from the
  // theme-color meta. The tint follows the top tab bar so the strip reads as
  // one surface with it.
  useEffect(() => {
    const rootBg = activeTheme.cssVars["--ui-root-bg"];
    const colorScheme = activeTheme.cssVars["--ui-color-scheme"];
    const themeRoot = document.getElementById("web-theme-root");
    for (const [name, value] of Object.entries(activeTheme.cssVars)) {
      themeRoot?.style.setProperty(name, value);
    }
    if (themeRoot) themeRoot.dataset.webTheme = activeTheme.id;
    document.documentElement.style.background = rootBg;
    document.documentElement.style.colorScheme = colorScheme;
    document.body.style.background = rootBg;
    document.body.style.colorScheme = colorScheme;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.append(meta);
    }
    meta.content = activeTheme.cssVars["--ui-tabbar-bg"];
  }, [activeTheme]);
  const navigateWorkspace = useCallback((navigation: SessionDashboardIntent) => {
    setSelectedPage(null);
    if (navigation.kind === "bots") {
      openBotsTab();
      if (navigation.sessionId) {
        pendingBotNavigation.current = navigation;
        botsFrameRef.current?.contentWindow?.postMessage({ type: SESSION_DASHBOARD_NAVIGATE, intent: navigation }, location.origin);
      }
    }
    else if (navigation.kind === "dashboard") { setTabs(withSessionDashboard); setActiveTerminalId(SESSION_DASHBOARD_TAB.id); }
    else if (navigation.kind === "groups") { setTabs(withCollaborationDashboard); setActiveTerminalId(COLLABORATION_DASHBOARD_TAB.id); }
    else if (navigation.kind === "group") {
      const id = `collaboration-${navigation.groupId}`;
      const tab: ConsoleTab = { id, title: navigation.title, kind: "collaboration", groupId: navigation.groupId, discussionId: navigation.discussionId };
      setTabs(current => current.some(item => item.id === id) ? current.map(item => item.id === id ? tab : item) : [...current, tab]);
      setActiveTerminalId(id);
    } else {
      sendAssistantIntent(navigation);
      setAgentsAwaitingDevice(false);
      setActiveTerminalId(WEBAPP_TAB.id);
    }
  }, [openBotsTab, sendAssistantIntent]);
  const updateGroupTab = useCallback((groupId: string, title?: string) => {
    setTabs(current => title === undefined
      ? current.filter(tab => tab.groupId !== groupId)
      : current.map(tab => tab.groupId === groupId ? { ...tab, title } : tab));
    if (title === undefined) setActiveTerminalId(current => current === `collaboration-${groupId}` ? COLLABORATION_DASHBOARD_TAB.id : current);
    else setCollaborationFrameRevisions(current => ({ ...current, [groupId]: (current[groupId] || 0) + 1 }));
  }, []);
  const openWorkspaceArtifact = useCallback((request: Omit<WebArtifactOpenRequest, "type">) => {
    const scope = latestFileTreeScope.current;
    const showArtifact = (path: string) => {
      if (inlineWorkspace && scope !== latestFileTreeScope.current) return;
      const showTree = !isWebMediaUrl(path) && (!inlineWorkspace || Boolean(request.revealOnly));
      setDrawerTab("files");
      setDrawerOpen(showTree);
      setFilePreview(current => {
        if (request.revealOnly) return null;
        const { line } = request;
        return !line && !current?.line && current?.path === path && current.browserPreview
          ? current : { path, browserPreview: true, line };
      });
      setFileTreeReveal(showTree ? {
        scope, request: { path, requestId: request.requestId, rootAtParent: request.revealOnly },
      } : null);
    };
    if (request.path.startsWith("~/")) {
      void rpc<{ home: string }>("hello").then(({ home }) => {
        const path = resolveWebArtifactPath(request.path, null, home);
        if (path) showArtifact(path);
      }).catch(() => {});
    } else showArtifact(request.path);
  }, [inlineWorkspace, rpc]);
  const lastSessionInRoute = useRef<string | null>(null);
  const onWorkspaceSessionDirectory = useCallback((directory: SessionDirectory | null) => {
    setWebappSessionDirectory(current => current?.id === directory?.id && current?.cwd === directory?.cwd ? current : directory);
    const session = directory && !directory.id.startsWith("project:") ? directory.id : null;
    if (lastSessionInRoute.current === session) return;
    lastSessionInRoute.current = session;
    const url = new URL(location.href);
    if (session) { url.searchParams.set("session", session); url.searchParams.delete("view"); }
    else url.searchParams.delete("session");
    if (url.href !== location.href) history.replaceState(history.state, "", url);
    window.parent.postMessage({ type: WORKSPACE_SESSION_ROUTE, session }, location.origin);
  }, []);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const assistantSource = inlineWorkspace ? window : webappFrameRef.current?.contentWindow ?? null;
      const directory = inlineWorkspace ? null : readSessionDirectoryChanged(event, window.location.origin, assistantSource);
      if (directory) {
        setWebappSessionDirectory(directory.session);
        return;
      }
      const dashboardSource = collaborationDashboardFrame.current?.contentWindow ?? null;
      const botsSource = botsFrameRef.current?.contentWindow;
      if (botsSource && event.source === botsSource && event.origin === window.location.origin
          && event.data?.type === "agentroam:cloud-bot-job"
          && typeof event.data.deviceId === "string" && typeof event.data.sessionId === "string") {
        void openCloudAgents(event.data.deviceId, event.data.sessionId)
          .catch(error => botsSource.postMessage({ type: "agentroam:cloud-bot-job-failed", message: error.message }, window.location.origin));
        return;
      }
      if (mobileBotHome && botsSource && event.source === botsSource && event.origin === window.location.origin && event.data?.type === MOBILE_BOT_MORE) {
        const { right, centerY } = event.data;
        const frame = botsFrameRef.current?.getBoundingClientRect();
        if (frame && typeof right === "number" && typeof centerY === "number" && right > 0 && right < frame.width && centerY > 0 && centerY < frame.height) {
          setBotMenuAnchor({ left: frame.left + right + 8, centerY: frame.top + centerY });
        }
        return;
      }
      const trustedSource = [assistantSource, botsSource, dashboardSource, sessionDashboardFrame.current?.contentWindow, ...[...collaborationFrames.current.values()].map(frame => frame.contentWindow)].find(source => source && source === event.source) ?? null;
      const navigation = readSessionDashboardIntent(event, window.location.origin, trustedSource);
      if (navigation) {
        navigateWorkspace(navigation);
        return;
      }
      const changed = readCollaborationChanged(event, window.location.origin, dashboardSource);
      if (changed) { updateGroupTab(changed.groupId, changed.deleted ? undefined : changed.title); return; }
      const groupRequest = readCollaborationOpen(event, window.location.origin,
        event.source === dashboardSource ? dashboardSource : assistantSource);
      if (groupRequest) {
        const id = `collaboration-${groupRequest.groupId}`;
        setTabs(current => current.some(tab => tab.id === id) ? current : [...current, {id, title: groupRequest.title, kind: "collaboration", groupId: groupRequest.groupId}]);
        setActiveTerminalId(id);
        return;
      }
      if (readWebShellOpenTerminal(event, window.location.origin, assistantSource)) {
        setSelectedPage(null);
        addTerminal();
        return;
      }
      const remoteSource = remoteDesktopFrameRef.current?.contentWindow ?? null;
      const fullscreen = readRemoteDesktopFullscreen(event, window.location.origin, remoteSource);
      if (fullscreen !== null) {
        setRemoteDesktopFullscreen(fullscreen);
        return;
      }
      const sessionSource = botsSource && event.source === botsSource ? botsSource : assistantSource;
      const sessionTabId = (inlineWorkspace ? activeTerminalId === BOTS_TAB.id : sessionSource === botsSource) ? BOTS_TAB.id : WEBAPP_TAB.id;
      const sessionFullscreen = readRemoteDesktopFullscreen(event, window.location.origin, sessionSource);
      if (sessionFullscreen !== null) {
        setSessionDesktopFullscreenTab(current => sessionFullscreen ? sessionTabId : current === sessionTabId ? null : current);
        return;
      }
      const settingsFull = readSettingsFullscreen(event, window.location.origin);
      if (settingsFull) {
        setSettingsFullscreenOwner(current => {
          if (settingsFull.fullscreen) return { source: settingsFull.source, tabId: activeTerminalId };
          return current && current.source === settingsFull.source ? null : current;
        });
        return;
      }
      if (readWebappReadyMessage(event, window.location.origin, remoteSource)) {
        setRemoteDesktopFullscreen(false);
        setRemoteDesktopReadyEpoch((current) => current + 1);
        setRemoteDesktopContentReady(false);
        postAppearanceToWebapp();
        return;
      }
      if (remoteSource && event.origin === window.location.origin && event.source === remoteSource && event.data?.type === REMOTE_DESKTOP_CONTENT_READY_TYPE) {
        setRemoteDesktopContentReady(true);
        return;
      }
      if (event.origin === window.location.origin && event.source === remoteSource && remoteSource && event.data?.type === REMOTE_DESKTOP_CLOSE_TYPE) {
        setRemoteDesktopFullscreen(false);
        void rpc("browser:unwatch").catch(() => {});
        setTabs((current) => current.filter((tab) => tab.kind !== "remote-desktop"));
        setRemoteDesktopReadyEpoch(0);
        setRemoteDesktopContentReady(false);
        if (!phoneUi) setActiveTerminalId(WEBAPP_TAB.id);
        else if (activeTerminalId === REMOTE_DESKTOP_TAB.id) returnToDefaultHome();
        return;
      }
      if (readWebShellOpenBrowserLive(event, window.location.origin, sessionSource)) {
        setTabs(withRemoteDesktopTab);
        setActiveTerminalId(REMOTE_DESKTOP_TAB.id);
        return;
      }
      if (botsSource && readWebappReadyMessage(event, window.location.origin, botsSource)) {
        setSessionDesktopFullscreenTab(current => current === BOTS_TAB.id ? null : current);
        setBotsFrameReadyEpoch(current => current + 1);
        postAppearanceToWebapp();
        postBotHome();
        if (pendingBotNavigation.current) {
          botsSource.postMessage({ type: SESSION_DASHBOARD_NAVIGATE, intent: pendingBotNavigation.current }, window.location.origin);
          pendingBotNavigation.current = null;
        }
        if (phoneUi) onWorkspaceReady();
        return;
      }
      const readyMessage = readWebappReadyMessage(
        event,
        window.location.origin,
        webappFrameRef.current?.contentWindow ?? null,
      );
      if (readyMessage) {
        setSessionDesktopFullscreenTab(current => current === WEBAPP_TAB.id ? null : current);
        mainFrameReady.current = true;
        setWebappReady(true);
        postAppearanceToWebapp();
        onWorkspaceReady();
        if (pendingSettings.current) {
          webappFrameRef.current?.contentWindow?.postMessage({ type: OPEN_SETTINGS_EVENT }, location.origin);
          pendingSettings.current = false;
        }
        if (pendingSessionNavigation.current) {
          webappFrameRef.current?.contentWindow?.postMessage({ type: SESSION_DASHBOARD_NAVIGATE, intent: pendingSessionNavigation.current }, window.location.origin);
          pendingSessionNavigation.current = null;
        }
        return;
      }
      const collaborationSource = [...collaborationFrames.current.values()].find(frame => frame.contentWindow === event.source)?.contentWindow;
      const artifactRequest = readWebArtifactOpenRequest(
        event,
        window.location.origin,
        collaborationSource ?? (botsSource === event.source ? botsSource : assistantSource) ?? null,
      );
      if (artifactRequest) {
        openWorkspaceArtifact(artifactRequest);
        return;
      }
      const browserSource = event.source === remoteSource && remoteSource ? remoteSource : sessionSource;
      const browserRequest = readWebBrowserRequest(event, window.location.origin, browserSource);
      if (browserRequest && browserSource) {
        if (browserRequest.method === "browser:desktop-unwatch" && desktopPreviewSource.current !== browserSource) {
          browserSource.postMessage({ type: WEBAPP_BROWSER_RESPONSE_TYPE, id: browserRequest.id, ok: true }, window.location.origin);
          return;
        }
        if (browserRequest.method === "browser:desktop-watch") desktopPreviewSource.current = browserSource;
        if (browserRequest.method === "browser:desktop-unwatch") desktopPreviewSource.current = null;
        void rpc(browserRequest.method, {
          ...browserRequest.payload,
          ...(browserRequest.method === "browser:watch" || browserRequest.method === "browser:desktop-watch" ? { frameAck: true } : {}),
        }).then(
          (result) => {
            browserSource?.postMessage({
              type: WEBAPP_BROWSER_RESPONSE_TYPE,
              id: browserRequest.id,
              ok: true,
              result,
            }, window.location.origin);
          },
          (error: Error & { code?: string }) => {
            browserSource?.postMessage({
              type: WEBAPP_BROWSER_RESPONSE_TYPE,
              id: browserRequest.id,
              ok: false,
              error: error.message || "浏览器操作失败",
              code: error.code,
            }, window.location.origin);
          },
        );
        return;
      }
      void forwardWebProjectRequest(
        event,
        window.location.origin,
        [assistantSource, dashboardSource, sessionDashboardFrame.current?.contentWindow ?? null,
          ...[...collaborationFrames.current.values()].map(frame => frame.contentWindow)],
        rpc,
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [activeTerminalId, addTerminal, inlineWorkspace, navigateWorkspace, onWorkspaceReady, openWorkspaceArtifact, rpc, postAppearanceToWebapp, postBotHome, mobileBotHome, phoneUi, returnToDefaultHome, updateGroupTab, openCloudAgents]);
  useEffect(() => {
    const forward = (event: Record<string, unknown>) => {
      for (const target of [inlineWorkspace ? window : webappFrameRef.current?.contentWindow, botsFrameRef.current?.contentWindow, remoteDesktopFrameRef.current?.contentWindow]) target?.postMessage({
        type: WEBAPP_BROWSER_EVENT_TYPE,
        event,
      }, window.location.origin);
    };
    const eventTypes = ["browser:session", "browser:frame", "browser:state", "browser:closed", "browser:webrtc", "browser:desktop-activity"];
    const unsubscribers = eventTypes.map((type) => onEvent(type, forward));
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [inlineWorkspace, onEvent]);
  useEffect(() => {
    if (!webappReady) return;
    (inlineWorkspace ? window : webappFrameRef.current?.contentWindow)?.postMessage({
      type: WEBAPP_BROWSER_EVENT_TYPE,
      event: { type: "browser:connection", connected: state.connected, epoch },
    }, window.location.origin);
  }, [state.connected, epoch, inlineWorkspace, webappReady]);
  useEffect(() => {
    if (!botsFrameReadyEpoch) return;
    botsFrameRef.current?.contentWindow?.postMessage({
      type: WEBAPP_BROWSER_EVENT_TYPE,
      event: { type: "browser:connection", connected: state.connected, epoch },
    }, window.location.origin);
  }, [state.connected, epoch, botsFrameReadyEpoch]);
  useEffect(() => {
    if (!remoteDesktopReadyEpoch) return;
    remoteDesktopFrameRef.current?.contentWindow?.postMessage({
      type: REMOTE_DESKTOP_VISIBILITY_TYPE,
      visible: activeTerminalId === REMOTE_DESKTOP_TAB.id,
    }, window.location.origin);
  }, [activeTerminalId, remoteDesktopReadyEpoch]);
  useEffect(() => {
    if (!remoteDesktopReadyEpoch) return;
    remoteDesktopFrameRef.current?.contentWindow?.postMessage({
      type: WEBAPP_BROWSER_EVENT_TYPE,
      event: { type: "browser:connection", connected: state.connected, epoch },
    }, window.location.origin);
  }, [state.connected, epoch, remoteDesktopReadyEpoch]);
  const prevTabCount = useRef(0);
  const cwdHint = sessionDirectory ? sessionDirectory.cwd : activeTerminalId ? cwdByTerminal[activeTerminalId] ?? null : null;

  useEffect(() => {
    const vv = window.visualViewport;
    let settleTimer: number | null = null;
    let lastSignature = "";
    const syncViewport = () => {
      const viewport = resolveVisualViewport(vv, {
        height: window.innerHeight,
        width: window.innerWidth,
      });
      const signature = `${viewport.width}x${viewport.height}+${viewport.top}+${viewport.left}`;
      if (signature === lastSignature) return;
      lastSignature = signature;
      document.documentElement.style.setProperty("--vv-height", `${viewport.height}px`);
      document.documentElement.style.setProperty("--vv-width", `${viewport.width}px`);
      document.documentElement.style.setProperty("--vv-top", `${viewport.top}px`);
      document.documentElement.style.setProperty("--vv-left", `${viewport.left}px`);
      // Mobile keyboards and browser toolbars animate over several frames and
      // the last visualViewport event can land mid-transition; re-verify after
      // the motion settles so --vv-* never stays at a stale (shorter) value
      // — that stale height is what leaves blank space below the key bar.
      if (settleTimer) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(syncViewport, 250);
    };
    syncViewport();
    vv?.addEventListener("resize", syncViewport);
    vv?.addEventListener("scroll", syncViewport);
    window.addEventListener("orientationchange", syncViewport);
    window.addEventListener("resize", syncViewport);
    document.addEventListener("visibilitychange", syncViewport);
    window.addEventListener("pageshow", syncViewport);
    return () => {
      vv?.removeEventListener("resize", syncViewport);
      vv?.removeEventListener("scroll", syncViewport);
      window.removeEventListener("orientationchange", syncViewport);
      window.removeEventListener("resize", syncViewport);
      document.removeEventListener("visibilitychange", syncViewport);
      window.removeEventListener("pageshow", syncViewport);
      if (settleTimer) window.clearTimeout(settleTimer);
      document.documentElement.style.removeProperty("--vv-height");
      document.documentElement.style.removeProperty("--vv-width");
      document.documentElement.style.removeProperty("--vv-top");
      document.documentElement.style.removeProperty("--vv-left");
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/web-console/preferences", { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then(response => { if (!response.ok) throw new Error("无法读取偏好"); return response.json(); })
      .then(({ preferences }) => {
      setDefaultHome(readWebConsoleHome(preferences?.defaultHome));
      if (typeof preferences?.keybarHidden === "boolean") setKeybarHidden(preferences.keybarHidden);
      if (Array.isArray(preferences?.keyOrder)) setKeyOrder(preferences.keyOrder);
      if (Array.isArray(preferences?.pinnedCommands)) setPinnedCommands(preferences.pinnedCommands);
      if (preferences?.theme) setThemeId(resolveWebTheme(preferences.theme).id);
    }).catch(() => {}).finally(() => { if (!controller.signal.aborted) setPreferencesLoaded(true); });
    void fetch("/api/web-console/device-state", { credentials: "same-origin" }).then(response => response.json()).then(({ deviceState }) => {
      const restoreDesktopPanels = !nativeConsole() && !window.matchMedia(PHONE_VIEWPORT).matches;
      if (deviceState?.drawerTab) setDrawerTab(deviceState.drawerTab);
      if (restoreDesktopPanels && typeof deviceState?.drawerOpen === "boolean") setDrawerOpen(deviceState.drawerOpen);
      if (restoreDesktopPanels && deviceState?.selectedFile) setFilePreview({ path: deviceState.selectedFile });
      if (deviceState?.fileTreeRoot) setFileTreeRoot(deviceState.fileTreeRoot);
      if (typeof deviceState?.fileTreeFollowMode === "boolean") setFileTreeFollow(deviceState.fileTreeFollowMode);
      if (deviceState?.terminalScroll && typeof deviceState.terminalScroll === "object") setTerminalScroll(deviceState.terminalScroll);
    }).catch(() => {}).finally(() => { if (!controller.signal.aborted) setDeviceStateLoaded(true); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!preferencesLoaded || !viewportReady || initialHomeApplied.current) return;
    initialHomeApplied.current = true;
    if (phoneUi) setTabs(putBotsFirst);
    const listUrl = !inlineWorkspace && mobileSessionListUrl(window, Boolean(nativeConsole()));
    if (listUrl) window.history.replaceState(window.history.state, "", listUrl);
    const query = new URLSearchParams(location.search);
    const session = query.get("session");
    if (query.get("settings") === "default-home") {
      setActiveTerminalId(WEBAPP_TAB.id);
      setAgentsAwaitingDevice(auth.authMode === "cloud");
      setDefaultHomeDialogOpen(true);
    } else if (query.get("view") === "bots") {
      openBotsTab();
    } else if (session && session.length <= 400) {
      setLinkedSession(session);
      setActiveTerminalId(WEBAPP_TAB.id);
    } else if (query.get("view") === "agents") {
      if (!inlineWorkspace) openAgentsList();
    } else if (location.hash !== WEB_SHELL_NEW_TERMINAL_HASH) {
      if (defaultHome === "bots") openBotsTab();
      else if (!inlineWorkspace || auth.authMode === "cloud") requestAgentsEntry();
    }
    setHomeInitialized(true);
  }, [auth.authMode, defaultHome, inlineWorkspace, openAgentsList, openBotsTab, phoneUi, preferencesLoaded, requestAgentsEntry, viewportReady]);
  useEffect(() => {
    if (!inlineWorkspace || !homeInitialized) return;
    mainFrameReady.current = true;
    if (pendingSettings.current) {
      window.dispatchEvent(new Event(OPEN_SETTINGS_EVENT));
      pendingSettings.current = false;
    }
    setWebappReady(true);
    if (pendingSessionNavigation.current) {
      sendAssistantIntent(pendingSessionNavigation.current);
      pendingSessionNavigation.current = null;
    }
    onWorkspaceReady();
    onSharedWorkspaceReady?.();
  }, [homeInitialized, inlineWorkspace, onSharedWorkspaceReady, onWorkspaceReady, sendAssistantIntent]);

  const saveDefaultHome = async (home: WebConsoleHome) => {
    const response = await fetch("/api/web-console/preferences", {
      method: "PATCH", credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": auth.csrfToken },
      body: JSON.stringify({ defaultHome: home }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.preferences?.defaultHome !== home) {
      throw new Error(body?.error?.message ?? "默认首页保存失败，请重试。");
    }
    setDefaultHome(home);
  };
  const closeDefaultHomeDialog = () => {
    setDefaultHomeDialogOpen(false);
    const url = new URL(location.href);
    if (url.searchParams.get("settings") === "default-home") {
      url.searchParams.delete("settings");
      history.replaceState(history.state, "", url);
    }
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('button[aria-label="更多功能"]')?.focus());
  };
  const openDefaultHomeDialog = () => {
    if (auth.accountConsoleOrigin) {
      window.location.assign(new URL("/web?settings=default-home", auth.accountConsoleOrigin).href);
      return;
    }
    setDefaultHomeDialogOpen(true);
  };
  const savePreferences=useCallback((update:Record<string,unknown>)=>{fetch("/api/web-console/preferences",{method:"PATCH",credentials:"same-origin",headers:{"content-type":"application/json","x-csrf-token":auth.csrfToken},body:JSON.stringify(update)}).catch(()=>{});},[auth.csrfToken]);
  useEffect(()=>{if(!preferencesLoaded)return;const timer=setTimeout(()=>savePreferences({keybarHidden,keyOrder,pinnedCommands,theme:themeId}),500);return()=>clearTimeout(timer);},[keybarHidden,keyOrder,pinnedCommands,themeId,preferencesLoaded,savePreferences]);
  const persistDeviceState=useCallback((payload:Record<string,unknown>)=>{if(!auth.csrfToken)return;fetch("/api/web-console/device-state",{method:"PUT",credentials:"same-origin",keepalive:true,headers:{"content-type":"application/json","x-csrf-token":auth.csrfToken},body:JSON.stringify(payload)}).catch(()=>{});},[auth.csrfToken]);
  useEffect(()=>{if(!auth.csrfToken||!workspaceRestored||!deviceStateLoaded)return;const timer=setTimeout(()=>persistDeviceState({activeTerminalId,drawerOpen,drawerTab,fileTreeRoot,fileTreeFollowMode:fileTreeFollow,selectedFile:previewPath,terminalScroll}),500);return()=>clearTimeout(timer);},[activeTerminalId,drawerOpen,drawerTab,fileTreeRoot,fileTreeFollow,previewPath,terminalScroll,auth.csrfToken,persistDeviceState,workspaceRestored,deviceStateLoaded]);
  useEffect(()=>{if(!auth.csrfToken||!workspaceRestored||!deviceStateLoaded)return;const flush=()=>persistDeviceState({activeTerminalId,drawerOpen,drawerTab,fileTreeRoot,fileTreeFollowMode:fileTreeFollow,selectedFile:previewPath,terminalScroll});window.addEventListener("pagehide",flush);return()=>window.removeEventListener("pagehide",flush);},[activeTerminalId,drawerOpen,drawerTab,fileTreeRoot,fileTreeFollow,previewPath,terminalScroll,auth.csrfToken,persistDeviceState,workspaceRestored,deviceStateLoaded]);

  const openFile = useCallback((p: string) => {
    setFileTreeReveal(null);
    setFilePreview(current => current?.path === p ? current : { path: p });
    if (!inlineWorkspace) setDrawerOpen(false);
  }, [inlineWorkspace]);
  const executeCommand = useCallback((command: string) => {
    const activeTab = tabs.find((tab) => tab.id === activeTerminalId);
    if (activeTab?.kind && activeTab.kind !== "webapp") return;
    if (activeTab && !activeTab.kind) {
      const fill = fillByTerminal.current.get(activeTab.id);
      if (fill) fill(command, true);
      else pendingCommandByTerminal.current.set(activeTab.id, command);
      setDrawerOpen(false);
      return;
    }

    const reusable = tabs.length >= 8 ? tabs.find((tab) => !tab.kind) : null;
    const terminalId = reusable?.id ?? `t-web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    if (reusable) pendingCommandByTerminal.current.set(terminalId, command);
    else setTabs((current) => [...current, { id: terminalId, title: `Terminal ${current.length + 1}`, initialCommand: command }]);
    setActiveTerminalId(terminalId);
    setDrawerOpen(false);
  }, [activeTerminalId, tabs]);

  const readyToRestoreWorkspace = !inlineWorkspace || homeInitialized;
  useEffect(() => {
    if (!state.connected || !deviceStateLoaded || tabsHydrated.current || !readyToRestoreWorkspace) return;
    tabsHydrated.current = true;
    let cancelled = false;
    let restored = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    rpc<{ tabs: Array<{ id: string; title: string; status: string }> }>("term:list").then((result) => {
      if (cancelled) return;
      let saved = null;
      try { saved = parseWorkspaceSnapshot(localStorage.getItem(workspaceStorageKey)); } catch {}
      const restoredTabs = restoreWorkspaceTabs(saved, result.tabs, tabsRef.current).filter(tab => tab.kind !== "aihub");
      setTabs(phoneUi ? putBotsFirst(restoredTabs) : restoredTabs);
      const route = new URLSearchParams(initialSearch);
      if (inlineWorkspace && !route.has("session") && !route.has("view") && location.hash !== WEB_SHELL_NEW_TERMINAL_HASH
        && saved?.activeTerminalId && restoredTabs.some(tab => tab.id === saved.activeTerminalId)) {
        setActiveTerminalId(saved.activeTerminalId);
      }
      restored = true;
      setWorkspaceRestored(true);
    }).catch(() => {
      if (cancelled) return;
      tabsHydrated.current = false;
      retryTimer = setTimeout(() => setWorkspaceRestoreAttempt(value => value + 1), 2000);
    });
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      if (!restored) tabsHydrated.current = false;
    };
  }, [state.connected, deviceStateLoaded, initialSearch, inlineWorkspace, phoneUi, readyToRestoreWorkspace, rpc, workspaceStorageKey, workspaceRestoreAttempt]);

  useEffect(() => {
    if (!workspaceRestored || window.location.hash !== WEB_SHELL_NEW_TERMINAL_HASH) return;
    const url = new URL(window.location.href);
    url.hash = "";
    window.history.replaceState(window.history.state, "", url);
    addTerminal();
  }, [workspaceRestored, addTerminal]);

  useLayoutEffect(() => {
    if (!workspaceRestored) return;
    try {
      const snapshot = parseWorkspaceSnapshot(JSON.stringify({ tabs, activeTerminalId }));
      localStorage.setItem(workspaceStorageKey, JSON.stringify(snapshot));
    } catch {}
  }, [tabs, activeTerminalId, workspaceRestored, workspaceStorageKey]);

  const closeTerminal = (id: string) => {
    if (id === WEBAPP_TAB.id) return;
    const closingTab = tabs.find((tab) => tab.id === id);
    if (!closingTab) return;
    const closingKind = closingTab.kind;
    if (closingKind === "remote-desktop") {
      setRemoteDesktopReadyEpoch(0);
      setRemoteDesktopContentReady(false);
      void rpc("browser:unwatch").catch(() => {});
    }
    if (closingKind === "bots") {
      setSessionDesktopFullscreenTab(current => current === id ? null : current);
      if (desktopPreviewSource.current === botsFrameRef.current?.contentWindow) {
        desktopPreviewSource.current = null;
        void rpc("browser:desktop-unwatch").catch(() => {});
      }
    }
    // Utility tabs have no terminal process behind them.
    if (!closingKind && !window.confirm("关闭页签会终止该终端进程，确认关闭？")) return;
    // Drop the tab immediately — the kill RPC rides in the background because
    // its reply queues behind any terminal output on the same socket, and
    // waiting on it made close feel stuck (or hung until timeout).
    setTabs(current => current.filter(tab => tab.id !== id));
    if (activeTerminalId === id) {
      if (phoneUi) returnToDefaultHome();
      else setActiveTerminalId(tabs.find(tab => tab.id !== id)?.id ?? null);
    }
    if (!closingKind) void rpc("term:kill", { id }).catch(() => {});
  };


  const openRemoteDesktopTab = useCallback(() => {
    setTabs(withRemoteDesktopTab);
    setActiveTerminalId(REMOTE_DESKTOP_TAB.id);
  }, []);


  const openCalendarTab = useCallback(() => {
    setTabs(withCalendarTab);
    setActiveTerminalId(CALENDAR_TAB.id);
  }, []);

  useEffect(() => {
    const off = onEvent("term:exited", (msg: any) => {
      const id = msg?.id;
      if (!id) return;
      // A dead process leaves its tab a silent zombie (no input, no output);
      // drop the tab as soon as the server reports the exit.
      setTabs((current) => {
        const next = current.filter((tab) => tab.id !== id);
        setActiveTerminalId((active) => (active === id ? next[0]?.id ?? null : active));
        return next;
      });
      setTerminalScroll((current) => {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    });
    return () => { off(); };
  }, [onEvent]);

  const switchBy = useCallback((direction: number) => {
    if (!activeTerminalId || tabs.length < 2) return;
    const index = tabs.findIndex((tab) => tab.id === activeTerminalId);
    const nextIndex = (index + direction + tabs.length) % tabs.length;
    setActiveTerminalId(tabs[nextIndex].id);
  }, [activeTerminalId, tabs]);
  const activeIndex=Math.max(0,tabs.findIndex(tab=>tab.id===activeTerminalId));
  const activeContentBackground = tabs[activeIndex]?.kind === "webapp"
    ? activeTheme.cssVars["--ui-term-col-bg"]
    : activeTheme.termHostBg;
  const rootStyle = {
    ...S.root,
    ...activeTheme.cssVars,
    "--ui-active-content-bg": activeContentBackground,
    "--ui-terminal-bg": activeTheme.termHostBg,
    "--ui-primary-text": activeTheme.keybar.accentText,
    background: "var(--ui-console-bg, var(--ui-root-bg))",
    color: "var(--ui-text)",
  } as React.CSSProperties;
  const resetSwipe=useCallback(()=>{swipeStart.current=null;setSwipeDelta(0);setSwiping(false);},[]);
  const handleTabSwipeEnd=useCallback((dx:number)=>{if(Math.abs(dx)>=64&&tabs.length>1)switchBy(dx<0?1:-1);resetSwipe();},[tabs.length,switchBy,resetSwipe]);
  const isTerminalScreen=(target:EventTarget|null)=>target instanceof Element&&!!target.closest(".terminal-screen");
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (activeTerminalId !== WEBAPP_TAB.id) return;
      const message = readWebappTabSwipeMessage(
        event,
        window.location.origin,
        webappFrameRef.current?.contentWindow ?? null,
      );
      if (!message) return;
      if (message.phase === "move") {
        setSwiping(true);
        setSwipeDelta(message.deltaX);
      } else if (message.phase === "end") {
        handleTabSwipeEnd(message.deltaX);
      } else {
        resetSwipe();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [activeTerminalId, handleTabSwipeEnd, resetSwipe]);
  const scrollActiveTabIntoView = useCallback((behavior: ScrollBehavior = "smooth") => {
    const bar = tabBarRef.current;
    if (!bar || !activeTerminalId) return;
    const tab = bar.querySelector<HTMLElement>(`[data-terminal-id="${activeTerminalId}"]`);
    if (!tab) return;
    if (tab === bar.querySelector<HTMLElement>("[data-terminal-id]")) {
      resetHorizontalScroll(bar);
      return;
    }
    const margin = 8;
    const tabStart = tab.offsetLeft;
    const tabEnd = tabStart + tab.offsetWidth;
    const viewStart = bar.scrollLeft;
    const viewEnd = viewStart + bar.clientWidth;
    if (tabStart < viewStart + margin) {
      bar.scrollTo({ left: Math.max(0, tabStart - margin), behavior });
    } else if (tabEnd > viewEnd - margin) {
      bar.scrollTo({ left: tabEnd - bar.clientWidth + margin, behavior });
    }
  }, [activeTerminalId]);

  useLayoutEffect(() => {
    if (!activeTerminalId) return;
    const instant = tabs.length > prevTabCount.current;
    prevTabCount.current = tabs.length;
    scrollActiveTabIntoView(instant ? "auto" : "smooth");
  }, [activeTerminalId, tabs.length, scrollActiveTabIntoView]);

  useEffect(() => {
    const resetRestoredScroll = () => requestAnimationFrame(() => scrollActiveTabIntoView("auto"));
    window.addEventListener("pageshow", resetRestoredScroll);
    return () => window.removeEventListener("pageshow", resetRestoredScroll);
  }, [scrollActiveTabIntoView]);

  const desktopFullscreen = !selectedPage && (
    (remoteDesktopFullscreen && activeTerminalId === REMOTE_DESKTOP_TAB.id)
    || (sessionDesktopFullscreenTab !== null && activeTerminalId === sessionDesktopFullscreenTab)
  );
  const settingsFullscreen = settingsFullscreenOwner !== null
    && settingsFullscreenOwner.tabId === activeTerminalId
    && !selectedPage;
  useEffect(() => {
    if (!settingsFullscreenOwner) return;
    const frames = [webappFrameRef.current, botsFrameRef.current, calendarFrameRef.current, quotaFrameRef.current];
    const frame = frames.find(candidate => candidate?.contentWindow === settingsFullscreenOwner.source);
    if (!frame) return;
    const clear = () => setSettingsFullscreenOwner(current => current?.source === settingsFullscreenOwner.source ? null : current);
    frame.addEventListener("load", clear);
    return () => frame.removeEventListener("load", clear);
  }, [settingsFullscreenOwner]);
  const hasUpdateCheck = Boolean(useUpdateCheck());
  const toolbarTools: ToolbarItem[] = [
    { id: "refresh", content: <button type="button" className="file-drawer-toggle" aria-label="刷新页面" title="刷新页面" onClick={() => selectedPage ? setPageReloadKey(key => key + 1) : window.location.reload()}><RefreshCw size={17} aria-hidden="true" /></button> },
    { id: "dashboard", content: <button type="button" className="file-drawer-toggle" aria-label="打开进行中的 Agent 会话" aria-pressed={!selectedPage && activeTerminalId === SESSION_DASHBOARD_TAB.id} title="进行中的 Agent 会话" onClick={() => { setSelectedPage(null); setTabs(withSessionDashboard); setActiveTerminalId(SESSION_DASHBOARD_TAB.id); }}><RunningSessionsIcon size={17} aria-hidden="true"/></button> },
    { id: "collaboration", content: <button type="button" className="file-drawer-toggle" aria-label="打开群聊列表" aria-pressed={!selectedPage && activeTerminalId === COLLABORATION_DASHBOARD_TAB.id} title="群聊列表" onClick={() => {
      setSelectedPage(null);
      setTabs(withCollaborationDashboard);
      setActiveTerminalId(COLLABORATION_DASHBOARD_TAB.id);
    }}><UsersRound size={17} aria-hidden="true" /></button> },
    { id: "install", content: <PwaInstallButton bottomSheet={phoneUi} />, mobilePinnedContent: <PwaInstallButton listenForGuide={false} bottomSheet /> },
    { id: "remote", content: <button type="button" className="file-drawer-toggle" aria-label="打开远程桌面" aria-pressed={!selectedPage && activeTerminalId === REMOTE_DESKTOP_TAB.id} title="远程桌面 · 浏览器直播" onClick={() => { setSelectedPage(null); openRemoteDesktopTab(); }}><MonitorUp size={17} aria-hidden="true" /></button> },
    { id: "theme", content: <ThemePicker themeId={themeId} onThemeChange={setThemeId} /> },
    { id: "files", content: <button type="button" className="file-drawer-toggle" aria-label={drawerOpen ? "关闭我的文件" : "打开我的文件"} title="我的文件" aria-expanded={drawerOpen} onClick={toggleFileDrawer}><FolderOpen size={17} aria-hidden="true" /></button> },
    { id: "calendar", content: <button type="button" className="file-drawer-toggle" aria-label="打开智能体日历" aria-pressed={!selectedPage && activeTerminalId === CALENDAR_TAB.id} title="日历 · 定时任务与待办" onClick={() => { setSelectedPage(null); openCalendarTab(); }}><CalendarDays size={17} aria-hidden="true" /></button> },
  ];
  const pinnedTools = computerConfiguration.settings.visibleTools.flatMap(id => toolbarTools.find(item => item.id === id) ?? []);
  const agentsOverflowActions: ToolbarAction[] = agentsTabActive ? [
    { id: "default-home", label: "默认首页", content:
      <button type="button" className="file-drawer-toggle" aria-label="默认首页" title="默认首页"
        disabled={!preferencesLoaded} onClick={openDefaultHomeDialog}><House size={17} aria-hidden="true" /></button> },
    { id: "welcome-portrait", label: "首页形象", content:
      <button type="button" className="file-drawer-toggle" aria-label="首页形象" title="首页形象" aria-haspopup="dialog"
        onClick={() => setWelcomePortraitDialogOpen(true)}><ImageIcon size={17} aria-hidden="true" /></button> },
    { id: "shortcuts", label: "快捷链接", content:
      <button type="button" className="file-drawer-toggle" aria-label="快捷链接" title="快捷链接"
        onClick={() => setComputerToolbarPanel("shortcuts")}><Globe size={17} aria-hidden="true" /></button> },
    { id: "top-tools", label: "配置顶部工具", content:
      <button type="button" className="file-drawer-toggle" aria-label={inlineWorkspace ? "自定义顶栏" : "配置顶部工具"} title="配置顶部工具"
        onClick={() => setComputerToolbarPanel("tools")}><SlidersHorizontal size={17} aria-hidden="true" /></button> },
    { id: "codex-check", label: "检测 Codex", content:
      <button type="button" className="file-drawer-toggle" aria-label="检测 Codex" title="检测 Codex"
        onClick={() => setComputerToolbarPanel("codex")}><Activity size={17} aria-hidden="true" /></button> },
  ] : [];
  const consoleDialogs = <>
    {defaultHomeDialogOpen && <DefaultHomeDialog bottomSheet={phoneUi} value={defaultHome} onSave={saveDefaultHome} onClose={closeDefaultHomeDialog} />}
    {welcomePortraitDialogOpen && <WelcomePortraitDialog bottomSheet={phoneUi} onClose={() => {
        setWelcomePortraitDialogOpen(false);
        requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('button[aria-label="更多功能"]')?.focus());
      }} />}
  </>;
  const modelQuotasControl = <button type="button" className="file-drawer-toggle" aria-label="打开模型额度" title="模型额度"
    aria-pressed={!selectedPage && activeTerminalId === MODEL_QUOTAS_TAB.id} onClick={() => {
      setSelectedPage(null);
      setTabs(current => current.some(tab => tab.id === MODEL_QUOTAS_TAB.id) ? current : [...current, MODEL_QUOTAS_TAB]);
      setActiveTerminalId(MODEL_QUOTAS_TAB.id);
    }}><PieChart size={17} aria-hidden="true" /></button>;
  const computerManagement = computerManagementAction(() => setComputerToolbarPanel("manage"));
  const computerSwitcher = <ComputerSwitcher authMode={auth.authMode} activeNodeId={activeCloudDevice?.nodeId}
    onCloudDeviceChange={selectCloudDevice} username={auth.user?.username ?? "?"} connected={state.connected} accent={activeTheme.keybar.accent} accentText={activeTheme.keybar.accentText} selectedPageId={selectedPage?.id} onSelectPage={selectComputerPage} onUpdatePage={updateComputerPage} configuration={computerConfiguration} csrfToken={auth.csrfToken}
      agentsEntryRequest={agentsEntryRequest}
      onOpenAgents={device => device ? openCloudAgents(device.id) : openAgentsList()}
      hideTrigger toolbarPanel={computerToolbarPanel} onCloseToolbarPanel={closeComputerToolbarPanel}
      mobileMenu={mobileBotHome ? {
        anchor: botMenuAnchor, close: closeBotMenu,
        onOpenBotSettings: () => botsFrameRef.current?.contentWindow?.postMessage({ type: MOBILE_BOT_SETTINGS }, window.location.origin),
      } : undefined} />;
  const consoleToolbar = <ResponsiveToolbar
    overflowOrderKey={`${workspaceStorageKey}:bot-more-order`}
    hideAvatar
    overflowActions={[
      { id: "settings", label: "设置", content: <button type="button" className="file-drawer-toggle" aria-label="设置" title="设置"
        onClick={openSettings}><SlidersHorizontal size={17} aria-hidden="true" /></button> },
      { id: "bots", label: "我的 Bot", content: <button type="button" className="file-drawer-toggle" aria-label="我的 Bot" title="我的 Bot"
        onClick={openBotsTab}><Bot size={17} aria-hidden="true" /></button> },
      { id: "terminal", label: "终端", content: <button type="button" className="file-drawer-toggle" aria-label="终端" title="新建终端页签"
        disabled={tabs.length >= 8} onClick={addTerminal}><SquareTerminal size={17} aria-hidden="true" /></button> },
      { id: "model-quotas", label: "模型额度", content: modelQuotasControl },
      { id: computerManagement.id, label: computerManagement.label, content: computerManagement.control },
      ...agentsOverflowActions,
      ...(hasUpdateCheck ? [{ id: "update", label: "检查更新", content: <UpdateCheckButton iconOnly /> }] : []),
    ]}
    avatar={computerSwitcher}
    items={pinnedTools}
    mobileMenuItems={inlineWorkspace ? [] : toolbarTools}
  />;
  const assistantUrl = consoleFrameUrl(linkedSession ? "/app/?session=" + encodeURIComponent(linkedSession) : "/app/");
  const renderConsoleTab = (tab: ConsoleTab) => tab.kind === "webapp" ? (
    <>
      <WebappTabFrame key={assistantUrl} src={assistantUrl} frameRef={webappFrameRef} tab="webapp"
        title={phoneUi ? "Agents" : tab.title} onLoad={postAppearanceToWebapp} pending={!homeInitialized} blocked={agentsAwaitingDevice} />
      {agentsAwaitingDevice && <div className="agents-entry-placeholder">
        <button type="button" className="file-drawer-toggle" onClick={requestAgentsEntry}><MonitorUp size={18} /> 选择电脑</button>
      </div>}
    </>
  ) : tab.kind === "bots" ? (
    <WebappTabFrame frameRef={botsFrameRef} tab="bots" src={consoleFrameUrl(auth.authMode === "cloud" ? "/app/?view=bots&surface=console" : "/app/?view=bots")} title={tab.title} onLoad={() => { postAppearanceToWebapp(); postBotHome(); }} />
  ) : tab.kind === "session-dashboard" ? (
    <CollaborationPane view="sessions" title="会话 Dashboard" onFrame={frame => { sessionDashboardFrame.current = frame; }} onLoad={postAppearanceToWebapp}/>
  ) : tab.kind === "collaboration-dashboard" ? (
    <CollaborationPane title="群聊列表" onFrame={frame => { collaborationDashboardFrame.current = frame; }} onLoad={postAppearanceToWebapp} />
  ) : tab.kind === "collaboration" ? (
    <CollaborationPane key={`${tab.id}-${tab.discussionId ?? ""}-${collaborationFrameRevisions[tab.groupId || ""] || 0}`} groupId={tab.groupId || ""} discussionId={tab.discussionId} title={tab.title} onFrame={frame => { if (frame) collaborationFrames.current.set(tab.id, frame); else collaborationFrames.current.delete(tab.id); }} onLoad={postAppearanceToWebapp} />
  ) : tab.kind === "remote-desktop" ? (
    <div style={{ height: "100%", background: "var(--ui-term-col-bg, #101014)" }} aria-busy={!remoteDesktopContentReady}>
      <iframe ref={remoteDesktopFrameRef} className="webapp-frame" style={{ visibility: remoteDesktopContentReady ? "visible" : "hidden" }} src={consoleFrameUrl("/app/?view=remote-desktop")} title="远程桌面" onLoad={postAppearanceToWebapp} />
      {!remoteDesktopContentReady && <WorkspaceTabLoading tab="remote-desktop" overlay />}
    </div>
  ) : tab.kind === "calendar" ? (
    <WebappTabFrame frameRef={calendarFrameRef} tab="calendar" src={consoleFrameUrl("/app/?view=calendar")} title="智能体日历" onLoad={postAppearanceToWebapp} />
  ) : tab.kind === "model-quotas" ? (
    <WebappTabFrame frameRef={quotaFrameRef} tab="model-quotas" src={consoleFrameUrl("/app/?view=model-quotas")} title={tab.title} onLoad={postAppearanceToWebapp} />
  ) : tab.kind === "flowstudio" ? (
    <FlowStudioPane visible={tab.id === activeTerminalId} />
  ) : (
    <TerminalPane terminalId={tab.id} title={tab.title} initialCommand={tab.initialCommand} visible={tab.id === activeTerminalId} state={state} rpc={rpc} onEvent={onEvent} onTerminalData={onTerminalData} onTerminalReset={onTerminalReset} sendTerminalInput={sendTerminalInput} keyOrder={keyOrder} keybarHidden={keybarHidden} onKeyOrderChange={setKeyOrder} onKeybarHiddenChange={setKeybarHidden} terminalTheme={activeTheme} initialScrollLine={terminalScroll[tab.id] ?? null} onScrollLineChange={(line) => setTerminalScroll((current) => (current[tab.id] === line ? current : { ...current, [tab.id]: line }))} onRegisterFill={(fill) => registerTerminalFill(tab.id, fill)} onCwdChange={(cwd) => cwd && setCwdByTerminal((current) => ({ ...current, [tab.id]: cwd }))} />
  );
  const historyPanel = <HistoryPanel
    csrfToken={auth.csrfToken}
    terminalId={tabs.find((tab) => tab.id === activeTerminalId)?.kind === "webapp" ? null : activeTerminalId}
    pinnedCommands={pinnedCommands}
    onPinnedCommandsChange={setPinnedCommands}
    onFill={fillActiveCommand}
    onExecute={executeCommand}
  />;
  const reorderTabs = (source: string, target: string) => {
    const next = [...tabsRef.current];
    const from = next.findIndex(tab => tab.id === source);
    const to = next.findIndex(tab => tab.id === target);
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    setTabs(next);
    void rpc("term:reorder", { ids: next.filter(tab => !tab.kind).map(tab => tab.id) }).catch(() => {});
  };
  const renameTerminal = (tab: ConsoleTab) => {
    const title = window.prompt("页签名称", tab.title)?.trim();
    if (!title) return;
    void rpc("term:rename", { id: tab.id, title }).then(() => {
      setTabs(items => items.map(item => item.id === tab.id ? { ...item, title } : item));
    }).catch(() => {});
  };

  if (WorkspaceApp) {
    const activeTab = tabs[activeIndex];
    const utilityTabs = tabs.filter(tab => tab.kind !== "webapp" && tab.kind !== "bots" && tab.kind !== "session-dashboard"
      && tab.kind !== "collaboration-dashboard" && tab.kind !== "collaboration");
    const utilityActive = utilityTabs.some(tab => tab.id === activeTerminalId);
    // Keep the switcher mounted for computer/pairing dialogs, but let the
    // desktop header own every visible top-bar action. The wide workspace
    // must not show the browser-only avatar or a second toolbar.
    const headerAccessory = <div hidden>{computerSwitcher}</div>;
    const browserTools = new Map([...toolbarTools, ...agentsOverflowActions].map(item => [item.id, item.content]));
    const desktopTool = (id: WorkspaceHeaderAction["id"], toolId: string, label: string, group: WorkspaceHeaderAction["group"]): WorkspaceHeaderAction => ({
      id, label, group, control: browserTools.get(toolId),
    });
    const headerActions: WorkspaceHeaderAction[] = [
      desktopTool("refresh", "refresh", "刷新页面", "workspace"),
      desktopTool("running", "dashboard", "进行中的会话", "workspace"),
      desktopTool("files", "files", "我的文件", "workspace"),
      { id: "terminal", label: "新建终端页签", group: "workspace", control:
        <button type="button" className="file-drawer-toggle" aria-label="新建终端页签" disabled={tabs.length >= 8}
          onClick={addTerminal}><SquareTerminal size={17} aria-hidden="true" /></button> },
      desktopTool("desktop-live", "remote", "远程桌面", "apps"),
      computerManagement,
      desktopTool("calendar", "calendar", "日历", "apps"),
      { id: "model-quotas", label: "模型额度", group: "apps", control: modelQuotasControl },
      desktopTool("install", "install", "安装应用", "apps"),
      desktopTool("appearance", "theme", "皮肤", "settings"),
      { id: "default-home", label: "默认首页", group: "settings", control: browserTools.get("default-home") },
      { id: "shortcuts", label: "快捷链接", group: "settings", control: browserTools.get("shortcuts") },
      { id: "codex-check", label: "检测 Codex", group: "settings", control: browserTools.get("codex-check") },
      { id: "update", label: "检查更新", group: "settings", control: hasUpdateCheck && <UpdateCheckButton className="ui-icon-button" labelled /> },
    ];
    const previewSelection = selectedPage ? null : filePreview;
    const showFileDrawer = !selectedPage && drawerOpen && !desktopFullscreen;
    const files = !desktopFullscreen && (showFileDrawer || previewSelection) ? <FileWorkspaceDrawer
      key={fileTreeScope} treeOpen={showFileDrawer} gateway={fileWorkspaceGateway}
      cwd={cwdHint} selection={previewSelection} revealRequest={fileTreeRevealRequest}
      onSelectPath={path => path ? openFile(path) : setFilePreview(null)}
      onClose={() => setDrawerOpen(false)} onToggleTree={() => setWorkspaceDrawer(!drawerOpen || drawerTab !== "files")}
      tabs={{ active: drawerTab, onChange: setDrawerTab, history: historyPanel }} treeOptions={{
        ready: epoch > 0, cwdSource: sessionDirectory ? "session" : "terminal",
        initialRoot: sessionDirectory ? null : fileTreeRoot, initialFollow: sessionDirectory ? true : fileTreeFollow,
        onTreeStateChange: sessionDirectory ? undefined : (root, following) => { setFileTreeRoot(root); setFileTreeFollow(following); },
      }}
    /> : undefined;
    const panes = <div className="collab-desktop-overlay workspace-browser-pane" hidden={!utilityActive && !selectedPage}>
      <div className={`app-main file-workspace-capable${showFileDrawer ? " file-workspace-open" : ""}${previewSelection ? " file-workspace-preview-open" : ""}`}>
        <div className="app-chat-surface workspace-browser-pane-content" ref={activityTrackRef}>
          {utilityTabs.map(tab => <section className="workspace-browser-tab" data-console-tab={tab.id} key={tab.id}
            hidden={Boolean(selectedPage) || tab.id !== activeTerminalId}>
            <DeferredTabContent active={!tab.kind || tab.id === activeTerminalId}>{renderConsoleTab(tab)}</DeferredTabContent>
          </section>)}
          {selectedPage && <ComputerPagePane key={selectedPage.id} page={selectedPage} reloadKey={pageReloadKey} />}
        </div>
        {utilityActive && !selectedPage && files}
      </div>
    </div>;
    const shortcutId = "workspace-shortcut";
    const workspaceTabs = tabs.map(tab => {
      const Icon = !tab.kind ? SquareTerminal : tab.kind === "bots" ? Bot : tab.kind === "session-dashboard" ? LayoutGrid :
        tab.kind === "collaboration-dashboard" ? UsersRound : tab.kind === "remote-desktop" ? MonitorUp :
          tab.kind === "calendar" ? CalendarDays : tab.kind === "model-quotas" ? PieChart : tab.kind === "flowstudio" ? LayoutGrid : MessagesSquare;
      return { id: tab.id, title: tab.title, icon: <Icon size={16} aria-hidden="true" />,
        closable: tab.kind !== "webapp", reorderable: true, onRename: tab.kind ? undefined : () => renameTerminal(tab) };
    });
    return <div className={`web-root wide-web-workspace${desktopFullscreen ? " is-remote-fullscreen" : ""}`} data-cloud-bot-surface={cloudBotSurface || undefined} style={rootStyle}>
      <style dangerouslySetInnerHTML={{ __html: CONSOLE_CSS }} />
      {consoleDialogs}
      {homeInitialized && <WorkspaceApp browserWorkspace={{
        tabs: selectedPage ? [...workspaceTabs, { id: shortcutId, title: selectedPage.name, icon: <Globe size={16} aria-hidden="true" />,
          closable: true, reorderable: false, onRename: undefined }] : workspaceTabs,
        activeId: selectedPage ? shortcutId : activeTerminalId ?? WEBAPP_TAB.id, assistantId: WEBAPP_TAB.id,
        botsVisible: tabs.some(tab => tab.kind === "bots"), botsActive: !selectedPage && activeTab.kind === "bots",
        dashboardActive: !selectedPage && activeTab.kind === "session-dashboard",
        groupsActive: !selectedPage && activeTab.kind === "collaboration-dashboard",
        group: !selectedPage && activeTab.kind === "collaboration" && activeTab.groupId ? {
          id: activeTab.groupId, discussionId: activeTab.discussionId, revision: collaborationFrameRevisions[activeTab.groupId] ?? 0,
        } : undefined,
        fullscreen: desktopFullscreen, headerActions, headerAccessory, panes, skin: themeId,
        navigationLayout: navigationLayoutLoaded ? navigationLayout : undefined,
        files, treeOpen: showFileDrawer, previewOpen: Boolean(previewSelection && !desktopFullscreen),
        onSelect: id => { if (id !== shortcutId) { setSelectedPage(null); setActiveTerminalId(id); } },
        onClose: id => { if (id === shortcutId) setSelectedPage(null); else closeTerminal(id); },
        onReorder: reorderTabs, onNavigate: navigateWorkspace, onGroupChanged: updateGroupTab,
        onSessionDirectory: onWorkspaceSessionDirectory,
        onOpenArtifact: (path, line) => openWorkspaceArtifact({ path, line, requestId: ++artifactRequestId.current }),
        onToggleFiles: toggleFileDrawer,
      }} />}
    </div>;
  }

  return (
    <div className={`web-root${desktopFullscreen ? " is-remote-fullscreen" : ""}${mobileBotHome ? " is-mobile-bot-home" : ""}${settingsFullscreen ? " is-settings-fullscreen" : ""}`} data-cloud-bot-surface={cloudBotSurface || undefined} style={rootStyle}>
      <style dangerouslySetInnerHTML={{ __html: CONSOLE_CSS }} />
      {consoleDialogs}

      <div className="terminal-tabs" data-cloud-tabs={cloudTabs || undefined}>
        {selectedPage && <div className="computer-page-heading"><button type="button" className="file-drawer-toggle" aria-label="返回电脑会话" title="返回电脑会话" onClick={() => setSelectedPage(null)}><ArrowLeft size={18} /></button><span>{selectedPage.name}</span><a className="file-drawer-toggle" href={selectedPage.url} target="_blank" rel="noopener noreferrer" aria-label="在新页面打开当前页面" title="打开原页面"><ExternalLink size={16} /></a></div>}
        <div className="terminal-tab-group" hidden={Boolean(selectedPage)}>
          <div className="terminal-tab-list" ref={tabBarRef}>
            {tabs.map((tab) => (
              <div key={tab.id} data-terminal-id={tab.id} draggable className={`terminal-tab ${tab.id === activeTerminalId ? "active" : ""}`} onDragStart={()=>{draggedTab.current=tab.id;}} onDragOver={(event)=>event.preventDefault()} onDrop={(event) => { event.preventDefault(); const source = draggedTab.current; draggedTab.current = null; if (source) reorderTabs(source, tab.id); }} onClick={() => {
                if (tab.id === WEBAPP_TAB.id && activeTerminalId === BOTS_TAB.id) requestAgentsEntry();
                else setActiveTerminalId(tab.id);
              }} onDoubleClick={() => { if (!tab.kind) renameTerminal(tab); }}>
                {cloudTabs && (tab.kind === "bots" ? <Bot className="cloud-tab-icon" size={16} aria-hidden="true" /> : tab.kind === "webapp" ? <MessagesSquare className="cloud-tab-icon" size={16} aria-hidden="true" /> : null)}
                <span>{phoneUi && tab.kind === "webapp" ? "Agents" : tab.title}</span>{tab.kind !== "webapp" && !(phoneUi && tab.kind === "bots") && <button tabIndex={-1} onClick={(event) => { event.stopPropagation(); closeTerminal(tab.id); }}>×</button>}
              </div>
            ))}
          </div>
          <button type="button" className="terminal-add" aria-label="新建终端页签" title="新建终端页签"
            disabled={tabs.length >= 8} onClick={addTerminal}><Plus size={16} aria-hidden="true" /></button>
        </div>
        <div className="terminal-connection">
          {consoleToolbar}
        </div>
      </div>

      {/* workspace: terminal first in DOM = fullscreen by default */}
      <main
        className={`workspace ${drawerOpen ? "show-tree" : ""} ${previewPath ? "has-preview" : ""}`}
        hidden={Boolean(selectedPage)}
        style={S.workspace}
      >
        {/* terminal — always mounted, always the base layer */}
        <section
          className="term-col"
          style={S.termCol}
          onPointerDownCapture={(event)=>{if(event.pointerType!=="touch"||!isTerminalScreen(event.target))return;resetSwipe();swipeStart.current={x:event.clientX,y:event.clientY,axis:"pending",pointerId:event.pointerId};}}
          onPointerMoveCapture={(event)=>{const start=swipeStart.current;if(!start||event.pointerId!==start.pointerId||event.pointerType!=="touch")return;const dx=event.clientX-start.x,dy=event.clientY-start.y;if(start.axis==="pending"){if(Math.max(Math.abs(dx),Math.abs(dy))<=8)return;if(Math.abs(dy)>=Math.abs(dx)*1.2){swipeStart.current=null;return;}start.axis="horizontal";setSwiping(true);const settle=(e:PointerEvent)=>{window.removeEventListener("pointerup",settle);window.removeEventListener("pointercancel",settle);if(swipeStart.current===start)resetSwipe();};window.addEventListener("pointerup",settle);window.addEventListener("pointercancel",settle);}if(start.axis!=="horizontal")return;event.preventDefault();setSwipeDelta(dx);}}
          onPointerUpCapture={(event)=>{const start=swipeStart.current;if(!start||event.pointerId!==start.pointerId)return;const dx=event.clientX-start.x;if(start.axis==="horizontal"&&Math.abs(dx)>=64)handleTabSwipeEnd(dx);else resetSwipe();}}
          onPointerCancelCapture={resetSwipe}
        >
          <div ref={activityTrackRef} className="terminal-track" style={{transform:`translate3d(calc(${-activeIndex*100}% + ${swipeDelta}px),0,0)`,transition:swiping?"none":"transform 260ms cubic-bezier(.22,.8,.32,1)"}}>
          {tabs.map((tab) => (
            <div className="terminal-slide" data-console-tab={tab.id} key={tab.id} style={{ position: "relative" }}>
              <DeferredTabContent active={tab.kind === "webapp" || !tab.kind || tab.id === activeTerminalId}>
                {renderConsoleTab(tab)}
              </DeferredTabContent>
            </div>
          ))}
          </div>
        </section>

        {/* file tree — right sidebar on desktop / right drawer on phone.
            Mounted only when opened so it never steals layout space. */}
        {drawerOpen && <div className="drawer-mask" onClick={() => setDrawerOpen(false)} />}
        <aside className={`tree-col ${drawerOpen ? "tree-col-open" : ""}`} style={S.treeCol}>
          <div className="tree-head" style={S.treeHead}>
            <button className={drawerTab==="files"?"drawer-tab-active":""} onClick={()=>setDrawerTab("files")}>文件</button>
            <button className={drawerTab==="history"?"drawer-tab-active":""} onClick={()=>setDrawerTab("history")}>历史</button>
            <span className="tree-cwd" style={S.treeCwd}>{cwdHint ?? ""}</span>
            <button
              style={{ ...S.iconBtn, marginLeft: "auto", flexShrink: 0 }}
              onClick={() => setDrawerOpen(false)}
              aria-label="close drawer"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
          {drawerTab==="files" ? (!sessionDirectory || drawerOpen) && <FileTree
            key={fileTreeScope}
            ready={epoch > 0}
            followCwd={true}
            cwd={cwdHint}
            cwdSource={sessionDirectory ? "session" : "terminal"}
            gateway={fileWorkspaceGateway}
            onOpenFile={openFile}
            selectedPath={previewPath ?? fileTreeRevealRequest?.path ?? null}
            initialRoot={sessionDirectory ? null : fileTreeRoot}
            initialFollow={sessionDirectory ? true : fileTreeFollow}
            revealRequest={fileTreeRevealRequest}
            onTreeStateChange={sessionDirectory ? undefined : (root, following) => {
              setFileTreeRoot(root);
              setFileTreeFollow(following);
            }}
          /> : historyPanel}
          <div className="tree-foot" style={S.treeFoot}>
            <span style={S.treeFootDot} />
            <span>实时同步</span>
          </div>
        </aside>

        {/* preview — third column when a file is tapped */}
        {filePreview && (
          <section className="preview-col" style={S.previewCol}>
            <FilePreview selection={filePreview} gateway={fileWorkspaceGateway} onClose={() => setFilePreview(null)} />
          </section>
        )}
      </main>
      {selectedPage && <ComputerPagePane key={selectedPage.id} page={selectedPage} reloadKey={pageReloadKey} />}

    </div>
  );
}


const S: Record<string, React.CSSProperties> = {
  root: {
    height: "100dvh",
    display: "flex",
    flexDirection: "column",
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif',
    overflow: "hidden",
  },
  topbar: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    padding: "calc(env(safe-area-inset-top) + 7px) 12px 7px",
    borderBottom: "1px solid #1c1c24",
    fontSize: 13,
    flexShrink: 0,
  },
  cwdHint: {
    fontSize: 11,
    color: "#667",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    direction: "rtl" as const, // keep tail visible
    textAlign: "left" as const,
  },
  iconBtn: {
    minWidth: 28,
    height: 28,
    borderRadius: 7,
    border: "1px solid var(--ui-tabbar-border, #303442)",
    background: "var(--ui-tab-bg, #202029)",
    color: "var(--ui-tab-text, #aaaab8)",
    fontSize: 13,
  },
  workspace: {
    flex: 1,
    minHeight: 0,
    display: "grid",
    position: "relative",
  },
  treeCol: {
    background: "var(--ui-tree-bg, #121218)",
    minHeight: 0,
    flexDirection: "column",
  },
  treeHead: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "10px 12px 4px",
    fontSize: 11,
    textTransform: "uppercase" as const,
    letterSpacing: 1,
    color: "#778",
    flexShrink: 0,
  },
  treeCwd: {
    fontSize: 10,
    color: "#556",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    maxWidth: 150,
    textTransform: "none" as const,
    letterSpacing: 0,
  },
  treeFoot: {
    display: "flex",
    alignItems: "center",
    gap: 7,
    minHeight: 31,
    padding: "6px 11px calc(env(safe-area-inset-bottom) + 6px)",
    borderTop: "1px solid var(--ui-tabbar-border, #282832)",
    boxShadow: "0 -5px 16px rgba(0,0,0,.22)",
    background: "var(--ui-tab-bg, #15151c)",
    color: "var(--ui-connection-text, #777789)",
    fontSize: 10.5,
    flexShrink: 0,
  },
  treeFootDot: {
    width: 6,
    height: 6,
    borderRadius: 99,
    background: "var(--ui-success, #9ece6a)",
    boxShadow: "0 0 0 2px color-mix(in srgb, var(--ui-success, #9ece6a) 12%, transparent)",
    flexShrink: 0,
  },
  termCol: {
    minWidth: 0,
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    background: "var(--ui-console-content-bg, var(--ui-term-col-bg, #101014))",
    gridColumn: 1,
    overflow: "hidden",
  },
  previewCol: { minWidth: 0, minHeight: 0 },
  logoutBtn: { height: 24, padding: "0 8px", border: "1px solid var(--ui-muted-border, #2d303a)", borderRadius: 6, background: "var(--ui-muted-surface, #171920)", color: "var(--ui-muted-text, #8c909f)", fontSize: 10.5 },
};
