import { useDialogDismiss } from "../../../motion/presence";
import NativeSettings from "./NativeSettings";
import { lazy, Suspense, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Activity, Blocks, Smartphone, Bookmark, Bot, BotMessageSquare, Box, ChevronDown, ChevronLeft, ChevronRight, CodeXml, Image, Monitor, Palette, Plug, Search, Settings, SlidersHorizontal, X } from "lucide-react";
import { toolbarAnchor } from "../../../console/toolbar-anchor";
import { DesktopServiceOrigin } from "../../../web-console/computers/ComputerManagementAction";
import { WelcomePortraitSettings } from "../../../console/WelcomePortraitDialog";
import type { WorkspaceHeaderAction } from "../../../workspace/WorkspaceHeaderAction";
import { useSettingsViewport } from "./layout/useSettingsViewport";
import SessionLoading from "../sessions/SessionLoading";
import { SettingsUpdateControl, useUpdateCheck } from "../updates/UpdateNotice";
import { isWebShell } from "../../web/webLayout";
import { SETTINGS_FULLSCREEN_EVENT, WEB_SETTINGS_PANE_EVENT, type EmbeddedWebSetting } from "../../web/shellEvents";
import { readDesktopWorkspaceScope, scopedSharedService } from "../../lib/connection/desktop-workspace";
import type { CloudAccountStatus } from "../../lib/connection/shared-service";
import { createSettingsStore, useSettingsStore } from "../../stores/settingsStore";
import { SettingsScopeContext, type SettingsScope, type SettingsTarget } from "./layout/SettingsScope";
import "../../styles/settings-dialog.css";

const ComputerSwitcher = lazy(() => import("../../../web-console/computers/ComputerSwitcher"));

const sections = {
  settings: { label: "通用", icon: SlidersHorizontal, Page: lazy(() => import("./SettingsPanel")) },
  model: { label: "模型", icon: Box, Page: lazy(() => import("./SettingsPanel").then(m => ({ default: m.ModelSettings }))) },
  mcp: { label: "MCP", icon: Plug, Page: lazy(() => import("./integrations/MCPServerList")) },
  channels: { label: "渠道接入", icon: Blocks, Page: lazy(() => import("./integrations/ChannelSettings")) },
  memory: { label: "记忆", icon: Bookmark, Page: lazy(() => import("./memory/MemoryViewer")) },
  skill: { label: "技能", icon: Blocks, Page: lazy(() => import("./integrations/SkillManager")) },
  agent: { label: "智能体", icon: Bot, Page: lazy(() => import("../agents/AgentManager")) },
  bot: { label: "Bot", icon: BotMessageSquare, Page: lazy(() => import("./BotSettingsPanel")) },
  lsp: { label: "LSP", icon: CodeXml, Page: lazy(() => import("./integrations/LSPServerList")) },
};

const tools = {
  computers: { label: "电脑管理", icon: Monitor },
  "codex-check": { label: "检测 Codex", icon: Activity },
  install: { label: "安装应用", icon: Smartphone },
  appearance: { label: "皮肤", icon: Palette },
  "welcome-portrait": { label: "首页形象", icon: Image },
};

export type SettingsTool = keyof typeof tools;
export type SettingsTab = keyof typeof sections | SettingsTool;

export function isSettingsTool(tab: SettingsTab): tab is SettingsTool {
  return Object.hasOwn(tools, tab);
}

const entries = { ...sections, ...tools };
const groups: ReadonlyArray<{ title: string; ids: readonly SettingsTab[] }> = [
  { title: "", ids: ["settings"] },
  { title: "AI 设置", ids: ["model", "agent", "bot", "channels", "mcp", "skill", "memory", "lsp"] },
  { title: "应用与设备", ids: ["computers", "codex-check", "install"] },
  { title: "外观设置", ids: ["appearance", "welcome-portrait"] },
];
const cloudSettingsTabs: ReadonlySet<SettingsTab> = new Set(["model", "agent", "bot", "channels", "mcp", "skill", "memory", "lsp"]);

