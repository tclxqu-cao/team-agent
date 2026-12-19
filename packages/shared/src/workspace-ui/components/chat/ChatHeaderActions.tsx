import { lazy, Suspense, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { WebAppHeaderActionsContext } from "../live-view/browser-live-header-context";
import { Bot, Columns2, FolderOpen, Image as ImageIcon, LayoutGrid, Monitor, PieChart, UsersRound } from "lucide-react";
import { isDesktopLiveSetupPending } from "../../lib/live-view/desktop-live-setup";
import { hasDesktopWorkspaceLayout, isWebShell, useNarrowViewport } from "../../web/webLayout";
import type { DesktopLiveStatus } from "../../../contracts/agent-api";
import MobilePairingButton from "../connection/MobilePairingButton";
import DesktopAppActions from "../updates/DesktopAppActions";
import DesktopHeaderActions, { type DesktopHeaderAction } from "../workspaces/DesktopHeaderActions";
import HeaderActionMenu from "../workspaces/HeaderActionMenu";
import { UpdateCheckButton, useUpdateCheck } from "../updates/UpdateNotice";
import { toolbarAnchor } from "../../../console/toolbar-anchor";
import RunningSessionsIcon from "../../../console/RunningSessionsIcon";
import { computerManagementAction, DesktopServiceOrigin } from "../../../web-console/computers/ComputerManagementAction";
import WelcomePortraitDialog from "../../../console/WelcomePortraitDialog";

/**
 * Tracks whether remote authorization still needs user action, so the header
 * monitor action can point back to the authorization dialog after dismissal.
 */
function useDesktopLiveSetupPending(active: boolean): boolean {
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!active) return;
    const api = window.agentApi;
    if (!api?.desktopLiveSetup || !api?.onDesktopLiveStatus) return;
    let mounted = true;
    let info: { supported: boolean; needsSetup: boolean } | null = null;
    let status: DesktopLiveStatus | null = null;
    const evaluate = () => {
      if (mounted && info && status) setPending(isDesktopLiveSetupPending({ ...info, status }));
    };
    const refreshInfo = () => void api.desktopLiveSetup().then((next) => {
      if (!mounted) return;
      info = { supported: next.supported, needsSetup: next.needsSetup };
      evaluate();
    }).catch(() => undefined);
    refreshInfo();
    const unsubscribe = api.onDesktopLiveStatus((next) => {
      status = next;
      // Setup may have completed elsewhere (web page / CLI); refresh the stale
      // needsSetup snapshot once the status reports everything authorized.
      if (info?.needsSetup && next.enabled && next.permissionScreen === "granted" && next.accessibilityTrusted === true) refreshInfo();
      evaluate();
    });
    return () => { mounted = false; unsubscribe(); };
  }, [active]);
  return pending;
}

export interface ChatHeaderActionsProps {
  desktopTarget?: HTMLElement | null;
  sessionActions?: DesktopHeaderAction[];
  browserActions?: DesktopHeaderAction[];
  headerAccessory?: React.ReactNode;
  onOpenBots?: () => void;
  onOpenCalendar?: () => void;
  onOpenModelQuotas?: () => void;
  appearanceOpen: boolean;
  settingsOpen: boolean;
  hideToBackgroundTitle?: string;
  onHideToBackground?: () => void;
  mobileEngineSwitcher?: React.ReactNode;
  onOpenHub?: () => void;
  onOpenCollaborationDashboard?: () => void;
  onOpenSessionDashboard?: () => void;
  onOpenTaskSplit?: () => void;
  onOpenDesktopLive?: () => void;
  desktopLiveOpen?: boolean;
  filesOpen?: boolean;
  onToggleFiles?: () => void;
  onToggleAppearance?: (anchor: DOMRect) => void;
  onOpenSettings?: () => void;
}

const ComputerSwitcher = lazy(() => import("../../../web-console/computers/ComputerSwitcher"));

