import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ListTodo, MessageSquarePlus, Monitor, Plus, SquareTerminal } from "lucide-react";
import type { CatalogSession } from "@agent/core/browser";
import type { AgentApi, RuntimeHealth, UnifiedSessionSummary } from "../../../contracts/agent-api";
import WorkspaceTabLoading from "../../../console/WorkspaceTabLoading";
import { createAgentStore } from "../../stores/agentStore";
import { LATEST_SESSION_HISTORY_PAGE_SIZE } from "../../lib/session-history/session-history";
import { ConversationApiContext } from "../../lib/connection/ConversationApiContext";
import WorkspaceConversation from "./WorkspaceConversation";
import TaskSessionPicker from "./TaskSessionPicker";
import HeaderActionMenu from "./HeaderActionMenu";
import type { DesktopLiveConnection } from "./DesktopRemoteDesktopTab";
import type { WorkspaceDraft } from "./workspace-draft";
import "./workspace-tab-content.css";

const ChatView = lazy(() => import("../chat/ChatView"));
const WorkspaceTerminal = lazy(() => import("../terminal/WorkspaceTerminal"));
const BrowserLivePanel = lazy(() => import("@agent/remote-desktop/ui/BrowserLivePanel"));
const DesktopRemoteDesktopTab = lazy(() => import("./DesktopRemoteDesktopTab"));

const choices = {
  conversation: { label: "新建会话", Icon: MessageSquarePlus },
  terminal: { label: "终端", Icon: SquareTerminal },
  task: { label: "选择任务", Icon: ListTodo },
  "remote-desktop": { label: "远程桌面", Icon: Monitor },
} as const;

export type WorkspaceTabChoice = keyof typeof choices;
export interface LocalWorkspaceTab {
  id: string;
  kind: WorkspaceTabChoice;
  draft: WorkspaceDraft;
  deviceName?: string;
  session?: UnifiedSessionSummary;
  server?: { accountId: string; api: AgentApi; title: string; sessionId?: string; botId?: string };
}

export function workspaceTabTitle(tab: LocalWorkspaceTab) {
  return tab.session?.title || tab.server?.title || (tab.kind === "remote-desktop" && tab.deviceName ? `远程桌面 · ${tab.deviceName}` : choices[tab.kind].label);
}

export function WorkspaceTabAddMenu({ web, onChoose }: { web: boolean; onChoose(kind: WorkspaceTabChoice): void }) {
  return <div className="workspace-tab-add">
    <HeaderActionMenu label="新建会话页签" panelLabel="其他页签" icon={<Plus size={17} aria-hidden="true" />}
      onPrimaryAction={() => onChoose("conversation")} aboveWorkspace focusOnOpen panelClassName="workspace-tab-add-menu">
      <div className="workspace-tab-choices">
        {(Object.keys(choices) as WorkspaceTabChoice[]).filter(kind => kind !== "conversation" && (web || kind !== "remote-desktop")).map(kind => {
          const { Icon, label } = choices[kind];
          return <div className="desktop-header-menu__item" key={kind}>
            <button type="button" onClick={() => onChoose(kind)}><Icon size={16} aria-hidden="true" /><span>{label}</span></button>
          </div>;
        })}
      </div>
    </HeaderActionMenu>
  </div>;
}

interface Props {
  tab: LocalWorkspaceTab;
  active: boolean;
  focused: boolean;
  health: RuntimeHealth[];
  openIds: ReadonlySet<string>;
  desktopLiveConnection?: DesktopLiveConnection;
  headerTarget?: HTMLElement | null;
  conversationHeader?: Pick<import("../chat/ChatView").ChatViewProps,
    "conversationHeaderTargets" | "showSessionTitleActions" | "sidebarCollapsed" | "onToggleSidebar" | "workspaceHeaderActions">;
  onChange(tab: LocalWorkspaceTab): void;
  onTask?(session: CatalogSession): void;
  onClose(): void;
}

