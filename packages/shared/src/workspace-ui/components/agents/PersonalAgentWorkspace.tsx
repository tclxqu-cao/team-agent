import WorkspaceTabLoading from "../../../console/WorkspaceTabLoading";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Activity, ChevronDown, ChevronLeft, ChevronRight, Files, MessagesSquare, PanelLeftOpen, PanelRight, Plus, Search, Settings2, SlidersHorizontal, SquarePen, Trash2, X } from "lucide-react";
import { postDashboardIntent } from "../../lib/workspaces/dashboard-navigation-delivery";
import { readSessionDashboardIntent } from "../../../browser/session-dashboard-bridge";
import { webWorkspaceHostWindow } from "../../../browser/workspace-window";
import { SESSION_DASHBOARD_NAVIGATE } from "../../../contracts/session-dashboard-navigation";
import { resolveDashboardSession } from "../../lib/workspaces/dashboard-session-navigation";
import { personalAgentDispatchTarget, readPersonalAgentDelegationReceipt, readPersonalAgentDispatchReceipt } from "../../lib/agents/personal-agent-dispatch";
import type { SessionHistorySeed } from "../../lib/session-history/session-history";
import { showBotMainPreview } from "../../stores/sessionPreviewStore";
import { createAgentStore, type ChatMessage } from "../../stores/agentStore";
import { useQuestionClosures } from "../../lib/chat/question-closures";
import { hasPendingSessionQuestion } from "../../lib/workspaces/sidebar-session-status";
import { useSettingsStore } from "../../stores/settingsStore";
import { useUIStore } from "../../stores/uiStore";
import type { MonitoredSession } from "@agent/core/browser";
import type { UnifiedSessionSummary } from "../../../contracts/agent-api";
import { postWebArtifactOpen } from "../../../browser/artifact-links";
import { PERSONAL_AGENT_SESSION_ID, isPersonalAgentSessionId, type PersonalAgentBot, type PersonalAgentConversation, type PersonalAgentConversationPage, type PersonalAgentDirectory } from "../../../contracts/personal-agent";
import { MOBILE_BOT_HOME, MOBILE_BOT_MORE, MOBILE_BOT_SETTINGS, type MobileBotHome } from "../../../console/mobile-bot-home";
import ChatView from "../chat/ChatView";
import SidebarScrollArea from "../sessions/SidebarScrollArea";
import ChatHeaderActions, { type ChatHeaderActionsProps } from "../chat/ChatHeaderActions";
import { buildContextUsageView } from "../chat/ContextUsageBar";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import AgentDispatchNotice from "./AgentDispatchNotice";
import PersonalAgentPanel, { type PersonalAgentPanelView } from "./PersonalAgentPanel";
import BotGlobalSettings from "./BotGlobalSettings";
import AppActionNotice, { type AppActionNoticeValue } from "../notifications/AppActionNotice";
import { useServiceConnected } from "../../lib/session-execution/use-session-activity";
import SessionCompletionTracker from "../session-execution/SessionCompletionTracker";
import SessionLoading from "../sessions/SessionLoading";
import { hasDesktopWorkspaceLayout, useNarrowViewport } from "../../web/webLayout";
import "../../styles/personal-agent.css";

type Selection = { botId: string; session: UnifiedSessionSummary; initialHistory: SessionHistorySeed };
type ToolCall = NonNullable<ChatMessage["toolCalls"]>[number];
type ConversationList = PersonalAgentConversationPage & { botId: string; loading: boolean; error?: string };

interface WorkspaceProps {
  sessionRequest?: { sessionId: string };
  /** 统一会话列表内联模式：不渲染内置 Bot 侧栏，直接打开 botTarget 指定的 Bot 会话 */
  inline?: boolean;
  botTarget?: { botId?: string; sessionId?: string } | null;
  onOpenExecution?: (session: MonitoredSession) => void;
  onOpenArtifact?: (path: string, line?: number) => void;
  fileWorkspace?: ReactNode;
  visible?: boolean;
  workspaceHeaderActions?: ChatHeaderActionsProps;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
}

