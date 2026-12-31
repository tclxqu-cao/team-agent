import { useContext, useState } from "react";
import { createPortal } from "react-dom";
import { WebAppHeaderActionsContext } from "@agent/remote-desktop/ui/browser-live-header-context";
import { FolderOpen, Image as ImageIcon } from "lucide-react";
import { hasDesktopWorkspaceLayout, isWebShell, useNarrowViewport } from "../../web/webLayout";
import DesktopHeaderActions, { type DesktopHeaderAction } from "../workspaces/DesktopHeaderActions";
import HeaderActionMenu from "../workspaces/HeaderActionMenu";
import { toolbarAnchor } from "../../../console/toolbar-anchor";
import WelcomePortraitDialog from "../../../console/WelcomePortraitDialog";

export interface ChatHeaderActionsProps {
  desktopTarget?: HTMLElement | null;
  sessionActions?: DesktopHeaderAction[];
  headerAccessory?: React.ReactNode;
  onOpenBots?: () => void;
  appearanceOpen: boolean;
  settingsOpen: boolean;
  mobileEngineSwitcher?: React.ReactNode;
  onOpenCollaborationDashboard?: () => void;
  filesOpen?: boolean;
  onOpenFileManager?: () => void;
  onToggleAppearance?: (anchor: DOMRect) => void;
  onOpenSettings?: () => void;
}

export default function ChatHeaderActions({
  desktopTarget,
  sessionActions = [],
  headerAccessory,
  settingsOpen,
  mobileEngineSwitcher,
  filesOpen,
  onOpenFileManager,
  onOpenSettings,
}: ChatHeaderActionsProps) {
  const [welcomePortraitOpen, setWelcomePortraitOpen] = useState(false);
  const webAppActions = useContext(WebAppHeaderActionsContext);
  const webShell = isWebShell();
  const desktopLayout = hasDesktopWorkspaceLayout();
  const phonePortrait = useNarrowViewport(769, webShell && !desktopLayout);
  const welcomePortrait = <button type="button" className="ui-icon-button chat-header-action" title="首页形象" aria-label="首页形象"
    aria-haspopup="dialog" onClick={() => setWelcomePortraitOpen(true)}>
    <ImageIcon size={17} aria-hidden="true" /><span className="desktop-header-action-label">首页形象</span>
  </button>;
  const welcomePortraitDialog = welcomePortraitOpen && createPortal(
    <WelcomePortraitDialog bottomSheet={phonePortrait} onClose={() => setWelcomePortraitOpen(false)} />, document.body,
  );
  const files = onOpenFileManager && (
    <button
      type="button"
      onClick={onOpenFileManager}
      title="打开文件管理"
      aria-label="打开文件管理"
      aria-expanded={filesOpen}
      className={`ui-icon-button chat-header-action chat-header-action--files${filesOpen ? " is-active" : ""}`}
    >
      <FolderOpen size={15} aria-hidden="true" />
    </button>
  );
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
    {webAppActions}{files}{engine}
    {typeof window !== "undefined" && window.parent === window && <HeaderActionMenu>
      <div className="desktop-header-menu__item" data-header-action="settings">{settings}</div>
      <div className="desktop-header-menu__item">{welcomePortrait}</div>
    </HeaderActionMenu>}
    {welcomePortraitDialog}
    {headerAccessory}
  </div>;

  const desktopActions = <>{files}{sessionActions.length ? <DesktopHeaderActions actions={sessionActions} engine={engine} inWorkspaceTabs={Boolean(desktopTarget)} pinsOnly /> : engine}{headerAccessory}</>;
  return <>
    {desktopTarget === undefined ? desktopActions : desktopTarget && createPortal(desktopActions, desktopTarget)}
    {welcomePortraitDialog}
  </>;
}
