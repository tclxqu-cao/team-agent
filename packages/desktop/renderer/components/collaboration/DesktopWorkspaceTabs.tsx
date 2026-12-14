import { Bot, LayoutDashboard, MessagesSquare, UsersRound } from "lucide-react";
import type { CollaborationGroup } from "@agent/core/domain/collaboration/types";
import AgentBrandIcon from "../AgentBrandIcon";
import { UpdateCheckButton } from "../UpdateNotice";
import WorkspaceTabs, { type WorkspaceTabBarProps } from "../../../../shared/src/workspace/WorkspaceTabs";
import "./collaboration.css";

interface DesktopWorkspaceTabsProps {
  desktopAppearance: boolean;
  groups: CollaborationGroup[];
  browserTabs?: Pick<WorkspaceTabBarProps, "tabs" | "onReorder" | "toolbar">;
  dashboardVisible: boolean;
  sessionDashboardVisible?: boolean;
  botsVisible?: boolean;
  activeId: string;
  onActionsTarget?: (element: HTMLDivElement | null) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

export default function DesktopWorkspaceTabs({ desktopAppearance, groups, browserTabs, dashboardVisible, sessionDashboardVisible, botsVisible, activeId, onActionsTarget, onSelect, onClose }: DesktopWorkspaceTabsProps) {
  const tabs = [
    { id: "assistant", name: "智能助手", icon: MessagesSquare, closable: false },
    ...(botsVisible ? [{ id: "bots", name: "我的 Bot", icon: Bot, closable: true }] : []),
    ...(sessionDashboardVisible ? [{ id: "sessions", name: "Dashboard", icon: LayoutDashboard, closable: true }] : []),
    ...(dashboardVisible ? [{ id: "dashboard", name: "群聊列表", icon: UsersRound, closable: true }] : []),
    ...groups.map(group => ({ id: group.id, name: group.name, icon: MessagesSquare, closable: true })),
  ];
  const brand = desktopAppearance ? <>
    <span className="sidebar-brand-mark" aria-hidden="true"><AgentBrandIcon agentType="customer-agent" size={16} /></span>
    <span>AgentRoam</span>
  </> : undefined;
  return <WorkspaceTabs
    tabs={browserTabs?.tabs ?? tabs.map(tab => ({
      id: tab.id, title: tab.name, closable: tab.closable, icon: <tab.icon size={16} aria-hidden="true" />,
    }))}
    brand={brand} activeId={activeId} onSelect={onSelect} onClose={onClose} onReorder={browserTabs?.onReorder}
    onActionsTarget={desktopAppearance ? onActionsTarget : undefined}
    toolbar={browserTabs?.toolbar ?? (!onActionsTarget && activeId !== "assistant" && <UpdateCheckButton iconOnly className="ui-icon-button" />)}
  />;
}
