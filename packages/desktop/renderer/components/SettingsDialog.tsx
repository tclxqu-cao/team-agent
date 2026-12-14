import { lazy, Suspense, useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Blocks, Bookmark, Bot, CodeXml, Plug, SlidersHorizontal, X } from "lucide-react";
import { resolveVisualViewport } from "../../../shared/src/console/mobileViewport";
import { toolbarAnchor } from "../../../shared/src/console/toolbar-anchor";
import SessionLoading from "./SessionLoading";
import "../styles/settings-dialog.css";

const sections = {
  settings: { label: "通用", icon: SlidersHorizontal, Page: lazy(() => import("./SettingsPanel")) },
  mcp: { label: "MCP", icon: Plug, Page: lazy(() => import("./MCPServerList")) },
  memory: { label: "记忆", icon: Bookmark, Page: lazy(() => import("./MemoryViewer")) },
  skill: { label: "技能", icon: Blocks, Page: lazy(() => import("./SkillManager")) },
  agent: { label: "智能体", icon: Bot, Page: lazy(() => import("./AgentManager")) },
  lsp: { label: "LSP", icon: CodeXml, Page: lazy(() => import("./LSPServerList")) },
};

export type SettingsTab = keyof typeof sections;

export default function SettingsDialog({ tab, onSelect, onClose }: {
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const labelId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const { Page } = sections[tab];

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const active = element.ownerDocument.activeElement;
    const returnTo = active instanceof HTMLButtonElement ? toolbarAnchor(active) : null;
    const viewport = window.visualViewport;
    const syncViewport = () => {
      const { height, top } = resolveVisualViewport(viewport, { height: window.innerHeight, width: window.innerWidth });
      element.style.setProperty("--settings-viewport-height", `${height}px`);
      element.style.setProperty("--settings-viewport-top", `${top}px`);
    };
    syncViewport();
    viewport?.addEventListener("resize", syncViewport);
    viewport?.addEventListener("scroll", syncViewport);
    window.addEventListener("resize", syncViewport);
    element.showModal();
    return () => {
      viewport?.removeEventListener("resize", syncViewport);
      viewport?.removeEventListener("scroll", syncViewport);
      window.removeEventListener("resize", syncViewport);
      if (element.open) element.close();
      returnTo?.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(
    <dialog ref={dialog} className="app-settings" data-task-page-overlay="" aria-labelledby={labelId}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}>
      <header className="app-settings__header">
        <h1 id={labelId}>设置</h1>
        <button type="button" className="ui-icon-button app-settings__close" aria-label="关闭设置" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <nav className="app-settings__nav" aria-label="设置分类">
        {(Object.keys(sections) as SettingsTab[]).map(id => {
          const { label, icon: Icon } = sections[id];
          return <button key={id} type="button" aria-current={tab === id ? "page" : undefined} onClick={() => onSelect(id)}>
            <Icon size={17} aria-hidden="true" />{label}
          </button>;
        })}
      </nav>
      <div key={tab} className="app-settings__content">
        <Suspense fallback={<SessionLoading label="正在打开设置" />}><Page /></Suspense>
      </div>
    </dialog>, document.body,
  );
}