export function SettingsNavigation({ tab, mobile, onSelect, availableTools = [], deviceLabel, cloud = false }: {
  tab: SettingsTab;
  mobile: boolean;
  onSelect: (tab: SettingsTab) => void;
  availableTools?: readonly SettingsTool[];
  deviceLabel?: string;
  cloud?: boolean;
}) {
  const [query, setQuery] = useState("");
  const visibleGroups = groups.map(({ title, ids }) => ({ title, ids: ids.filter(id =>
    (!mobile || id !== "settings") && (!isSettingsTool(id) || availableTools.includes(id))
    && (!cloud || cloudSettingsTabs.has(id))
    && (entries[id].label + (id === "settings" ? " 搜索快捷键" : "")).toLowerCase().includes(query.trim().toLowerCase()),
  ) })).filter(group => group.ids.length > 0);
  const renderTab = (id: SettingsTab) => {
    const { label, icon: Icon } = entries[id];
    return <button key={id} type="button" className={mobile ? "settings-row" : undefined}
      aria-current={tab === id ? "page" : undefined} onClick={() => onSelect(id)}>
      <Icon size={mobile ? 18 : 14} aria-hidden="true" /><span>{label}</span>
      {mobile && <ChevronRight size={16} aria-hidden="true" />}
    </button>;
  };
  if (mobile) return <nav className="settings-links" aria-label="设置分类">
    {visibleGroups.map(({ title, ids }) => <section key={title} className="settings-group" aria-label={title}>
      <h3>{title}</h3>
      {ids.map(renderTab)}
    </section>)}
  </nav>;
  return <nav className="app-settings__nav" aria-label="设置分类">
    {deviceLabel && <small className="settings-device-label" title={deviceLabel}>{deviceLabel}</small>}
    <label className="settings-search app-settings__search">
      <Search size={13} aria-hidden="true" />
      <input type="search" placeholder="搜索设置" aria-label="搜索设置" value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    {visibleGroups.map(({ title, ids }) => <div className="app-settings__nav-group" key={title}>
      {title && <h3>{title}</h3>}
      {ids.map(renderTab)}
    </div>)}
    {!visibleGroups.length && <p className="app-settings__no-results">没有匹配的设置</p>}
  </nav>;
}

export function SettingsScopePicker({ scope, targets, onChange }: {
  scope: SettingsScope;
  targets: Partial<Record<SettingsScope, SettingsTarget>>;
  onChange: (scope: SettingsScope) => void;
}) {
  const device = targets.device?.label || "当前设备";
  const cloud = targets.cloud?.label || "云端工作区";
  const fullName = scope === "cloud" ? cloud : device;
  const shortName = scope === "cloud" ? cloud : targets.device?.shortLabel || device.replace(/\.local$/i, "") || device;
  return <label className="app-settings__scope">
    <span aria-hidden="true">{shortName}</span>
    <ChevronDown size={13} aria-hidden="true" />
    <select aria-label="设置范围" title={fullName} value={scope}
      onChange={event => onChange(event.target.value === "cloud" ? "cloud" : "device")}>
      <option value="device" disabled={!targets.device}>{device}</option>
      <option value="cloud" disabled={!targets.cloud}>{cloud}</option>
    </select>
  </label>;
}

function EmbeddedSettingsPane({ name }: { name: EmbeddedWebSetting }) {
  useLayoutEffect(() => {
    const send = (open: boolean) => window.parent.postMessage({
      type: WEB_SETTINGS_PANE_EVENT, name, open,
    }, location.origin);
    send(true);
    return () => send(false);
  }, [name]);
  return <div data-embedded-setting={name} />;
}

