import { Bot, LayoutDashboard, MessagesSquare, PieChart, UsersRound } from "lucide-react";
import type { CollaborationGroup } from "@agent/core/browser";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import { UpdateCheckButton } from "../updates/UpdateNotice";
import WorkspaceTabs, { type WorkspaceTabBarProps } from "../../../workspace/WorkspaceTabs";
import "./collaboration.css";

interface DesktopWorkspaceTabsProps {
  desktopAppearance: boolean;
  groups: CollaborationGroup[];
  browserTabs?: Pick<WorkspaceTabBarProps, "tabs" | "onReorder" | "toolbar">;
  dashboardVisible: boolean;
  sessionDashboardVisible?: boolean;
  botsVisible?: boolean;
  modelQuotasVisible?: boolean;
  activeId: string;
  onActionsTarget?: (element: HTMLDivElement | null) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

export default function DesktopWorkspaceTabs({ desktopAppearance, groups, browserTabs, dashboardVisible, sessionDashboardVisible, botsVisible, modelQuotasVisible, activeId, onActionsTarget, onSelect, onClose }: DesktopWorkspaceTabsProps) {
  const tabs = [
    { id: "assistant", name: "智能助手", icon: MessagesSquare, closable: false },
    ...(botsVisible ? [{ id: "bots", name: "我的 Bot", icon: Bot, closable: true }] : []),
    ...(modelQuotasVisible ? [{ id: "model-quotas", name: "模型额度", icon: PieChart, closable: true }] : []),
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
