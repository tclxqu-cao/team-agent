import { LayoutDashboard, MessagesSquare, PieChart } from "lucide-react";
import { UpdateCheckButton } from "../updates/UpdateNotice";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import WorkspaceTabs, { type WorkspaceTabBarProps } from "../../../workspace/WorkspaceTabs";
import "./collaboration.css";

interface DesktopWorkspaceTabsProps {
  desktopAppearance: boolean;
  browserTabs?: Pick<WorkspaceTabBarProps, "tabs" | "onReorder" | "toolbar">;
  sessionDashboardVisible?: boolean;
  modelQuotasVisible?: boolean;
  activeId: string;
  onActionsTarget?: (element: HTMLDivElement | null) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

/** Bot 与群聊已整合进会话列表并在主会话区内联打开，不再生成独立工作区页签。 */
export default function DesktopWorkspaceTabs({ desktopAppearance, browserTabs, sessionDashboardVisible, modelQuotasVisible, activeId, onActionsTarget, onSelect, onClose }: DesktopWorkspaceTabsProps) {
  const tabs = [
    { id: "assistant", name: "智能助手", icon: MessagesSquare, closable: false },
    ...(modelQuotasVisible ? [{ id: "model-quotas", name: "模型额度", icon: PieChart, closable: true }] : []),
    ...(sessionDashboardVisible ? [{ id: "sessions", name: "Dashboard", icon: LayoutDashboard, closable: true }] : []),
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