export default function ChatHeaderActions({
  desktopTarget,
  sessionActions = [],
  browserActions,
  headerAccessory,
  onOpenBots,
  onOpenCalendar,
  onOpenModelQuotas,
  appearanceOpen,
  settingsOpen,
  hideToBackgroundTitle = "隐藏到后台",
  onHideToBackground,
  mobileEngineSwitcher,
  onOpenHub,
  onOpenCollaborationDashboard,
  onOpenSessionDashboard,
  onOpenTaskSplit,
  onOpenDesktopLive,
  desktopLiveOpen = false,
  filesOpen = false,
  onToggleFiles,
  onToggleAppearance,
  onOpenSettings,
}: ChatHeaderActionsProps) {
  const desktopOrigin = useContext(DesktopServiceOrigin);
  const [computersOpen, setComputersOpen] = useState(false);
  const [welcomePortraitOpen, setWelcomePortraitOpen] = useState(false);
  const desktopLivePending = useDesktopLiveSetupPending(Boolean(onOpenDesktopLive));
  const webAppActions = useContext(WebAppHeaderActionsContext);
  const webShell = isWebShell();
  const update = useUpdateCheck();
  const desktopLayout = hasDesktopWorkspaceLayout();
  const phonePortrait = useNarrowViewport(769, webShell && !desktopLayout);
  const label = (text: string) => desktopLayout && <span className="desktop-header-action-label">{text}</span>;
  const welcomePortrait = <button type="button" className="ui-icon-button chat-header-action" title="首页形象" aria-label="首页形象"
    aria-haspopup="dialog" onClick={() => setWelcomePortraitOpen(true)}>
    <ImageIcon size={17} aria-hidden="true" /><span className="desktop-header-action-label">首页形象</span>
  </button>;
  const welcomePortraitDialog = welcomePortraitOpen && createPortal(
    <WelcomePortraitDialog bottomSheet={phonePortrait} onClose={() => setWelcomePortraitOpen(false)} />, document.body,
  );
  const bots = onOpenBots && <button type="button" className="ui-icon-button" title="我的 Bot" aria-label="我的 Bot" onClick={onOpenBots}>
    <Bot size={17} aria-hidden="true" />{label("我的 Bot")}
  </button>;
  const calendar = onOpenCalendar && <DesktopAppActions onOpenCalendar={onOpenCalendar} labelled />;
  const phone = typeof window !== "undefined" && typeof window.sharedServiceApi?.mobilePairing === "function"
    && <MobilePairingButton labelled={!webShell} />;
  const running = onOpenSessionDashboard && <button type="button" onClick={onOpenSessionDashboard} title="进行中的 Agent 会话" aria-label="打开进行中的 Agent 会话" className="ui-icon-button chat-header-action"><RunningSessionsIcon size={17} aria-hidden="true" />{label("进行中的会话")}</button>;
  const split = onOpenTaskSplit && <button type="button" onClick={onOpenTaskSplit} title="任务分屏" aria-label="打开任务分屏" className="ui-icon-button chat-header-action"><Columns2 size={17} aria-hidden="true" />{label("任务分屏")}</button>;
  const groups = onOpenCollaborationDashboard && <button
    type="button"
    onClick={onOpenCollaborationDashboard}
    title="群聊列表"
    aria-label="打开群聊列表"
    className="ui-icon-button chat-header-action chat-header-action--collaboration"
  >
    <UsersRound size={17} aria-hidden="true" />{label("群聊")}
  </button>;
  const live = onOpenDesktopLive && (
    <button
      type="button"
      onClick={onOpenDesktopLive}
      title={desktopLivePending ? "桌面直播与远程控制（待授权）" : "桌面直播与远程控制"}
      aria-label="桌面直播与远程控制"
      aria-expanded={desktopLiveOpen}
      className={`ui-icon-button chat-header-action ${desktopLiveOpen ? "is-active" : ""}`}
      style={{ position: "relative" }}
    >
      <Monitor size={15} aria-hidden="true" />{label("桌面直播")}
      {desktopLivePending && <span
        data-desktop-live-pending=""
        aria-hidden="true"
        style={{
          position: "absolute",
          top: 5,
          right: 5,
          width: 7,
          height: 7,
          borderRadius: "50%",
          background: "var(--warning, #f59e0b)",
          border: "1px solid var(--bg-surface, #fff)",
        }}
      />}
    </button>
  );
  const hub = !webShell && onOpenHub && (
    <button
      type="button"
      onClick={onOpenHub}
      title="AI Hub · 多模型网页对比"
      aria-label="打开 AI Hub"
      className="ui-icon-button chat-header-action chat-header-action--ai-hub"
    >
      <LayoutGrid size={15} aria-hidden="true" />{label("AI Hub")}
    </button>
  );
  const files = onToggleFiles && (
    <button
      type="button"
      onClick={onToggleFiles}
      title="我的文件"
      aria-label="我的文件"
      aria-expanded={filesOpen}
      className={`ui-icon-button chat-header-action chat-header-action--files ${filesOpen ? "is-active" : ""}`}
    >
      <FolderOpen size={15} aria-hidden="true" />{label("文件")}
    </button>
  );
  const background = onHideToBackground && <button
    type="button"
    onClick={onHideToBackground}
    title={hideToBackgroundTitle}
    aria-label="隐藏后台"
    className="ui-icon-button chat-header-action chat-header-action--background"
  >
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="14" rx="2" />
      <path d="m9 11 3 3 3-3M12 7v7M8 21h8" />
    </svg>{label("隐藏到后台")}
  </button>;
  const appearance = onToggleAppearance && <button
    type="button"
    onClick={(event) => onToggleAppearance(toolbarAnchor(event.currentTarget).getBoundingClientRect())}
    title="皮肤与布局"
    aria-label="皮肤与布局"
    aria-expanded={appearanceOpen}
    className={`ui-icon-button chat-header-action chat-header-action--appearance ${appearanceOpen ? "is-active" : ""}`}
  >
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
      <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
      <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
      <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
      <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" />
    </svg>{label("皮肤与布局")}
  </button>;
  const settings = onOpenSettings && <button
    type="button"
    onClick={onOpenSettings}
    title="设置"
    aria-label="设置"
    aria-expanded={settingsOpen}
    className={`ui-icon-button chat-header-action chat-header-action--settings ${settingsOpen ? "is-active" : ""}`}
  >
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg><span className="desktop-header-action-label">设置</span>
  </button>;

  const engine = mobileEngineSwitcher && <div className="chat-header-engine-switcher">{mobileEngineSwitcher}</div>;
  if (!desktopLayout) return <div className="chat-header-actions" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
    {bots}{webAppActions}{phone}{running}{split}{groups}{live}{hub}{files}{engine}
    {background}{appearance}
    {typeof window !== "undefined" && window.parent === window && <HeaderActionMenu>
      <div className="desktop-header-menu__item" data-header-action="settings">{settings}</div>
      <div className="desktop-header-menu__item">{welcomePortrait}</div>
    </HeaderActionMenu>}
    {welcomePortraitDialog}
  </div>;

  const actions: DesktopHeaderAction[] = [
    ...sessionActions,
    { id: "files", label: "文件", group: "workspace", control: files },
    { id: "running", label: "进行中的会话", group: "workspace", control: running },
    { id: "split", label: "任务分屏", group: "workspace", control: split },
    { id: "groups", label: "群聊", group: "workspace", control: groups },
    { id: "hub", label: "AI Hub", group: "workspace", control: hub },
    { id: "bots", label: "我的 Bot", group: "apps", control: bots },
    { id: "calendar", label: "日历", group: "apps", control: calendar },
    { id: "model-quotas", label: "模型额度", group: "apps", control: onOpenModelQuotas &&
      <button type="button" className="ui-icon-button chat-header-action" title="模型额度" aria-label="打开模型额度" onClick={onOpenModelQuotas}>
        <PieChart size={17} aria-hidden="true" />{label("模型额度")}
      </button> },
    { id: "phone", label: "手机连接", group: "apps", control: phone },
    { id: "desktop-live", label: "桌面直播", group: "apps", control: live },
    ...(desktopOrigin ? [computerManagementAction(() => setComputersOpen(true))] : []),
    { id: "appearance", label: "皮肤与布局", group: "settings", control: appearance },
    { id: "welcome-portrait", label: "首页形象", group: "settings", control: welcomePortrait },
    { id: "update", label: "检查更新", group: "settings", control: update && <UpdateCheckButton className="ui-icon-button chat-header-action" labelled /> },
    { id: "settings", label: "设置", group: "settings", control: settings, pinned: false },
    { id: "background", label: "隐藏到后台", group: "settings", control: !browserActions && background },
  ];
  const combinedActions = new Map(actions.map(action => [action.id, action]));
  for (const action of browserActions ?? []) {
    const label = combinedActions.get(action.id)?.label ?? action.label;
    combinedActions.set(action.id, { ...action, label });
  }
  if (browserActions) {
    for (const action of sessionActions) {
      if (action.control) combinedActions.set(action.id, action);
    }
  }
  const desktopActions = <><DesktopHeaderActions actions={[...combinedActions.values()]} engine={engine} inWorkspaceTabs={Boolean(desktopTarget)} />{headerAccessory}</>;
  return <>
    {desktopOrigin && computersOpen && <Suspense fallback={null}>
      <ComputerSwitcher key={desktopOrigin} desktopOrigin={desktopOrigin} connected toolbarPanel="manage"
        request={window.sharedServiceApi.request} openExternal={window.agentApi.openExternal}
        onCloseToolbarPanel={() => setComputersOpen(false)} />
    </Suspense>}
    {desktopTarget === undefined ? desktopActions : desktopTarget && createPortal(desktopActions, desktopTarget)}
    {welcomePortraitDialog}
  </>;
}