export default function SettingsDialog({
  tab: requestedTab, onSelect, onClose, browserActions, appearanceContent, computersContent,
  remoteDevice, desktopAccount, deviceLabel, onOpenRemoteDesktop, workspaceScope, settingsTargets,
}: {
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
  browserActions?: readonly WorkspaceHeaderAction[];
  appearanceContent?: ReactNode;
  computersContent?: ReactNode;
  remoteDevice?: boolean;
  desktopAccount?: CloudAccountStatus | null;
  deviceLabel?: string;
  onOpenRemoteDesktop?(): void;
  workspaceScope?: SettingsScope;
  settingsTargets?: Partial<Record<SettingsScope, SettingsTarget>>;
}) {
  const labelId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const dismiss = useDialogDismiss(dialog, onClose);
  const mobile = useSettingsViewport(dialog);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const [selectedScope, setSelectedScope] = useState(workspaceScope);
  const scopePicker = !mobile && Boolean(settingsTargets && workspaceScope);
  const scope = scopePicker && selectedScope && settingsTargets?.[selectedScope] ? selectedScope : workspaceScope;
  const target = scope ? settingsTargets?.[scope] : undefined;
  const cloud = scope === "cloud";
  const settingsApi = target?.api;
  const store = useMemo(() => settingsApi ? createSettingsStore(() => settingsApi) : useSettingsStore, [settingsApi]);
  const updateCheck = useUpdateCheck();
  const embedded = isWebShell() && window.parent !== window && !browserActions;
  const updateControl = browserActions?.find(action => action.id === "update")?.control
    ?? (updateCheck && <SettingsUpdateControl />)
    ?? (embedded && <EmbeddedSettingsPane name="update" />);
  const desktopOrigin = useContext(DesktopServiceOrigin);
  const desktopRequest = useMemo(() => {
    if (!desktopOrigin) return;
    const activeScope = readDesktopWorkspaceScope(window.location.search);
    const deviceScope = scope === "device" && activeScope?.target === "cloud" ? undefined : activeScope;
    return scopedSharedService(window.sharedServiceApi, deviceScope).request;
  }, [desktopOrigin, scope]);
  const toolContents = {
    computers: computersContent ?? (desktopOrigin && desktopRequest ? <ComputerSwitcher key={desktopOrigin}
      desktopOrigin={desktopOrigin} connected embedded toolbarPanel="manage"
      request={desktopRequest} openExternal={window.agentApi.openExternal} desktopAccount={desktopAccount}
      onOpenRemoteDesktop={onOpenRemoteDesktop} /> : embedded && <EmbeddedSettingsPane name="computers" />),
    appearance: browserActions?.find(action => action.id === "appearance")?.control ?? appearanceContent,
    "welcome-portrait": <WelcomePortraitSettings />,
    "codex-check": browserActions?.find(action => action.id === "codex-check")?.control ?? (embedded && <EmbeddedSettingsPane name="codex-check" />),
    install: browserActions?.find(action => action.id === "install")?.control ?? (embedded && <EmbeddedSettingsPane name="install" />),
  };
  const availableTools = (Object.keys(tools) as SettingsTool[]).filter(id => Boolean(toolContents[id]));
  const tab = scopePicker && cloud && !cloudSettingsTabs.has(requestedTab) ? "model" : requestedTab;
  const changeScope = (next: SettingsScope) => {
    setSelectedScope(next);
    const nextTab = next === "cloud" && !cloudSettingsTabs.has(tab) ? "model" : tab;
    if (nextTab !== requestedTab) onSelect(nextTab);
  };
  const { label } = entries[tab];
  const Page = isSettingsTool(tab) ? null : sections[tab].Page;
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

  const navigation = <SettingsNavigation tab={tab} mobile={mobile} onSelect={onSelect} availableTools={availableTools}
    cloud={scopePicker && cloud} deviceLabel={scopePicker ? undefined : deviceLabel} />;
  const close = <button type="button" className="ui-icon-button app-settings__close" aria-label="关闭设置" onClick={dismiss}>
    <X size={18} aria-hidden="true" />
  </button>;
  return createPortal(
    <dialog ref={dialog} className="app-settings app-settings--workspace" aria-labelledby={labelId}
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
        {mobile ? <h2 id={labelId} title={deviceLabel}>{general ? "设置" : label}
          {deviceLabel && <small className="settings-device-label">{deviceLabel}</small>}
        </h2> : <div className="app-settings__heading">
          <h2 id={labelId}><Settings size={17} aria-hidden="true" />设置</h2>
          {settingsTargets && scope && <SettingsScopePicker scope={scope} targets={settingsTargets} onChange={changeScope} />}
        </div>}
        {mobile && general ? <div ref={setActions} /> : close}
      </header>
      {!mobile && navigation}
      <div key={`${scope ?? ""}:${tab}`} className="app-settings__content">
        {!mobile && <h3 className="app-settings__pane-title">{label}</h3>}
        <Suspense fallback={<SessionLoading label="正在打开设置" />}>
          <SettingsScopeContext.Provider value={{ api: settingsApi ?? window.agentApi, store, cloud }}>
            {isSettingsTool(tab) ? <div className="settings-page">{toolContents[tab]}</div>
              : tab === "settings" ? <sections.settings.Page actions={actions} links={mobile && navigation} remoteDevice={target?.remoteDevice ?? remoteDevice} />
              : Page && (tab === "channels" || tab === "memory" || tab === "bot" ? <Page key={scope} /> : <NativeSettings kind={tab}><Page /></NativeSettings>)}
          </SettingsScopeContext.Provider>
        </Suspense>
      </div>
      {!mobile && <footer className="app-settings__footer">
        <div className="app-settings__update">{updateControl}</div>
        <button type="button" className="settings-button" onClick={dismiss}>关闭</button>{general && <div ref={setActions} />}
      </footer>}
      {mobile && general && updateControl && <footer className="app-settings__footer">
        <div className="app-settings__update">{updateControl}</div>
      </footer>}
    </dialog>, document.body,
  );
}
