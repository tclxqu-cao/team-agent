import { useDialogDismiss } from "../../../motion/presence";
import NativeSettings from "./NativeSettings";
import { lazy, Suspense, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Box, History, Blocks, Bookmark, Bot, ChevronLeft, ChevronRight, CodeXml, Plug, SlidersHorizontal, X } from "lucide-react";
import { toolbarAnchor } from "../../../console/toolbar-anchor";
import { useSettingsViewport } from "./useSettingsViewport";
import SessionLoading from "../sessions/SessionLoading";
import { SETTINGS_FULLSCREEN_EVENT } from "../../web/shellEvents";
import "../../styles/settings-dialog.css";

const sections = {
  settings: { label: "通用", icon: SlidersHorizontal, Page: lazy(() => import("./SettingsPanel")) },
  model: { label: "模型", icon: Box, Page: lazy(() => import("./SettingsPanel").then(m => ({ default: m.ModelSettings }))) },
  mcp: { label: "MCP", icon: Plug, Page: lazy(() => import("./MCPServerList")) },
  memory: { label: "记忆", icon: Bookmark, Page: lazy(() => import("./MemoryViewer")) },
  skill: { label: "技能", icon: Blocks, Page: lazy(() => import("./SkillManager")) },
  agent: { label: "智能体", icon: Bot, Page: lazy(() => import("../agents/AgentManager")) },
  bot: { label: "Bot", icon: Bot, Page: lazy(() => import("./BotSettingsPanel")) },
  lsp: { label: "LSP", icon: CodeXml, Page: lazy(() => import("./LSPServerList")) },
  history: { label: "同步记录", icon: History, Page: () => null },
};

export type SettingsTab = keyof typeof sections;

const allTabs = Object.keys(sections) as SettingsTab[];

export function SettingsNavigation({ tab, mobile, onSelect }: {
  tab: SettingsTab;
  mobile: boolean;
  onSelect: (tab: SettingsTab) => void;
}) {
  const renderTab = (id: SettingsTab) => {
    const { label, icon: Icon } = sections[id];
    return <button key={id} type="button" className={mobile ? "settings-row" : undefined}
      aria-current={tab === id ? "page" : undefined} onClick={() => onSelect(id)}>
      <Icon size={mobile ? 18 : 16} aria-hidden="true" /><span>{label}</span>
      {mobile && <ChevronRight size={16} aria-hidden="true" />}
    </button>;
  };
  if (mobile) return <nav className="settings-group settings-links" aria-label="设置分类">
    {allTabs.filter(id => id !== "settings").map(renderTab)}
  </nav>;
  return <nav className="app-settings__nav" aria-label="设置分类">
    {allTabs.map(renderTab)}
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
  const mobile = useSettingsViewport(dialog);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const { Page, label } = sections[tab];
  const general = tab === "settings";
  const back = () => onSelect("settings");

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const active = element.ownerDocument.activeElement;
    const returnTo = active instanceof HTMLButtonElement ? toolbarAnchor(active) : null;
    element.showModal();
    return () => {
      if (element.open) element.close();
      returnTo?.focus({ preventScroll: true });
    };
  }, []);

  // Inside the browser shell (/web), SettingsDialog lives in the tab iframe and cannot
  // cover the shell's tab bar on its own. Ask the shell to hide that bar on phone sizes.
  useLayoutEffect(() => {
    const host = window.parent;
    if (!mobile || host === window) return;
    const send = (fullscreen: boolean) => {
      try {
        host.postMessage({ type: SETTINGS_FULLSCREEN_EVENT, fullscreen }, window.location.origin);
      } catch { /* Cross-origin parent: the dialog stays inside its own frame. */ }
    };
    const release = () => send(false);
    send(true);
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [mobile]);

  const navigation = <SettingsNavigation tab={tab} mobile={mobile} onSelect={onSelect} />;
  const close = <button type="button" className="ui-icon-button app-settings__close" aria-label="关闭设置" onClick={dismiss}>
    <X size={18} aria-hidden="true" />
  </button>;
  return createPortal(
    <dialog ref={dialog} className="app-settings" data-task-page-overlay="" aria-labelledby={labelId}
      onCancel={event => {
        event.preventDefault();
        if (mobile && !general) back();
        else dismiss();
      }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dismiss();
      }}>
      {/* Give showModal a non-interactive focus target so the header close button gets no outline ring. */}
      <header className="app-settings__header" tabIndex={mobile ? -1 : undefined}>
        {mobile && (general ? <button type="button" className="app-settings__header-action" aria-label="关闭设置" onClick={dismiss}>
          <X size={21} aria-hidden="true" />
        </button>
          : <button className="settings-button" onClick={back}><ChevronLeft size={18} />设置</button>)}
        <h2 id={labelId}>{!mobile && <SlidersHorizontal size={24} aria-hidden="true" />}{general || !mobile ? "设置" : label}</h2>
        {mobile && general ? <div ref={setActions} /> : close}
      </header>
      {!mobile && navigation}
      <div key={tab} className="app-settings__content">
        <Suspense fallback={<SessionLoading label="正在打开设置" />}>
          {tab === "settings" ? <sections.settings.Page actions={actions} links={mobile && navigation} />
            : tab === "memory" || tab === "bot" ? <Page /> : <NativeSettings kind={tab}><Page /></NativeSettings>}
        </Suspense>
      </div>
      {!mobile && general && <footer className="app-settings__footer">
        <button className="settings-button" onClick={dismiss}>关闭</button><div ref={setActions} />
      </footer>}
    </dialog>, document.body,
  );
}
