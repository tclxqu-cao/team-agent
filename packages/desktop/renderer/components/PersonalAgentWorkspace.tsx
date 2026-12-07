import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, MessagesSquare, PanelLeftOpen, Plus, Search, Settings2, X } from "lucide-react";
import { postDashboardIntent } from "../lib/dashboard-navigation-delivery";
import { resolveDashboardSession } from "../lib/dashboard-session-navigation";
import type { SessionHistorySeed } from "../lib/session-history";
import { createAgentStore, type ChatMessage } from "../stores/agentStore";
import { useUIStore } from "../stores/uiStore";
import type { MonitoredSession } from "../../../core/src/domain/supervision/types";
import type { UnifiedSessionSummary } from "../../../shared/src/contracts/agent-api";
import { postWebArtifactOpen } from "../../../shared/src/browser/artifact-links";
import type { PersonalAgentBot, PersonalAgentDirectory } from "../../../shared/src/contracts/personal-agent";
import { MOBILE_BOT_HOME, MOBILE_BOT_MORE, MOBILE_BOT_SETTINGS, type MobileBotHome } from "../../../shared/src/console/mobile-bot-home";
import ChatView from "./ChatView";
import DesktopSessionPreviewBridge from "./DesktopSessionPreviewBridge";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import PersonalAgentPanel, { type PersonalAgentPanelView } from "./PersonalAgentPanel";
import BotGlobalSettings from "./BotGlobalSettings";
import SessionCompletionTracker from "./SessionCompletionTracker";
import SessionLoading from "./SessionLoading";
import "../styles/personal-agent.css";

type Selection = { botId: string; session: UnifiedSessionSummary; initialHistory: SessionHistorySeed };
type ToolCall = NonNullable<ChatMessage["toolCalls"]>[number];

function dispatchReceipt(tool: ToolCall): { id: string; projectId: string } | null {
  if (tool.name !== "personal_agent_dispatch" || tool.isError || !tool.result) return null;
  try {
    const receipt = JSON.parse(tool.result);
    if (typeof receipt?.id !== "string" || typeof receipt.projectId !== "string" || !receipt.sessionId
      || !["queued", "running", "waiting_for_human", "completed"].includes(receipt.status)) return null;
    return receipt;
  } catch {
    return null;
  }
}

interface WorkspaceProps {
  onOpenExecution?: (session: MonitoredSession) => void;
  onOpenArtifact?: (path: string) => void;
  fileWorkspace?: ReactNode;
  visible?: boolean;
}

export default function PersonalAgentWorkspace(props: WorkspaceProps) {
  const transport = typeof window !== "undefined" ? window.sharedServiceApi?.terminalSocket : undefined;
  if (transport && !window.browserLiveApi) {
    return <DesktopSessionPreviewBridge transport={transport}><PersonalAgentWorkspaceContent {...props} /></DesktopSessionPreviewBridge>;
  }
  return <PersonalAgentWorkspaceContent {...props} />;
}

