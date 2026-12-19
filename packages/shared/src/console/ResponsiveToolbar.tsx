"use client";

import { useMotionPresence } from "../motion/presence";
import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";
import { useListMotion } from "../motion/layout";
import { SheetGrip } from "../motion/SheetGrip";
import SortableToolbarAction from "./SortableToolbarAction";

export interface ToolbarAction { id: string; content: ReactNode; label?: string }
export interface ToolbarItem extends ToolbarAction { compactItems?: ToolbarAction[]; mobilePinnedContent?: ReactNode }
const labels: Record<string, string> = { refresh: "刷新页面", dashboard: "进行中的会话", collaboration: "群聊看板", install: "安装应用", remote: "远程桌面", "ai-hub": "AI Hub", theme: "皮肤", files: "我的文件", calendar: "日历" };

export function compactToolbarGroups(items: ToolbarItem[]): ToolbarAction[][] {
  return items.map(item => item.compactItems ?? [item]).filter(group => group.length > 0);
}

export function glassMobileToolbarActions(items: ToolbarItem[]): ToolbarAction[] {
  return compactToolbarGroups(items).flat();
}

interface Props {
  items: ToolbarItem[];
  mobileMenuItems?: ToolbarItem[];
  overflowActions?: ToolbarAction[];
  overflowOrderKey?: string;
  avatar: ReactNode;
  hideAvatar?: boolean;
  pinDesktopItems?: boolean;
  onReorder?: (source: string, target: string) => Promise<void>;
  sortingDisabled?: boolean;
}

