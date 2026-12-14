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
  onActionsTarget?: (node: HTMLDivElement | null) => void;
  brand?: ReactNode;
  toolbar?: ReactNode;
}

export default function WorkspaceTabs({ tabs, activeId, onSelect, onClose, onReorder, onActionsTarget, brand, toolbar }: WorkspaceTabBarProps) {
  const tabList = useRef<HTMLDivElement>(null);
  const dragging = useRef<string | null>(null);
  useEffect(() => {
    const list = tabList.current;
    const selected = list?.querySelector<HTMLElement>(".collab-desktop-tab.is-active");
    if (!list || !selected) return;
    const left = selected.getBoundingClientRect().left - list.getBoundingClientRect().left + list.scrollLeft;
    if (left < list.scrollLeft) list.scrollLeft = left;
    else if (left + selected.offsetWidth > list.scrollLeft + list.clientWidth) {
      list.scrollLeft = left + selected.offsetWidth - list.clientWidth;
    }
  }, [activeId, tabs.length]);

  const buttons = tabs.map(tab => <div
    key={tab.id}
    className={`collab-desktop-tab${activeId === tab.id ? " is-active" : ""}`}
    draggable={tab.reorderable && Boolean(onReorder)}
    onDragStart={tab.reorderable ? event => {
      dragging.current = tab.id;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", tab.id);
    } : undefined}
    onDragEnd={() => { dragging.current = null; }}
    onDragOver={onReorder ? event => { if (dragging.current) event.preventDefault(); } : undefined}
    onDrop={onReorder ? event => {
      event.preventDefault();
      const source = dragging.current;
      dragging.current = null;
      if (source && source !== tab.id) onReorder(source, tab.id);
    } : undefined}
  >
    <button type="button" className={brand ? "collab-desktop-tab-select" : undefined}
      aria-current={activeId === tab.id ? "page" : undefined} onClick={() => onSelect(tab.id)} onDoubleClick={tab.onRename}>
      {brand ? <>{tab.icon}<span>{tab.title}</span></> : tab.title}
    </button>
    {tab.closable && <button type="button" className="collab-desktop-tab-close" aria-label={`关闭${tab.title}`}
      title={`关闭${tab.title}页签`} onClick={() => onClose(tab.id)}><X size={13} aria-hidden="true" /></button>}
  </div>);

  return <nav className={`collab-desktop-tabs${brand ? " collab-desktop-tabs--unified" : ""}`} aria-label="工作页签">
    {brand && <div className="collab-desktop-brand">{brand}</div>}
    {brand ? <div className="collab-desktop-tab-list" ref={tabList}>{buttons}</div> : buttons}
    <div className="collab-desktop-tabs-drag-space" aria-hidden="true" />
    {onActionsTarget && <div className="collab-desktop-tab-actions" ref={onActionsTarget} />}
    {toolbar}
  </nav>;
}