function PersonalAgentWorkspaceContent({ onOpenExecution, onOpenArtifact, fileWorkspace, visible = true }: WorkspaceProps) {
  const skin = useUIStore(state => state.skin);
  const layout = useUIStore(state => state.layout);
  useEffect(() => { document.documentElement.dataset.skin = skin; }, [skin]);
  const [agentStore] = useState(() => createAgentStore());
  const [directory, setDirectory] = useState<PersonalAgentDirectory>();
  const [current, setCurrent] = useState<Selection>();
  const [opening, setOpening] = useState(false);
  const [filter, setFilter] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mobileHome, setMobileHome] = useState<MobileBotHome | null>(null);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [panel, setPanel] = useState<PersonalAgentPanelView>();
  const [globalSettingsOpen, setGlobalSettingsOpen] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const openRequest = useRef<AbortController | null>(null);
  const sidebarId = useId();
  const railId = useId();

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

  const openChat = useCallback(async (botId: string, target?: MonitoredSession) => {
    openRequest.current?.abort();
    const controller = new AbortController();
    openRequest.current = controller;
    setError("");
    setOpening(true);
    try {
      const sessionTarget = target ?? await window.agentApi.openPersonalAgent(botId);
      const { session, initialHistory } = await resolveDashboardSession(window.agentApi, sessionTarget, controller.signal);
      if (!controller.signal.aborted) setCurrent({ botId, session, initialHistory });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法打开 Bot 会话");
    } finally {
      if (!controller.signal.aborted) setOpening(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void window.agentApi.listPersonalAgents({ signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setDirectory(result);
      if (result.bots[0]) void openChat(result.bots[0].id);
      else setDrawerOpen(true);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法加载 Bot 列表");
    });
    return () => { controller.abort(); openRequest.current?.abort(); };
  }, [openChat, revision]);

  function openPanelSession(session: MonitoredSession, botId?: string) {
    setPanel(undefined);
    if (botId) {
      setDrawerOpen(false);
      void openChat(botId, session);
    } else if (onOpenExecution) onOpenExecution(session);
    else postDashboardIntent({ kind: "session", session });
  }

  function saveBot(bot: PersonalAgentBot, created: boolean) {
    setDirectory(existing => existing && ({
      ...existing, bots: created ? [...existing.bots, bot] : existing.bots.map(item => item.id === bot.id ? bot : item),
    }));
    if (created) {
      setPanel(undefined);
      setDrawerOpen(false);
      setFilter("");
      void openChat(bot.id);
    } else {
      setCurrent(selection => selection?.session.id === bot.mainSessionId
        ? { ...selection, session: { ...selection.session, title: bot.name } } : selection);
    }
  }

  const bots = directory?.bots.filter(bot => bot.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const activeBot = directory?.bots.find(bot => bot.id === current?.botId);
  function renderDispatch(tool: ToolCall) {
    const receipt = dispatchReceipt(tool);
    const project = directory?.projects.find(item => item.id === receipt?.projectId);
    if (current && receipt) return <button key={tool.id} type="button" className="personal-agent-dispatch-notice"
      aria-haspopup="dialog" onClick={() => setPanel({ kind: "receipts", sessionId: current.session.id, jobId: receipt.id })}>
      已发消息给 <PersonalAgentAvatar botId={receipt.projectId} /><span>{project?.name ?? receipt.projectId}</span><ChevronRight size={13} aria-hidden="true" />
    </button>;
    const { agentName, subSessionId } = tool.arguments;
    return tool.name === "dispatch_agent" && typeof subSessionId === "string" && typeof agentName === "string" && agentName.trim()
      ? <div key={tool.id} className="personal-agent-dispatch-notice">已发消息给 <PersonalAgentAvatar botId={agentName} /><span>{agentName}</span></div>
      : null;
  }
  const botHeader = mobileHome && (activeBot ? <button type="button" className="personal-agent-bot-pill"
    aria-label={`编辑 ${activeBot.name}`} aria-haspopup="dialog" onClick={() => setPanel({ kind: "settings", botId: activeBot.id })}>
    <PersonalAgentAvatar src={activeBot.avatarDataUrl} botId={activeBot.id} /><span>{activeBot.name}</span><ChevronDown size={15} aria-hidden="true" />
  </button> : <span className="personal-agent-bot-pill">我的 Bot</span>);
  const openListButton = <button className="ui-icon-button personal-agent-workspace-menu" type="button" aria-label="打开 Bot 列表"
    aria-controls={sidebarId} aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}>
    <PanelLeftOpen size={17} aria-hidden="true" />
  </button>;

  return <section className={`personal-agent-workspace layout-${layout}${mobileHome ? ` personal-agent-workspace--mobile${railCollapsed ? " is-rail-collapsed" : ""}` : ""}`} aria-label="我的 Bot">
    <SessionCompletionTracker viewedSessionId={visible && !opening ? current?.session.id ?? null : null} />
    {!mobileHome && drawerOpen && <button type="button" className="personal-agent-workspace-scrim" aria-label="收起 Bot 列表" onClick={() => setDrawerOpen(false)} />}
    {mobileHome ? <aside className="personal-agent-mobile-rail" aria-label="Bot 栏">
      <button type="button" className="personal-agent-mobile-rail-toggle" aria-controls={railId} aria-expanded={!railCollapsed}
        aria-label={railCollapsed ? "展开 Bot 栏" : "收起 Bot 栏"} onClick={() => setRailCollapsed(value => !value)}>
        {railCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronLeft size={14} aria-hidden="true" />}
      </button>
      <div id={railId} className="personal-agent-mobile-rail-content" aria-hidden={railCollapsed || undefined}>
        <div className="personal-agent-mobile-bots">
          {directory?.bots.map(bot => <button key={bot.id} type="button" aria-label={bot.name} title={bot.name}
            aria-current={current?.botId === bot.id ? "true" : undefined} onClick={() => { if (opening || bot.id !== current?.botId) void openChat(bot.id); }}>
            <PersonalAgentAvatar src={bot.avatarDataUrl} botId={bot.id} />
          </button>)}
        </div>
        <button type="button" className="personal-agent-mobile-computer" aria-label={mobileHome.activeNodeName ? `更多 · ${mobileHome.activeNodeName}` : "更多"} aria-haspopup="dialog" onClick={event => {
          const { right, top, height } = event.currentTarget.getBoundingClientRect();
          window.parent.postMessage({ type: MOBILE_BOT_MORE, right, centerY: top + height / 2 }, location.origin);
        }}>
          <span style={{ background: mobileHome.accent, color: mobileHome.accentText }}>{mobileHome.username.trim()[0]?.toUpperCase() || "?"}</span>
          <i data-connected={mobileHome.connected} aria-hidden="true" />
        </button>
        <button type="button" className="personal-agent-mobile-add" disabled={!directory} aria-label="新建 Bot"
          onClick={() => setPanel({ kind: "settings" })}><Plus size={19} aria-hidden="true" /></button>
      </div>
    </aside> : <aside id={sidebarId} className={`personal-agent-workspace-sidebar${drawerOpen ? " is-open" : ""}`} aria-label="Bot 列表">
      <header className="personal-agent-workspace-header">
        <h2>我的 Bot</h2>
        <button className="ui-icon-button" type="button" disabled={!directory} title="新建 Bot" aria-label="新建 Bot"
          onClick={() => setPanel({ kind: "settings" })}><Plus size={17} aria-hidden="true" /></button>
        <button className="ui-icon-button personal-agent-workspace-menu" type="button" aria-label="关闭 Bot 列表"
          onClick={() => setDrawerOpen(false)}><X size={16} aria-hidden="true" /></button>
      </header>
      <label className="personal-agent-search"><Search size={15} aria-hidden="true" />
        <input aria-label="搜索 Bot" placeholder="搜索 Bot" value={filter} onChange={event => setFilter(event.target.value)} />
      </label>
      <div className="app-sidebar-scroll personal-agent-workspace-list">
        {bots?.length === 0 && <p className="personal-agent-empty">{filter.trim() ? "没有匹配的 Bot。" : "还没有 Bot。"}</p>}
        <ul className="personal-agent-list">
          {bots?.map(bot => <li key={bot.id} className={`sidebar-row personal-agent-list-row${current?.botId === bot.id ? " sidebar-row-active" : ""}`}>
            <button type="button" className="personal-agent-open" aria-current={current?.botId === bot.id ? "true" : undefined}
              onClick={() => { setDrawerOpen(false); void openChat(bot.id); }}>
              <PersonalAgentAvatar src={bot.avatarDataUrl} /><span>{bot.name}</span>
            </button>
            <button type="button" className="ui-icon-button" title="会话列表" aria-label={`查看 ${bot.name} 的会话`}
              onClick={() => setPanel({ kind: "conversations", botId: bot.id })}><MessagesSquare size={16} aria-hidden="true" /></button>
            <button type="button" className="ui-icon-button" title="编辑 Bot" aria-label={`编辑 ${bot.name}`}
              onClick={() => setPanel({ kind: "settings", botId: bot.id })}><Settings2 size={16} aria-hidden="true" /></button>
          </li>)}
        </ul>
      </div>
    </aside>}
    <div className="personal-agent-workspace-chat">
      {current ? <ChatView agentStore={agentStore} selectedSessionId={current.session.id} sessionTitle={current.session.title}
        sessionSummary={current.session} initialSessionHistory={current.initialHistory}
        assistantAvatar={activeBot?.avatarDataUrl ? <PersonalAgentAvatar src={activeBot.avatarDataUrl} /> : undefined}
        personalAgentModel={{ onOpenSettings: () => setGlobalSettingsOpen(true) }}
        sessionDesktopEnabled={visible}
        sessionNavigationPending={opening} onOpenArtifact={onOpenArtifact ?? postWebArtifactOpen}
        chatHeaderLeading={mobileHome ? undefined : openListButton}
        mobileBot={mobileHome ? { header: botHeader, renderDispatch } : undefined}
        onOpenPersonalAgentJobs={() => setPanel({ kind: "receipts", sessionId: current.session.id })} />
      : <div className="chat-top-bar personal-agent-workspace-empty-header">{mobileHome ? botHeader : <>{openListButton}<span>会话</span></>}</div>}
      {opening || (!directory && !error) ? <SessionLoading className="personal-agent-workspace-placeholder" label="正在打开 Bot" /> : null}
      {error && <div className="personal-agent-workspace-error" role="alert">
        <span>{error}</span>
        {!directory && <button className="ui-quiet-button" type="button" onClick={() => setRevision(value => value + 1)}>重试</button>}
      </div>}
    </div>
    {fileWorkspace}
    {visible && panel && <PersonalAgentPanel view={panel} mobileHome={Boolean(mobileHome)}
      onClose={() => setPanel(undefined)} onOpenSession={openPanelSession} onSaveBot={saveBot} />}
    {visible && globalSettingsOpen && <BotGlobalSettings mobileHome={Boolean(mobileHome)} onClose={() => setGlobalSettingsOpen(false)} />}
  </section>;
}
