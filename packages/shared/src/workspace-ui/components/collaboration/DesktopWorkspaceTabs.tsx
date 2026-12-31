import { MessagesSquare } from "lucide-react";
import { UpdateCheckButton } from "../updates/UpdateNotice";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import WorkspaceTabs, { type WorkspaceTab, type WorkspaceTabBarProps } from "../../../workspace/WorkspaceTabs";
import "./collaboration.css";

interface DesktopWorkspaceTabsProps {
  desktopAppearance: boolean;
  browserTabs?: Pick<WorkspaceTabBarProps, "tabs" | "onReorder" | "toolbar">;
  extraTabs?: WorkspaceTab[];
  addControl?: WorkspaceTabBarProps["addControl"];
  assistantTab?: Pick<WorkspaceTab, "id" | "title">;
  conversation?: boolean;
  activeTabActions?: WorkspaceTabBarProps["activeTabActions"];
  activeId: string;
  onActionsTarget?: (element: HTMLDivElement | null) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

/** Bot 与群聊已整合进会话列表并在主会话区内联打开，不再生成独立工作区页签。 */
export default function DesktopWorkspaceTabs({ desktopAppearance, browserTabs, extraTabs = [], addControl, assistantTab,
  conversation, activeTabActions, activeId, onActionsTarget, onSelect, onClose }: DesktopWorkspaceTabsProps) {
  const primaryTabs = browserTabs?.tabs ?? [
    { id: "assistant", title: "智能助手", icon: <MessagesSquare size={16} aria-hidden="true" /> },
  ];
  const tabs = assistantTab ? primaryTabs.map(tab => tab.id === assistantTab.id ? { ...tab, title: assistantTab.title, icon: undefined } : tab) : primaryTabs;
  const brand = desktopAppearance && !conversation ? <>
    <span className="sidebar-brand-mark" aria-hidden="true"><AgentBrandIcon agentType="customer-agent" size={16} /></span>
    <span>AgentRoam</span>
  </> : undefined;
  return <WorkspaceTabs
    tabs={[...tabs, ...extraTabs]} addControl={addControl} conversation={conversation} activeTabActions={activeTabActions}
    brand={brand} activeId={activeId} onSelect={onSelect} onClose={onClose} onReorder={browserTabs?.onReorder}
    onActionsTarget={desktopAppearance ? onActionsTarget : undefined}
    toolbar={conversation ? undefined : browserTabs?.toolbar ?? (!onActionsTarget && activeId !== "assistant" && <UpdateCheckButton iconOnly className="ui-icon-button" />)}
  />;
}
