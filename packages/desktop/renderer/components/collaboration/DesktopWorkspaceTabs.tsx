import { Bot, LayoutDashboard, MessagesSquare, UsersRound, X } from "lucide-react";
import type { CollaborationGroup } from "@agent/core/domain/collaboration/types";
import AgentBrandIcon from "../AgentBrandIcon";
import { UpdateCheckButton } from "../UpdateNotice";
import "./collaboration.css";

interface DesktopWorkspaceTabsProps {
  desktopAppearance: boolean;
  groups: CollaborationGroup[];
  dashboardVisible: boolean;
  sessionDashboardVisible?: boolean;
  botsVisible?: boolean;
  activeId: string;
  onActionsTarget?: (element: HTMLDivElement | null) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

export default function DesktopWorkspaceTabs({ desktopAppearance, groups, dashboardVisible, sessionDashboardVisible, botsVisible, activeId, onActionsTarget, onSelect, onClose }: DesktopWorkspaceTabsProps) {
  const tabs = [
    { id: "assistant", name: "智能助手", icon: MessagesSquare, closable: false },
    ...(botsVisible ? [{ id: "bots", name: "我的 Bot", icon: Bot, closable: true }] : []),
    ...(sessionDashboardVisible ? [{ id: "sessions", name: "Dashboard", icon: LayoutDashboard, closable: true }] : []),
    ...(dashboardVisible ? [{ id: "dashboard", name: "群聊列表", icon: UsersRound, closable: true }] : []),
    ...groups.map(group => ({ id: group.id, name: group.name, icon: MessagesSquare, closable: true })),
  ];
  const tabButtons = tabs.map(tab => <div key={tab.id} className={`collab-desktop-tab${activeId === tab.id ? " is-active" : ""}`}>
      <button type="button" className={desktopAppearance ? "collab-desktop-tab-select" : undefined}
        aria-current={activeId === tab.id ? "page" : undefined} onClick={() => onSelect(tab.id)}>
        {desktopAppearance ? <><tab.icon size={16} aria-hidden="true" /><span>{tab.name}</span></> : tab.name}
      </button>
      {tab.closable && <button type="button" className="collab-desktop-tab-close" aria-label={`关闭${tab.name}`} title={`关闭${tab.name}页签`} onClick={() => onClose(tab.id)}><X size={13} aria-hidden="true" /></button>}
  </div>);
  return <nav className={desktopAppearance ? "collab-desktop-tabs collab-desktop-tabs--unified" : "collab-desktop-tabs"} aria-label="工作页签">
    {desktopAppearance && <div className="collab-desktop-brand">
      <span className="sidebar-brand-mark" aria-hidden="true"><AgentBrandIcon agentType="customer-agent" size={16} /></span>
      <span>AgentRoam</span>
    </div>}
    {desktopAppearance ? <div className="collab-desktop-tab-list">{tabButtons}</div> : tabButtons}
    <div className="collab-desktop-tabs-drag-space" aria-hidden="true" />
    {desktopAppearance && onActionsTarget ? <div className="collab-desktop-tab-actions" ref={onActionsTarget} />
      : activeId !== "assistant" && <UpdateCheckButton iconOnly className="ui-icon-button" />}
  </nav>;
}