export default function PersonalAgentWorkspace({ sessionRequest, inline = false, botTarget, onOpenExecution, onOpenArtifact, fileWorkspace, visible = true, workspaceHeaderActions, sidebarCollapsed, onToggleSidebar }: WorkspaceProps) {
  const skin = useUIStore(state => state.skin);
  const layout = useUIStore(state => state.navigationLayout);
  useEffect(() => { document.documentElement.dataset.skin = skin; }, [skin]);
  const serviceConnected = useServiceConnected();
  const [agentStore] = useState(() => createAgentStore());
  const [directory, setDirectory] = useState<PersonalAgentDirectory>();
  const [current, setCurrent] = useState<Selection>();
  const [opening, setOpening] = useState(false);
  const [filter, setFilter] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mobileHome, setMobileHome] = useState<MobileBotHome | null>(null);
  const connected = mobileHome?.connected ?? serviceConnected;
  const desktopLayout = hasDesktopWorkspaceLayout();
  const narrow = useNarrowViewport(900, desktopLayout);
  const desktopBot = !mobileHome && desktopLayout;
  const [inspectorOpen, setInspectorOpen] = useState<boolean>();
  const [inspectorTab, setInspectorTab] = useState<"execution" | "files">("execution");
  const [executionTarget, setExecutionTarget] = useState<HTMLDivElement | null>(null);
  const [filesTarget, setFilesTarget] = useState<HTMLDivElement | null>(null);
  const [selectedDesktopBot, setSelectedDesktopBot] = useState(PERSONAL_AGENT_SESSION_ID);
  const [conversations, setConversations] = useState<ConversationList>();
  const conversationRequest = useRef<AbortController>();
  const initialSessionId = useRef(botTarget?.sessionId ?? sessionRequest?.sessionId ?? (inline ? null : new URLSearchParams(location.search).get("session")));
  const explicitConversation = useRef(isPersonalAgentSessionId(initialSessionId.current) || Boolean(inline && botTarget));
  const selectFirstConversation = useRef<string | undefined>(explicitConversation.current ? undefined : PERSONAL_AGENT_SESSION_ID);
  const [conversationToDelete, setConversationToDelete] = useState<PersonalAgentConversation>();
  const [deletingConversation, setDeletingConversation] = useState(false);
  const [conversationDeleteError, setConversationDeleteError] = useState("");
  const conversationDeleteDialog = useRef<HTMLDialogElement>(null);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [conversationsRevision, setConversationsRevision] = useState(0);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [panel, setPanel] = useState<PersonalAgentPanelView>();
  const [deleteTarget, setDeleteTarget] = useState<PersonalAgentBot>();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const conversationDeleteTitle = useId();
  const [globalSettingsOpen, setGlobalSettingsOpen] = useState(false);
  const [saveNotice, setSaveNotice] = useState<AppActionNoticeValue | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const openRequest = useRef<AbortController | null>(null);
  const sidebarId = useId();
  const railId = useId();
  const inspectorId = useId();
  const inspectorVisible = desktopBot && !fileWorkspace && (inspectorOpen ?? (!narrow && !inline));
  const directoryReady = Boolean(directory);
  const activeBotId = desktopBot ? selectedDesktopBot : current?.botId;
  const activeSessionId = current?.session.id;
  const sessionRunning = agentStore(state => desktopBot && Boolean(activeSessionId && state.runningSessionId === activeSessionId));
  const closedQuestions = useQuestionClosures();
  const waitingForAnswer = agentStore(state => desktopBot && Boolean(activeSessionId
    && hasPendingSessionQuestion(state.messagesBySession[activeSessionId] ?? [], closedQuestions)));
  const usage = agentStore(state => desktopBot && activeSessionId ? state.contextUsageBySession[activeSessionId] : undefined);
  const contextWindow = useSettingsStore(state => state.contextWindow);

  useEffect(() => {
    if (window.parent === window) return;
    function receive(event: MessageEvent) {
      if (event.source !== window.parent || event.origin !== location.origin) return;
      if (event.data?.type === MOBILE_BOT_SETTINGS) {
        setGlobalSettingsOpen(true);
        return;
      }
      if (event.data?.type !== MOBILE_BOT_HOME) return;
      const home = event.data.home;
      if (home === null || (typeof home?.username === "string" && typeof home.connected === "boolean"
        && typeof home.accent === "string" && typeof home.accentText === "string"
        && (home.authMode === undefined || home.authMode === "local" || home.authMode === "cloud")
        && (home.accountId === undefined || typeof home.accountId === "string")
        && (home.activeNodeId === undefined || typeof home.activeNodeId === "string")
        && (home.activeNodeName === undefined || typeof home.activeNodeName === "string"))) setMobileHome(home);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);

  const openChat = useCallback(async (botId?: string, target?: MonitoredSession, sessionId?: string) => {
    openRequest.current?.abort();
    const controller = new AbortController();
    openRequest.current = controller;
    setError("");
    setOpening(true);
    try {
      // Conversation IDs do not encode their owning Bot. Resolve ownership on
      // the server, including for older conversations outside the first page.
      const resolvedBotId = botId ?? (await window.agentApi.getPersonalAgent({ sessionId, signal: controller.signal })).bot.id;
      if (controller.signal.aborted) return;
      const sessionTarget = target ?? await window.agentApi.openPersonalAgent(resolvedBotId, sessionId);
      if (controller.signal.aborted) return;
      if (!isPersonalAgentSessionId(sessionTarget.id) || (sessionId && sessionTarget.id !== sessionId)) {
        throw new Error("Bot 会话身份不匹配，请重试");
      }
      const { session, initialHistory } = await resolveDashboardSession(window.agentApi, sessionTarget, controller.signal);
      if (!controller.signal.aborted) {
        setSelectedDesktopBot(resolvedBotId);
        setCurrent({ botId: resolvedBotId, session, initialHistory });
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法打开 Bot 会话");
    } finally {
      if (!controller.signal.aborted) setOpening(false);
    }
  }, []);

  const openNotificationConversation = useCallback((sessionId: string) => {
    if (!isPersonalAgentSessionId(sessionId)) return;
    explicitConversation.current = true;
    selectFirstConversation.current = undefined;
    conversationRequest.current?.abort();
    setDrawerOpen(false);
    setPanel(undefined);
    setFilter("");
    void openChat(undefined, undefined, sessionId);
  }, [openChat]);

  useEffect(() => {
    if (inline) return;
    const sessionId = sessionRequest?.sessionId ?? initialSessionId.current;
    if (sessionId) openNotificationConversation(sessionId);
  }, [inline, sessionRequest, openNotificationConversation]);

  const inlineTargetKey = inline ? `${botTarget?.botId ?? ""}:${botTarget?.sessionId ?? ""}` : "";
  useEffect(() => {
    if (!inline || !botTarget || (!botTarget.botId && !botTarget.sessionId)) return;
    void openChat(botTarget.botId, undefined, botTarget.sessionId);
    // botTarget is keyed by caller on selection change; avoid re-opening while typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlineTargetKey]);

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const intent = readSessionDashboardIntent(event, location.origin, window.parent !== window ? window.parent : null);
      if (intent?.kind === "bots" && intent.sessionId) openNotificationConversation(intent.sessionId);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [openNotificationConversation]);

  const loadConversations = useCallback(async (botId: string, cursor?: string) => {
    conversationRequest.current?.abort();
    const controller = new AbortController();
    conversationRequest.current = controller;
    setConversations(list => ({
      botId, items: list?.botId === botId ? list.items : [],
      nextCursor: cursor ?? null, loading: true,
    }));
    try {
      const page = await window.agentApi.listPersonalAgentConversations(botId, { cursor, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!Array.isArray(page.items)) throw new Error("当前服务版本需要更新才能加载 Bot 会话。");
      setConversations(list => {
        const previous = cursor && list?.botId === botId ? list.items : [];
        const ids = new Set(previous.map(chat => chat.id));
        return { ...page, botId, loading: false, items: [...previous, ...page.items.filter(chat => !ids.has(chat.id))] };
      });
      if (selectFirstConversation.current === botId && page.items[0]) {
        selectFirstConversation.current = undefined;
        void openChat(botId, undefined, page.items[0].id);
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      setConversations(list => list?.botId === botId ? {
        ...list, loading: false, error: cause instanceof Error ? cause.message : "无法加载 Bot 会话",
      } : list);
    }
  }, [openChat]);

  useEffect(() => {
    if (!visible || !desktopBot || !directoryReady || !activeBotId) return;
    void loadConversations(activeBotId);
    return () => conversationRequest.current?.abort();
  }, [visible, desktopBot, directoryReady, activeBotId, conversationsRevision, loadConversations]);

  function openBot(botId: string) {
    setDrawerOpen(false);
    if (!desktopBot) {
      void openChat(botId);
      return;
    }
    if (botId === activeBotId) return;
    openRequest.current?.abort();
    openRequest.current = new AbortController();
    conversationRequest.current?.abort();
    selectFirstConversation.current = botId;
    setSelectedDesktopBot(botId);
    setCurrent(undefined);
    setError("");
    setOpening(false);
  }

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void window.agentApi.listPersonalAgents({ signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setDirectory(result);
      if (result.bots.length) {
        if (!inline && !desktopBot && !explicitConversation.current) void openChat(PERSONAL_AGENT_SESSION_ID);
      }
      else setDrawerOpen(true);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法加载 Bot 列表");
    });
    return () => { controller.abort(); openRequest.current?.abort(); };
  }, [desktopBot, inline, openChat, revision]);

  useEffect(() => {
    if (!deleteTarget) return;
    const dialog = deleteDialog.current;
    dialog?.showModal?.();
    return () => { if (dialog?.open) dialog.close?.(); };
  }, [deleteTarget]);

  async function removeBot() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      const botId = deleteTarget.id;
      await window.agentApi.deletePersonalAgent(botId);
      setDirectory(data => data && ({ ...data, bots: data.bots.filter(bot => bot.id !== botId) }));
      setPanel(view => view?.botId === botId ? undefined : view);
      setDeleteTarget(undefined);
      if (desktopBot && activeBotId === botId) {
        openBot(PERSONAL_AGENT_SESSION_ID);
      } else if (!desktopBot && (opening || current?.botId === botId)) {
        if (current?.botId === botId) setCurrent(undefined);
        void openChat(current?.botId && current.botId !== botId ? current.botId : PERSONAL_AGENT_SESSION_ID);
      }
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "无法删除 Bot");
    } finally {
      setDeleting(false);
    }
  }

  function requestDelete(bot: PersonalAgentBot) {
    if (bot.id === PERSONAL_AGENT_SESSION_ID) return;
    setDeleteError("");
    setDeleteTarget(bot);
  }

  function openPanelSession(session: MonitoredSession, botId?: string) {
    setPanel(undefined);
    if (botId) {
      setDrawerOpen(false);
      void openChat(botId, session);
    } else if (onOpenExecution) onOpenExecution(session);
    else postDashboardIntent({ kind: "session", session });
  }

  useEffect(() => {
    function receive(event: MessageEvent) {
      if (event.source === webWorkspaceHostWindow() && event.origin === location.origin
          && event.data?.type === "agentroam:cloud-bot-job-failed" && typeof event.data.message === "string") {
        setError(event.data.message);
      }
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);

  function openDispatch(session: MonitoredSession, deviceId?: string) {
    setError("");
    const host = deviceId ? webWorkspaceHostWindow() : null;
    if (deviceId && host) {
      host.postMessage({ type: "agentroam:cloud-bot-job", deviceId, sessionId: session.id }, location.origin);
    } else openPanelSession(session);
  }

  async function createConversation() {
    if (!activeBotId || creatingConversation || opening) return;
    const previousRequest = openRequest.current;
    setCreatingConversation(true);
    setError("");
    try {
      const session = await window.agentApi.newPersonalAgentConversation(activeBotId, "新会话");
      if (openRequest.current === previousRequest && !previousRequest?.signal.aborted) {
        selectFirstConversation.current = undefined;
        openPanelSession(session, activeBotId);
      }
      setConversationsRevision(value => value + 1);
    } catch (cause) {
      if (openRequest.current === previousRequest) setError(cause instanceof Error ? cause.message : "无法新建 Bot 会话");
    } finally {
      setCreatingConversation(false);
    }
  }

  function saveBot(bot: PersonalAgentBot, created: boolean) {
    setDirectory(existing => existing && ({
      ...existing, bots: created ? [...existing.bots, bot] : existing.bots.map(item => item.id === bot.id ? bot : item),
    }));
    if (created) {
      if (!desktopBot) setSaveNotice({ type: "success", message: "Bot 创建成功" });
      setPanel(undefined);
      setDrawerOpen(false);
      setFilter("");
      openBot(bot.id);
    } else {
      setCurrent(selection => selection?.session.id === bot.mainSessionId
        ? { ...selection, session: { ...selection.session, title: bot.name } } : selection);
    }
  }

  async function openForkedBot(session: UnifiedSessionSummary) {
    const from = openRequest.current;
    const latest = await window.agentApi.listPersonalAgents();
    const bot = latest.bots.find(item => item.mainSessionId === session.id);
    if (!bot) throw new Error("未找到分叉后的 Bot");
    setDirectory(latest);
    if (openRequest.current === from) {
      setDrawerOpen(false);
      setFilter("");
      if (desktopBot) {
        selectFirstConversation.current = undefined;
        setSelectedDesktopBot(bot.id);
        setCurrent(undefined);
      }
      void openChat(bot.id, session);
    }
  }

  const bots = directory?.bots.filter(bot => bot.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const activeBot = directory?.bots.find(bot => bot.id === activeBotId);
  const activeBotMatchesSearch = bots?.some(bot => bot.id === activeBotId);
  const conversationList = conversations?.botId === activeBotId ? conversations : undefined;

  useEffect(() => {
    if (!visible || !conversationToDelete) return;
    const dialog = conversationDeleteDialog.current;
    dialog?.showModal?.();
    return () => { if (dialog?.open) dialog.close?.(); };
  }, [visible, conversationToDelete]);

  async function removeConversation() {
    if (!activeBotId || !conversationToDelete || deletingConversation) return;
    const { id } = conversationToDelete;
    const request = openRequest.current;
    setDeletingConversation(true);
    setConversationDeleteError("");
    try {
      await window.agentApi.deletePersonalAgentConversation(activeBotId, id);
      setConversations(list => list?.botId === activeBotId ? { ...list, items: list.items.filter(chat => chat.id !== id) } : list);
      setConversationToDelete(undefined);
      if (activeSessionId === id && openRequest.current === request) {
        setCurrent(undefined);
        const next = conversationList?.items.find(chat => chat.id !== id);
        if (next) void openChat(activeBotId, undefined, next.id);
      }
    } catch (cause) {
      setConversationDeleteError(cause instanceof Error ? cause.message : "无法删除会话");
    } finally {
      setDeletingConversation(false);
    }
  }
  const context = usage && buildContextUsageView(usage, contextWindow);
  function renderDispatch(tool: ToolCall) {
    const delegation = readPersonalAgentDelegationReceipt(tool);
    if (delegation) {
      const target = directory?.bots.find(bot => bot.id === delegation.botId);
      if (!target) return <div key={tool.id} className="personal-agent-dispatch-notice">{delegation.botName}</div>;
      return <AgentDispatchNotice key={tool.id} agentName={target.name} avatarId={target.id} avatarSrc={target.avatarDataUrl}
        onOpen={() => openPanelSession({
          id: delegation.sessionId, title: target.name, agentType: "customer-agent", cwd: "", projectId: "",
        }, target.id)} />;
    }
    const receipt = readPersonalAgentDispatchReceipt(tool);
    if (receipt) {
      const project = directory?.projects.find(item => item.id === receipt.projectId);
      const target = personalAgentDispatchTarget(receipt, project);
      const device = directory?.devices?.find(item => item.id === receipt.deviceId);
      const label = project?.name ?? device?.name ?? "已派发";
      return target && <AgentDispatchNotice key={tool.id} agentName={label} avatarId={receipt.projectId}
        onOpen={() => openDispatch(target, receipt.deviceId)} />;
    }
    const { agentName, subSessionId } = tool.arguments;
    return tool.name === "dispatch_agent" && typeof subSessionId === "string" && typeof agentName === "string" && agentName.trim()
      ? <div key={tool.id} className="personal-agent-dispatch-notice">已发消息给 <PersonalAgentAvatar botId={agentName} /><span>{agentName}</span></div>
      : null;
  }
  const botHeader = mobileHome && (activeBot ? <button type="button" className="personal-agent-bot-pill"
    aria-label={`编辑 ${activeBot.name}`} aria-haspopup="dialog" onClick={() => setPanel({ kind: "settings", botId: activeBot.id })}>
    <PersonalAgentAvatar connected={connected} src={activeBot.avatarDataUrl} botId={activeBot.id} /><span>{activeBot.name}</span><ChevronDown size={15} aria-hidden="true" />
  </button> : <span className="personal-agent-bot-pill">我的 Bot</span>);
  const openListButton = <button className="ui-icon-button personal-agent-workspace-menu" type="button" aria-label="打开 Bot 列表"
    aria-controls={sidebarId} aria-expanded={drawerOpen} onClick={() => {
      setDrawerOpen(true);
      if (desktopBot && narrow) setInspectorOpen(false);
    }}>
    <PanelLeftOpen size={17} aria-hidden="true" />
  </button>;

  const openArtifact = onOpenArtifact ?? ((path: string, line?: number) => postWebArtifactOpen(path, window, { line }));
  const openBotArtifact = (path: string, line?: number) => {
    setInspectorTab("files");
    openArtifact(path, line);
  };
  const cloudSettings = inline && directory?.devices !== undefined;
  const desktopHeaderActions = (desktopBot || cloudSettings) && <div className="personal-agent-chat-actions">
    {activeBot && <button type="button" className="ui-icon-button" aria-label={"编辑 " + activeBot.name} title="当前 Bot 设置"
      onClick={() => setPanel({ kind: "settings", botId: activeBot.id })}><Settings2 size={16} aria-hidden="true" /></button>}
    {cloudSettings && <button type="button" className="ui-icon-button" aria-label="Bot 默认设置" title="Bot 默认设置"
      onClick={() => setGlobalSettingsOpen(true)}><SlidersHorizontal size={16} aria-hidden="true" /></button>}
    {desktopBot && !fileWorkspace && <button type="button" className="ui-icon-button" aria-label="会话详情" title="会话详情"
      aria-controls={inspectorId} aria-expanded={inspectorVisible}
      onClick={() => { setDrawerOpen(false); setInspectorOpen(!inspectorVisible); }}
    ><PanelRight size={17} aria-hidden="true" /></button>}
  </div>;

  const loadingFirstList = desktopBot && directory?.bots.length && (!conversations || conversations.loading);
  if (!error && (!directory || (!current && (loadingFirstList || opening)))) {
    return <WorkspaceTabLoading tab="bots" />;
  }

  return <section className={`personal-agent-workspace layout-${layout}${inline ? " personal-agent-workspace--inline" : ""}${desktopBot ? " personal-agent-workspace--desktop" : ""}${mobileHome ? ` personal-agent-workspace--mobile${railCollapsed ? " is-rail-collapsed" : ""}` : ""}`} aria-label="我的 Bot">
    <SessionCompletionTracker viewedSessionId={visible && !opening ? current?.session.id ?? null : null} />
    {!mobileHome && !inline && drawerOpen && <button type="button" className="personal-agent-workspace-scrim" aria-label="收起 Bot 列表" onClick={() => setDrawerOpen(false)} />}
    {narrow && inspectorVisible && <button type="button" className="personal-agent-workspace-scrim" aria-label="收起会话详情" onClick={() => setInspectorOpen(false)} />}
    {mobileHome ? <aside className="personal-agent-mobile-rail" aria-label="Bot 栏">
      <button type="button" className="personal-agent-mobile-rail-toggle" aria-controls={railId} aria-expanded={!railCollapsed}
        aria-label={railCollapsed ? "展开 Bot 栏" : "收起 Bot 栏"} onClick={() => setRailCollapsed(value => !value)}>
        {railCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronLeft size={14} aria-hidden="true" />}
      </button>
      <div id={railId} className="personal-agent-mobile-rail-content" aria-hidden={railCollapsed || undefined}>
        <div className="personal-agent-mobile-bots">
          {directory?.bots.map(bot => <BotAvatarButton key={bot.id} bot={bot} selected={current?.botId === bot.id} onDelete={requestDelete}
            onOpen={() => { if (opening || bot.id !== current?.botId) void openChat(bot.id); }}>
            <PersonalAgentAvatar connected={connected} src={bot.avatarDataUrl} botId={bot.id} />
          </BotAvatarButton>)}
        </div>
        <button type="button" className="personal-agent-mobile-computer" aria-label={mobileHome.activeNodeName ? `Bot 菜单 · ${mobileHome.activeNodeName}` : "Bot 菜单"} aria-haspopup="dialog" onClick={event => {
          const { right, top, height } = event.currentTarget.getBoundingClientRect();
          window.parent.postMessage({ type: MOBILE_BOT_MORE, right, centerY: top + height / 2 }, location.origin);
        }}>
          <span style={{ background: mobileHome.accent, color: mobileHome.accentText }}>{mobileHome.username.trim()[0]?.toUpperCase() || "?"}</span>
          <i data-connected={mobileHome.connected} aria-hidden="true" />
        </button>
        <button type="button" className="personal-agent-mobile-add" disabled={!directory} aria-label="新建 Bot"
          onClick={() => setPanel({ kind: "settings" })}><Plus size={19} aria-hidden="true" /></button>
      </div>
    </aside> : inline ? null : <aside id={sidebarId} className={`personal-agent-workspace-sidebar${drawerOpen ? " is-open" : ""}`} aria-label="Bot 列表">
      <header className="personal-agent-workspace-header">
        <h2>我的 Bot</h2>
        {desktopBot && activeBot && <button type="button" className="ui-icon-button" aria-label="新建会话" title="新建会话"
          disabled={creatingConversation || opening} onClick={() => void createConversation()}><SquarePen size={16} aria-hidden="true" /></button>}
        <button className="ui-icon-button" type="button" disabled={!directory} title="新建 Bot" aria-label="新建 Bot"
          onClick={() => setPanel({ kind: "settings" })}><Plus size={17} aria-hidden="true" /></button>
        {desktopBot && activeBot && activeBot.id !== PERSONAL_AGENT_SESSION_ID &&
          <button type="button" className="ui-icon-button ui-icon-button--danger"
            aria-label={`删除 Bot「${activeBot.name}」`} title="删除 Bot" onClick={() => requestDelete(activeBot)}>
            <Trash2 size={15} aria-hidden="true" />
          </button>}
        <button className="ui-icon-button personal-agent-workspace-menu" type="button" aria-label="关闭 Bot 列表"
          onClick={() => setDrawerOpen(false)}><X size={16} aria-hidden="true" /></button>
      </header>
      <label className="personal-agent-search"><Search size={15} aria-hidden="true" />
        <input aria-label="搜索 Bot" placeholder="搜索 Bot" value={filter} onChange={event => setFilter(event.target.value)} />
      </label>
      <SidebarScrollArea className="personal-agent-workspace-list">
        {bots?.length === 0 && <p className="personal-agent-empty">{filter.trim() ? "没有匹配的 Bot。" : "还没有 Bot。"}</p>}
        <ul className="personal-agent-list">
          {bots?.filter(bot => !desktopBot || activeBotId !== bot.id).map(bot => <li key={bot.id} className={`sidebar-row personal-agent-list-row${activeBotId === bot.id ? " sidebar-row-active" : ""}`}>
            <BotAvatarButton className="personal-agent-open" bot={bot} selected={activeBotId === bot.id} onDelete={requestDelete}
              onOpen={() => openBot(bot.id)}>
              <PersonalAgentAvatar connected={connected} src={bot.avatarDataUrl} botId={desktopBot ? bot.id : undefined} />
              <span>{bot.name}</span>
            </BotAvatarButton>
            {!desktopBot && <><button type="button" className="ui-icon-button" title="会话列表" aria-label={`查看 ${bot.name} 的会话`}
              onClick={() => setPanel({ kind: "conversations", botId: bot.id })}><MessagesSquare size={16} aria-hidden="true" /></button>
            <button type="button" className="ui-icon-button" title="编辑 Bot" aria-label={`编辑 ${bot.name}`}
              onClick={() => setPanel({ kind: "settings", botId: bot.id })}><Settings2 size={16} aria-hidden="true" /></button></>}
          </li>)}
          {desktopBot && activeBot && activeBotMatchesSearch && conversationList?.items.map(chat => {
            const selected = activeSessionId === chat.id;
            const running = selected && sessionRunning;
            return <li key={chat.id} className={`sidebar-row personal-agent-list-row personal-agent-conversation-row${selected ? " sidebar-row-active" : ""}`}>
              <button type="button" className="personal-agent-open" aria-current={selected ? "true" : undefined}
                title={activeBot.name} onClick={() => {
                  setDrawerOpen(false);
                  if (!selected || opening) void openChat(activeBot.id, undefined, chat.id);
                }}>
                <PersonalAgentAvatar connected={connected} src={activeBot.avatarDataUrl} botId={activeBot.id} />
                <span>{activeBot.name}{selected && (waitingForAnswer || sessionRunning) &&
                  <small className="personal-agent-bot-state" data-waiting={waitingForAnswer}>{waitingForAnswer ? "等待确认" : "正在执行"}</small>}</span>
              </button>
              {conversationList.canDelete !== false && <button type="button" className="ui-icon-button ui-icon-button--danger personal-agent-conversation-delete"
                aria-label={`删除「${activeBot.name}」的会话`} title={running ? "会话正在执行" : "删除会话"}
                disabled={opening || running || conversationList.loading || creatingConversation}
                onClick={() => { setConversationDeleteError(""); setConversationToDelete({ ...chat, title: activeBot.name }); }}>
                <Trash2 size={14} aria-hidden="true" />
              </button>}
            </li>;
          })}
          {desktopBot && activeBot && activeBotMatchesSearch && conversationList
            && !conversationList.loading && !conversationList.error && !conversationList.items.length &&
            <li className="sidebar-row personal-agent-list-row sidebar-row-active">
              <button type="button" className="personal-agent-open" aria-label={`为「${activeBot.name}」新建会话`}
                disabled={creatingConversation || opening} onClick={() => void createConversation()}>
                <PersonalAgentAvatar connected={connected} src={activeBot.avatarDataUrl} botId={activeBot.id} /><span>{activeBot.name}</span>
              </button>
            </li>}
        </ul>
        {desktopBot && activeBot && activeBotMatchesSearch && <>
          {conversationList?.error && <p className="personal-agent-empty" role="status">{conversationList.error}</p>}
          {conversationList && (conversationList.nextCursor || conversationList.error) ? (
            <button className="ui-quiet-button personal-agent-more-conversations" type="button" disabled={conversationList.loading}
              onClick={() => void loadConversations(activeBot.id, conversationList.nextCursor ?? undefined)}>
              {conversationList.loading ? "正在加载…" : conversationList.error ? "重试" : "加载更多"}
            </button>
          ) : !conversationList || conversationList.loading ? (
            <p className="personal-agent-empty" role="status">正在加载会话…</p>
          ) : conversationList.items.length === 0 && <p className="personal-agent-empty">暂无会话</p>}
        </>}
      </SidebarScrollArea>
      {desktopBot && <button type="button" className="personal-agent-defaults" onClick={() => setGlobalSettingsOpen(true)}>
        <Settings2 size={16} aria-hidden="true" /><span>Bot 默认设置</span><ChevronRight size={16} aria-hidden="true" />
      </button>}
    </aside>}
    <div className="personal-agent-workspace-chat">
      {current ? <ChatView agentStore={agentStore} selectedSessionId={current.session.id} sessionTitle={current.session.title}
        sessionSummary={current.session} initialSessionHistory={current.initialHistory}
        onMessageSent={(id, text, messageId) => {
          if (activeBot) showBotMainPreview(activeBot.mainSessionId, id, text, messageId);
        }}
        assistantAvatar={<PersonalAgentAvatar connected={connected} src={activeBot?.avatarDataUrl} botId={current.botId} />}
        personalAgentModel={{
          conversationEngine: activeBot?.conversationEngine,
          onOpenSettings: () => activeBot?.conversationEngine && activeBot.conversationEngine !== "customer-agent"
            ? setPanel({ kind: "settings", botId: current.botId }) : setGlobalSettingsOpen(true),
        }}
        desktopWorkspaceActive={visible}
        sessionDesktopEnabled={visible}
        sessionNavigationPending={opening} onOpenArtifact={desktopBot ? openBotArtifact : openArtifact}
        chatHeaderLeading={mobileHome || inline ? undefined : openListButton}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={onToggleSidebar}
        headerControls={desktopHeaderActions}
        workspaceHeaderActions={workspaceHeaderActions}
        desktopBot={desktopBot ? {
          name: inline ? undefined : activeBot?.name,
          execution: inspectorVisible && inspectorTab === "execution" ? executionTarget : null,
          files: inspectorVisible && inspectorTab === "files" ? filesTarget : null,
          onOpenFiles: openBotArtifact,
          onShowQuestion: () => { if (narrow) setInspectorOpen(false); },
        } : undefined}
        mobileBot={mobileHome ? { header: botHeader } : undefined} renderBotDispatch={renderDispatch} onBotForked={openForkedBot} />
      : <div className="chat-top-bar personal-agent-workspace-empty-header">{mobileHome ? botHeader : <>{!inline && openListButton}<span>{desktopBot ? activeBot?.name ?? "会话" : "会话"}</span>{desktopHeaderActions}</>}</div>}
      {!current && workspaceHeaderActions && <ChatHeaderActions {...workspaceHeaderActions} />}
      {opening && <SessionLoading className="personal-agent-workspace-placeholder" label="正在打开 Bot" />}
      {error && <div className="personal-agent-workspace-error" role="alert">
        <span>{error}</span>
        {!directory && <button className="ui-quiet-button" type="button" onClick={() => setRevision(value => value + 1)}>重试</button>}
      </div>}
    </div>
    {fileWorkspace}
    {inspectorVisible && <aside id={inspectorId} className="personal-agent-inspector" aria-label="会话详情">
      <header className="personal-agent-inspector-header">
        <div className="personal-agent-inspector-tabs" role="group" aria-label="详情视图">
          <button type="button" aria-pressed={inspectorTab === "execution"} onClick={() => setInspectorTab("execution")}><Activity size={16} aria-hidden="true" />执行</button>
          <button type="button" aria-pressed={inspectorTab === "files"} onClick={() => setInspectorTab("files")}><Files size={16} aria-hidden="true" />文件</button>
        </div>
        <button type="button" className="ui-icon-button" aria-label="关闭会话详情" onClick={() => setInspectorOpen(false)}><X size={16} aria-hidden="true" /></button>
      </header>
      <div className="personal-agent-inspector-scroll">
        {inspectorTab === "execution" ? <>
          <h3>本轮执行</h3>
          <div className="personal-agent-inspector-content chat-view--unified-history" ref={setExecutionTarget} />
          <p className="personal-agent-inspector-empty">本轮暂无执行步骤</p>
        </> : <>
          <h3>本轮交付物</h3>
          <div className="personal-agent-inspector-content" ref={setFilesTarget} />
          <p className="personal-agent-inspector-empty">本轮暂无交付物</p>
        </>}
      </div>
      {context && <details className="personal-agent-context">
        <summary>
          <span>上下文占用</span><span>{context.percentLabel}</span><ChevronRight size={14} aria-hidden="true" />
          <meter min={0} max={100} value={context.percent} aria-label="上下文占用" />
        </summary>
        <dl>{context.groups.map(group => <div key={group.key}><dt>{group.label}</dt><dd>{group.tokens.toLocaleString()}</dd></div>)}</dl>
      </details>}
    </aside>}
    {deleteTarget && <dialog ref={deleteDialog} className="personal-agent-panel personal-agent-delete-dialog" aria-label={`删除 ${deleteTarget.name}`}
      open={typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal ? true : undefined}
      onCancel={event => { event.preventDefault(); if (!deleting) setDeleteTarget(undefined); }}>
      <header className="personal-agent-header"><h2>删除「{deleteTarget.name}」？</h2></header>
      {deleteError && <p className="personal-agent-notice" data-error="true" role="alert">{deleteError}</p>}
      <footer className="personal-agent-footer">
        <button type="button" className="ui-quiet-button" autoFocus disabled={deleting} onClick={() => setDeleteTarget(undefined)}>取消</button>
        <button type="button" className="ui-quiet-button personal-agent-delete-action" disabled={deleting} onClick={() => void removeBot()}>
          <Trash2 size={16} aria-hidden="true" />{deleting ? "删除中…" : "删除"}
        </button>
      </footer>
    </dialog>}
    {visible && conversationToDelete && <dialog ref={conversationDeleteDialog}
      className="personal-agent-panel personal-agent-conversation-delete-dialog"
      aria-labelledby={conversationDeleteTitle}
      open={typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal ? true : undefined}
      onCancel={event => { event.preventDefault(); if (!deletingConversation) setConversationToDelete(undefined); }}>
      <div className="personal-agent-conversation-delete-content">
        <span className="personal-agent-conversation-delete-icon" aria-hidden="true"><Trash2 size={20} /></span>
        <h2 id={conversationDeleteTitle}>删除会话「{conversationToDelete.title}」？</h2>
      </div>
      {conversationDeleteError && <p className="personal-agent-notice" data-error="true" role="alert">{conversationDeleteError}</p>}
      <footer className="personal-agent-conversation-delete-actions">
        <button type="button" className="ui-quiet-button" autoFocus disabled={deletingConversation}
          onClick={() => setConversationToDelete(undefined)}>取消</button>
        <button type="button" className="ui-quiet-button personal-agent-conversation-delete-confirm" disabled={deletingConversation}
          onClick={() => void removeConversation()}>
          {deletingConversation ? "删除中…" : "删除会话"}
        </button>
      </footer>
    </dialog>}
    {visible && panel && <PersonalAgentPanel view={panel} mobileHome={Boolean(mobileHome)} availableDevices={directory?.devices}
      onClose={() => setPanel(undefined)} onOpenSession={openPanelSession} onSaveBot={saveBot} />}
    {visible && globalSettingsOpen && <BotGlobalSettings mobileHome={Boolean(mobileHome)}
      onSaved={() => setSaveNotice({ type: "success", message: "保存成功" })}
      onClose={() => setGlobalSettingsOpen(false)} />}
    <AppActionNotice notice={saveNotice} onDismiss={setSaveNotice} />
  </section>;
}

function BotAvatarButton({ bot, selected, onOpen, onDelete, className, children }: {
  bot: PersonalAgentBot; selected: boolean; onOpen: () => void; onDelete: (bot: PersonalAgentBot) => void;
  className?: string; children: ReactNode;
}) {
  const gesture = useRef<{ timer: number; x: number; y: number }>();
  const held = useRef(false);
  const canDelete = bot.id !== PERSONAL_AGENT_SESSION_ID;
  function cancelPress() {
    window.clearTimeout(gesture.current?.timer);
    gesture.current = undefined;
  }
  useEffect(() => () => cancelPress(), []);

  return <button type="button" className={className} data-bot-avatar="" aria-label={bot.name} title={bot.name}
    aria-current={selected ? "true" : undefined}
    onPointerDown={event => {
      if (!canDelete || !event.isPrimary || event.button !== 0) return;
      cancelPress();
      held.current = false;
      gesture.current = { x: event.clientX, y: event.clientY, timer: window.setTimeout(() => {
        gesture.current = undefined;
        held.current = true;
        onDelete(bot);
      }, 500) };
    }}
    onPointerMove={event => {
      const start = gesture.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) cancelPress();
    }}
    onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress}
    onContextMenu={event => {
      event.preventDefault();
      cancelPress();
      if (canDelete) { held.current = true; onDelete(bot); }
    }}
    onClick={event => {
      if (held.current && event.detail !== 0) { held.current = false; return; }
      onOpen();
    }}>{children}</button>;
}
