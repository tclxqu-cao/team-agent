import { useDialogDismiss } from "../../../motion/presence";
import NativeSettings from "./NativeSettings";
import { lazy, Suspense, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Box, History, Blocks, Bookmark, Bot, ChevronDown, ChevronUp, CodeXml, Plug, SlidersHorizontal, X } from "lucide-react";
import { resolveVisualViewport } from "../../../console/mobileViewport";
import { toolbarAnchor } from "../../../console/toolbar-anchor";
import { useNarrowViewport } from "../../web/webLayout";
import SessionLoading from "../sessions/SessionLoading";
import "../../styles/settings-dialog.css";

const sections = {
  settings: { label: "通用", icon: SlidersHorizontal, Page: lazy(() => import("./SettingsPanel")) },
  model: { label: "模型", icon: Box, Page: lazy(() => import("./SettingsPanel").then(m => ({ default: m.ModelSettings }))) },
  mcp: { label: "MCP", icon: Plug, Page: lazy(() => import("./MCPServerList")) },
  memory: { label: "记忆", icon: Bookmark, Page: lazy(() => import("./MemoryViewer")) },
  skill: { label: "技能", icon: Blocks, Page: lazy(() => import("./SkillManager")) },
  agent: { label: "智能体", icon: Bot, Page: lazy(() => import("../agents/AgentManager")) },
  lsp: { label: "LSP", icon: CodeXml, Page: lazy(() => import("./LSPServerList")) },
  history: { label: "同步记录", icon: History, Page: () => null },
};

export type SettingsTab = keyof typeof sections;

const allTabs = Object.keys(sections) as SettingsTab[];
const primaryTabs: SettingsTab[] = ["settings", "skill", "agent"];
const moreTabs = allTabs.filter(id => !primaryTabs.includes(id));
const desktopMinWidth = 691;

export function SettingsNavigation({ tab, mobile, expanded, toggleRef, onToggle, onSelect }: {
  tab: SettingsTab;
  mobile: boolean;
  expanded: boolean;
  toggleRef: RefObject<HTMLButtonElement>;
  onToggle: () => void;
  onSelect: (tab: SettingsTab) => void;
}) {
  const moreId = useId();
  const renderTab = (id: SettingsTab) => {
    const { label, icon: Icon } = sections[id];
    return <button key={id} type="button" aria-current={tab === id ? "page" : undefined} onClick={() => onSelect(id)}>
      <Icon size={17} aria-hidden="true" />{label}
    </button>;
  };
  if (!mobile) {
    return <nav className="app-settings__nav" aria-label="设置分类">{allTabs.map(renderTab)}</nav>;
  }

  const current = !expanded && moreTabs.includes(tab) ? sections[tab].label : null;
  const Chevron = expanded ? ChevronDown : ChevronUp;
  return <nav className="app-settings__nav" aria-label="设置分类">
    <div className="app-settings__primary">
      {primaryTabs.map(renderTab)}
      <button type="button" ref={toggleRef} aria-expanded={expanded} aria-controls={moreId}
        aria-current={current ? "page" : undefined} aria-label={current ? `${current}，展开更多分类` : undefined}
        onClick={onToggle}>
        {expanded ? "收起" : current ?? "更多"}<Chevron size={15} aria-hidden="true" />
      </button>
    </div>
    <div id={moreId} className="app-settings__extra" hidden={!expanded}>
      {expanded && moreTabs.map(renderTab)}
    </div>
  </nav>;
}

export default function SettingsDialog({ tab, onSelect, onClose }: {
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const labelId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const dismiss = useDialogDismiss(dialog, onClose);
  const toggle = useRef<HTMLButtonElement>(null);
  const mobile = useNarrowViewport(desktopMinWidth);
  const [expanded, setExpanded] = useState(false);
  const { Page } = sections[tab];

  useLayoutEffect(() => { setExpanded(false); }, [mobile]);

  const collapse = () => {
    setExpanded(false);
    toggle.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const active = element.ownerDocument.activeElement;
    const returnTo = active instanceof HTMLButtonElement ? toolbarAnchor(active) : null;
    const viewport = window.visualViewport;
    let revealFrame = 0;
    const syncViewport = () => {
      const { height, top } = resolveVisualViewport(viewport, { height: window.innerHeight, width: window.innerWidth });
      element.style.setProperty("--settings-viewport-height", `${height}px`);
      element.style.setProperty("--settings-viewport-top", `${top}px`);
      // The keyboard can shrink the form after the browser has already focused the field.
      cancelAnimationFrame(revealFrame);
      if (window.innerWidth < desktopMinWidth) {
        revealFrame = requestAnimationFrame(() => {
          element.querySelector(".app-settings__content :is(input, textarea, select):focus")
            ?.scrollIntoView({ block: "nearest", inline: "nearest" });
        });
      }
    };
    syncViewport();
    viewport?.addEventListener("resize", syncViewport);
    viewport?.addEventListener("scroll", syncViewport);
    window.addEventListener("resize", syncViewport);
    element.showModal();
    return () => {
      cancelAnimationFrame(revealFrame);
      viewport?.removeEventListener("resize", syncViewport);
      viewport?.removeEventListener("scroll", syncViewport);
      window.removeEventListener("resize", syncViewport);
      if (element.open) element.close();
      returnTo?.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(
    <dialog ref={dialog} className="app-settings" data-task-page-overlay="" aria-labelledby={labelId}
      onCancel={event => {
        event.preventDefault();
        if (expanded) collapse();
        else dismiss();
      }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dismiss();
      }}>
      <header className="app-settings__header">
        <h1 id={labelId} tabIndex={mobile ? -1 : undefined}>设置</h1>
        <button type="button" className="ui-icon-button app-settings__close" aria-label="关闭设置" onClick={dismiss}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <SettingsNavigation tab={tab} mobile={mobile} expanded={expanded} toggleRef={toggle}
        onToggle={() => setExpanded(!expanded)}
        onSelect={id => {
          if (expanded && moreTabs.includes(id)) collapse();
          else setExpanded(false);
          onSelect(id);
        }} />
      <div key={tab} className="app-settings__content" onClick={() => setExpanded(false)}>
        <Suspense fallback={<SessionLoading label="正在打开设置" />}>
          {tab === "settings" || tab === "memory" ? <Page /> : <NativeSettings kind={tab}><Page /></NativeSettings>}
        </Suspense>
      </div>
    </dialog>, document.body,
  );
}
