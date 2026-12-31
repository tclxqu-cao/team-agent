import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import "./workspace-tabs.css";

export interface WorkspaceTab {
  id: string;
  title: string;
  icon?: ReactNode;
  closable?: boolean;
  reorderable?: boolean;
  onRename?: () => void;
}

export interface WorkspaceTabBarProps {
  tabs: WorkspaceTab[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReorder?: (source: string, target: string) => void;
  onTabDrag?: (id: string | null) => void;
  onActionsTarget?: (node: HTMLDivElement | null) => void;
  addControl?: ReactNode;
  brand?: ReactNode;
  toolbar?: ReactNode;
  /** Inline navigation replaces the title in the conversation header. */
  conversation?: boolean;
  activeTabActions?: ReactNode;
}

export default function WorkspaceTabs({ tabs, activeId, onSelect, onClose, onReorder, onTabDrag, onActionsTarget, addControl, brand, toolbar, conversation, activeTabActions }: WorkspaceTabBarProps) {
  const tabList = useRef<HTMLDivElement>(null);
  const dragging = useRef<string | null>(null);
  const listed = Boolean(brand || conversation);
  useEffect(() => {
    const list = tabList.current;
    const selected = list?.querySelector<HTMLElement>(".collab-desktop-tab.is-active");
    if (!list || !selected) return;
    const reveal = () => {
      const left = selected.getBoundingClientRect().left - list.getBoundingClientRect().left + list.scrollLeft;
      if (left < list.scrollLeft) list.scrollLeft = left;
      else if (left + selected.offsetWidth > list.scrollLeft + list.clientWidth) {
        list.scrollLeft = left + selected.offsetWidth - list.clientWidth;
      }
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [activeId, tabs.length, listed]);

  const buttons = tabs.map(tab => <div
    key={tab.id}
    className={`collab-desktop-tab${activeId === tab.id ? " is-active" : ""}`}
    draggable={tab.reorderable && Boolean(onReorder || onTabDrag)}
    onDragStart={tab.reorderable && (onReorder || onTabDrag) ? event => {
      if ((event.target as Element).closest(".collab-desktop-tab-close, .conversation-title-actions")) {
        event.preventDefault();
        return;
      }
      dragging.current = tab.id;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(onTabDrag ? "application/x-agentroam-workspace-tab" : "text/plain", tab.id);
      onTabDrag?.(tab.id);
    } : undefined}
    onDragEnd={() => { dragging.current = null; onTabDrag?.(null); }}
    onDragOver={onReorder ? event => { if (dragging.current) event.preventDefault(); } : undefined}
    onDrop={onReorder ? event => {
      event.preventDefault();
      const source = dragging.current;
      dragging.current = null;
      if (source && source !== tab.id) onReorder(source, tab.id);
    } : undefined}
  >
    <button type="button" className={listed ? "collab-desktop-tab-select" : undefined} title={conversation ? tab.title : undefined}
      aria-current={activeId === tab.id ? "page" : undefined} onClick={() => onSelect(tab.id)} onDoubleClick={tab.onRename}>
      {listed ? <>{tab.icon}<span>{tab.title}</span></> : tab.title}
    </button>
    {activeId === tab.id && activeTabActions}
    {tab.closable && <button type="button" className="collab-desktop-tab-close" aria-label={`关闭${tab.title}`}
      title={`关闭${tab.title}页签`} onClick={() => onClose(tab.id)}><X size={13} aria-hidden="true" /></button>}
  </div>);

  return <nav className={`collab-desktop-tabs${brand ? " collab-desktop-tabs--unified" : ""}${conversation ? " collab-desktop-tabs--conversation" : ""}`}
    aria-label={conversation ? "会话标签" : "工作页签"}>
    {brand && <div className="collab-desktop-brand">{brand}</div>}
    {listed ? <div className="collab-desktop-tab-list" ref={tabList}>{buttons}</div> : buttons}
    {!conversation && <div className="collab-desktop-tabs-drag-space" aria-hidden="true" />}
    {onActionsTarget && <div className="collab-desktop-tab-actions" ref={onActionsTarget} />}
    {toolbar}
    {addControl}
  </nav>;
}