export default function ResponsiveToolbar({ items, mobileMenuItems, overflowActions = [], overflowOrderKey, avatar, hideAvatar = false, pinDesktopItems = false, onReorder, sortingDisabled = false }: Props) {
  const [mobile, setMobile] = useState(false);
  useEffect(() => { setOverflowOpen(false); }, [mobile]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 899px)");
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const root = useRef<HTMLDivElement>(null);
  const overflow = useRef<HTMLDivElement>(null);
  const overflowButton = useRef<HTMLButtonElement>(null);
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const popup = useMotionPresence(overflowOpen, mobile ? "sheet" : "menu");
  const [position, setPosition] = useState({ top: -1000, left: 0 });
  const [sortError, setSortError] = useState("");
  const [overflowOrder, setOverflowOrder] = useState<string[]>([]);
  useListMotion(overflow, overflowOpen ? "open:" + overflowOrder.join(",") : "", "[data-toolbar-sort-id]");
  useEffect(() => {
    try {
      const saved: unknown = overflowOrderKey ? JSON.parse(localStorage.getItem(overflowOrderKey) ?? "null") : null;
      const order = Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
      setOverflowOrder(order.map(id => id === "add-link" || id.startsWith("link:") ? "shortcuts" : id));
    } catch {
      setOverflowOrder([]);
    }
  }, [overflowOrderKey]);
  const move = (source: string, target: string) => {
    if (!onReorder || sortingDisabled) return;
    setSortError("");
    void onReorder(source, target).catch(cause => setSortError(cause instanceof Error ? cause.message : "顺序保存失败，请重试。"));
  };
  const sortableItem = (item: ToolbarAction, className: string) => <SortableToolbarAction
    key={item.id} id={item.id} label={labels[item.id] ?? item.id} className={className}
    disabled={!onReorder || sortingDisabled} onMove={move}>{renderItem(item)}</SortableToolbarAction>;

  useEffect(() => {
    setPortalNode(root.current?.closest<HTMLElement>(".web-root") ?? document.body);
  }, []);

  useLayoutEffect(() => {
    if (!overflowOpen || mobile) return;
    const reposition = () => {
      const rect = overflowButton.current?.getBoundingClientRect();
      if (!rect) return;
      const width = overflow.current?.offsetWidth ?? Math.min(292, innerWidth - 16);
      const barBottom = root.current?.closest(".terminal-tabs")?.getBoundingClientRect().bottom ?? rect.bottom;
      setPosition({ top: Math.max(rect.bottom, barBottom) + 6, left: Math.max(8, Math.min(innerWidth - width - 8, rect.right - width)) });
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    if (overflow.current) observer.observe(overflow.current);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => { observer.disconnect(); window.removeEventListener("resize", reposition); window.removeEventListener("scroll", reposition, true); };
  }, [overflowOpen, mobile]);

  useEffect(() => {
    if (!overflowOpen) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (root.current?.contains(target) || overflow.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-toolbar-overlay]")) return;
      setOverflowOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setOverflowOpen(false); overflowButton.current?.focus(); }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape); };
  }, [overflowOpen]);

  const renderItem = (item: ToolbarAction) => <div key={item.id} className="toolbar-slot" data-toolbar-item={item.id} onClick={item.id === "remote" || item.id === "files" ? () => setOverflowOpen(false) : undefined}>{item.content}</div>;
  const renderOverflowActions = (className: string) => overflowActions.map(item =>
    <div key={item.id} className={className} onClick={() => setOverflowOpen(false)}>{renderItem(item)}</div>);

  function renderOrderedOverflow(itemsInMenu: ToolbarAction[], className: string) {
    const entries = new Map(itemsInMenu.map(item => [item.id, item]));
    const order = [...new Set([...overflowOrder, ...entries.keys()])];
    const actions = new Set(overflowActions.map(item => item.id));
    return order.flatMap(id => {
      const item = entries.get(id);
      if (!item) return [];
      const label = item.label ?? labels[id] ?? id;
      return <SortableToolbarAction key={id} id={id} label={label} className={className}
        disabled={false} onMove={(source, target) => {
          const from = order.indexOf(source);
          const to = order.indexOf(target);
          if (!entries.has(source) || !entries.has(target) || from === to) return;
          const next = [...order];
          next.splice(from, 1);
          next.splice(to, 0, source);
          setOverflowOrder(next);
          if (overflowOrderKey) {
            try {
              localStorage.setItem(overflowOrderKey, JSON.stringify(next));
              setSortError("");
            } catch {
              setSortError("此浏览器无法保存顺序。");
            }
          }
        }}>
        {actions.has(id) ? <div onClick={() => setOverflowOpen(false)}>{renderItem(item)}</div> : renderItem(item)}
        <span className="agents-overflow-label" aria-hidden="true">{label}</span>
      </SortableToolbarAction>;
    });
  }

  if (!mobile) {
    const primary = pinDesktopItems ? items : items.filter(item => item.id === "remote");
    const secondary = pinDesktopItems ? [] : items.filter(item => item.id !== "remote");
    return <div ref={root} className="responsive-toolbar glass-desktop-toolbar">
      <div className="glass-desktop-actions">
        {pinDesktopItems ? <div className="workspace-toolbar-pins">{primary.map(renderItem)}</div> : primary.map(renderItem)}
        {(secondary.length > 0 || overflowActions.length > 0) && <button ref={overflowButton} type="button" className="file-drawer-toggle" aria-label="更多功能" title="更多功能" aria-haspopup="dialog" aria-expanded={overflowOpen} onClick={() => setOverflowOpen(value => !value)}><MoreHorizontal size={20} /></button>}
      </div>
      <div className="toolbar-avatar" hidden={hideAvatar} onPointerDown={() => setOverflowOpen(false)}>{avatar}</div>
      {portalNode && createPortal(<div {...popup.props} ref={overflow} hidden={!popup.mounted} className="glass-desktop-menu" role="dialog" aria-label="更多功能" data-toolbar-overlay style={{ position: "fixed", top: position.top, left: position.left, zIndex: 200 }}>
        {overflowOrderKey ? renderOrderedOverflow([...overflowActions, ...secondary], "toolbar-sort-cell")
          : <>{renderOverflowActions("toolbar-sort-cell")}{secondary.map(item => sortableItem(item, "toolbar-sort-cell"))}</>}
        {sortError && <p className="toolbar-sort-error" role="alert">{sortError}</p>}
      </div>, portalNode)}
    </div>;
  }

  {
    const mobileActions = glassMobileToolbarActions(mobileMenuItems ?? items);
    const controls = <div className="glass-mobile-actions">
      {mobileMenuItems && items.length > 0 && <div className="glass-mobile-pins" role="group" aria-label="顶部工具">
        {items.map(item => renderItem({ ...item, content: item.mobilePinnedContent ?? item.content }))}
      </div>}
      <button ref={overflowButton} type="button" className="file-drawer-toggle ui-icon-button" aria-haspopup="dialog" aria-label="更多功能" aria-expanded={overflowOpen} onClick={() => setOverflowOpen(value => !value)}><MoreHorizontal size={20} /></button>
    </div>;
    return <div ref={root} className="responsive-toolbar glass-mobile-toolbar">
      {controls}
      <div className="toolbar-avatar" hidden={hideAvatar}>{avatar}</div>
      {portalNode && createPortal(<div {...popup.props} hidden={!popup.mounted} className="glass-tools-backdrop" onClick={() => setOverflowOpen(false)}>
        <section ref={overflow} className="glass-tools-sheet" role="dialog" aria-label="更多功能" data-toolbar-overlay onClick={event => event.stopPropagation()}>
          <SheetGrip onDismiss={() => { setOverflowOpen(false); overflowButton.current?.focus(); }} />
          <header><div><strong>更多功能</strong><small>拖动排序，也可先长按</small></div><button type="button" aria-label="关闭更多功能" onClick={() => { setOverflowOpen(false); overflowButton.current?.focus(); }}>×</button></header>
          <div className="glass-tools-grid">
            {overflowOrderKey ? renderOrderedOverflow([...overflowActions, ...mobileActions], "glass-tool-cell")
              : <>{renderOverflowActions("glass-tool-cell")}{mobileActions.map(item => sortableItem(item, "glass-tool-cell"))}</>}
          </div>
          {sortError && <p className="toolbar-sort-error" role="alert">{sortError}</p>}

        </section>
      </div>, portalNode)}
    </div>;
  }

}