export default function WorkspaceTabContent({ tab, active, focused, health, openIds, desktopLiveConnection, headerTarget, conversationHeader, onChange, onTask, onClose }: Props) {
  const [store] = useState(createAgentStore);
  const [error, setError] = useState("");
  const [serverSession, setServerSession] = useState<UnifiedSessionSummary>();
  const [retry, setRetry] = useState(0);
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);
  const server = tab.server;
  const session = tab.session ?? serverSession;
  useEffect(() => {
    if (!server?.sessionId || tab.session) return;
    const controller = new AbortController();
    setError("");
    void (async () => {
      const id = server.botId ? (await server.api.openPersonalAgent(server.botId, server.sessionId)).id : server.sessionId!;
      if (controller.signal.aborted) return;
      const detail = await server.api.getSession(id, { limit: LATEST_SESSION_HISTORY_PAGE_SIZE, view: "core" }, { signal: controller.signal }) as UnifiedSessionSummary;
      if (controller.signal.aborted) return;
      if (detail?.id !== id) throw new Error("服务器会话不存在");
      setServerSession(detail);
    })().catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法打开服务器会话");
    });
    return () => controller.abort();
  }, [server, tab.session, retry]);

  const chooseSession = async (id: string, receipt?: UnifiedSessionSummary) => {
    const request = ++version.current;
    setError("");
    try {
      const session = receipt ?? await (server?.api ?? window.agentApi).getSession(id, { limit: LATEST_SESSION_HISTORY_PAGE_SIZE, view: "core" }) as UnifiedSessionSummary;
      if (request === version.current) onChange({ ...tab, kind: "conversation", session });
    } catch {
      if (request === version.current) setError("无法打开会话，请重试");
    }
  };

  if (tab.kind === "task") {
    return active && onTask ? <TaskSessionPicker openIds={openIds} onChoose={onTask} onClose={onClose} /> : null;
  }
  if (server?.sessionId && !session) return error
    ? <div className="workspace-conversation-error" role="alert"><span>{error}</span><button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></div>
    : <WorkspaceTabLoading tab="webapp" />;
  const loadingTab = tab.kind === "conversation" ? "webapp" : tab.kind;
  return <Suspense fallback={<WorkspaceTabLoading tab={loadingTab} />}>
    {tab.kind === "terminal" ? <WorkspaceTerminal terminalId={`t-tab-${tab.id}`} title="终端" cwd={tab.draft.cwd || undefined} active={active} focused={focused} onExit={onClose} />
      : tab.kind === "remote-desktop" ? (desktopLiveConnection
        ? <DesktopRemoteDesktopTab {...desktopLiveConnection} active={active} onClose={onClose} />
        : <BrowserLivePanel remoteApi={window.browserLiveApi} open active={active} embedded desktopOnly showPlayoutExperiment onClose={onClose} />)
      : <ConversationApiContext.Provider value={server?.api}>
        {error && <p className="workspace-conversation-error" role="alert">{error}</p>}<WorkspaceConversation draft={session || server ? undefined : tab.draft} onDraftChange={draft => onChange({ ...tab, draft })}>
          <ChatView agentStore={store} isolatedConversation
            {...conversationHeader}
            sessionDesktopEnabled={!server} serverConversation={Boolean(server)}
            workspaceHeaderActions={server ? undefined : conversationHeader?.workspaceHeaderActions}
            desktopWorkspaceActive={focused} desktopHeaderTarget={focused ? headerTarget : null}
            activeAgentType={session?.agentType ?? tab.draft.agentType}
            selectedSessionId={session?.id ?? null} selectedProjectId={session?.projectId ?? tab.draft.projectId}
            sessionSummary={session} sessionTitle={session?.title ?? tab.server?.title ?? "新建会话"}
            workspacePath={session?.cwd ?? tab.draft.cwd} runtimeHealth={server ? undefined : health}
            focusComposerNonce={focused && !session ? 1 : undefined}
            sessionCreationPending={!session && !server && !tab.draft.projectId}
            onSessionCreated={chooseSession} onSelectSession={chooseSession}
            onParallelSessionSelected={receipt => { void chooseSession(receipt.id, receipt); }} />
        </WorkspaceConversation>
      </ConversationApiContext.Provider>}
  </Suspense>;
}
