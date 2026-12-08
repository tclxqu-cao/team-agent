"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, Check, Globe, Layers, Monitor, Pencil, Plus, X, Trash2, ExternalLink, ChevronLeft, ChevronDown, ChevronRight, SlidersHorizontal, MessagesSquare, RefreshCw, MonitorUp, Palette, PanelRight, LayoutGrid, Bot, Smartphone, UsersRound, CalendarDays } from "lucide-react";
import RunningSessionsIcon from "../../../shared/src/console/RunningSessionsIcon";
import CodexSharingStatus from "./CodexSharingStatus";
import ComputerPageDialog, { type ComputerPage } from "./ComputerPageDialog";
import type { ComputerSettingsController } from "./useComputerSettings";
import type { ComputerToolId } from "../../../core/src/domain/web-console/computer-settings";
import { probeComputerAvailability, type ComputerAvailability } from "./computer-availability";
import { computerNavigation, readComputers, mergeComputers, pairingNavigation, parsePairingTarget } from "../../public/pwa/computer-directory.js";
import { useComputerDirectory } from "./useComputerDirectory";
import { createPairingScanner, decodePairingImage, supportsLiveCamera } from "../../public/pwa/pairing-scan.js";
import { consoleOrigin, nativeConsole } from "../../../shared/src/console/console-environment";
import type { WebAuthMode } from "./useWebAuth";
import { cloudDeviceCapabilities, cloudDeviceLastSeen, cloudDevicePlatform, type CloudDevice } from "./cloud-device-directory";
import { useCloudDevices } from "./useCloudDevices";

type Computer = { origin: string; name: string };
export type ComputerToolbarPanel = "tools" | "shortcuts" | "codex";
interface BotHomeMenu {
  anchor: { left: number; centerY: number } | null;
  onOpenBotSettings(): void;
  close(): void;
}
const TOOL_OPTIONS = [
  { id: "refresh", name: "刷新", Icon: RefreshCw },
  { id: "dashboard", name: "进行中的会话", Icon: RunningSessionsIcon },
  { id: "collaboration", name: "群聊列表", Icon: UsersRound },
  { id: "remote", name: "远程桌面", Icon: MonitorUp },
  { id: "theme", name: "皮肤", Icon: Palette },
  { id: "files", name: "文件树", Icon: PanelRight },
  { id: "calendar", name: "日历", Icon: CalendarDays },
  { id: "ai-hub", name: "AI Hub", Icon: LayoutGrid },
  { id: "flow", name: "数字人", Icon: Bot },
  { id: "install", name: "添加到主屏幕", Icon: Smartphone },
] satisfies { id: ComputerToolId; name: string; Icon: typeof RefreshCw }[];

/** The outer /web shell owns this selector, so every workspace switches together. */
export default function ComputerSwitcher({ username, connected, accent, accentText, authMode, activeNodeId, onCloudDeviceChange, selectedPageId, onSelectPage, onUpdatePage, configuration, csrfToken, agentsEntryRequest, onOpenAgents, mobileMenu, hideTrigger = false, toolbarPanel, onCloseToolbarPanel }: {
  username: string;
  connected: boolean;
  accent: string;
  accentText: string;
  authMode: WebAuthMode;
  activeNodeId: string | null;
  onCloudDeviceChange(device: CloudDevice | null): void;
  selectedPageId?: string;
  onSelectPage(page: ComputerPage | null): void;
  onUpdatePage(page: ComputerPage | null): void;
  configuration: ComputerSettingsController;
  csrfToken: string;
  agentsEntryRequest: number;
  onOpenAgents(device?: CloudDevice): void | Promise<void>;
  mobileMenu?: BotHomeMenu;
  hideTrigger?: boolean;
  toolbarPanel?: ComputerToolbarPanel | null;
  onCloseToolbarPanel?: () => void;
}) {
  const root = useRef<HTMLStyleElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const directory = useComputerDirectory(csrfToken, authMode === "local");
  const cloudDirectory = useCloudDevices(authMode === "cloud", csrfToken);
  const computers = directory.computers;
  const [origin, setOrigin] = useState("");
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null);
  const [toolbarOpen, setOpen] = useState(false);
  const [menuView, setView] = useState<"home" | "computers" | "tools">("home");
  const [mobile, setMobile] = useState(false);
  const [position, setPosition] = useState({ top: 48, right: 12 });
  const [dialog, setDialog] = useState<"add" | "rename" | null>(null);
  const [pageDialog, setPageDialog] = useState<{ computer: Computer; page?: ComputerPage } | null>(null);
  const [error, setError] = useState("");
  const [agentsChooserOpen, setAgentsChooserOpen] = useState(false);
  const handledAgentsEntry = useRef(0);
  const [openingCloudDevice, setOpeningCloudDevice] = useState(false);
  const [availability, setAvailability] = useState<Record<string, ComputerAvailability>>({});
  const localCurrent = computers.find(computer => computer.origin === origin);
  const cloudCurrent = cloudDirectory.devices.find(device => device.nodeId === activeNodeId) ?? null;
  const currentName = authMode === "cloud" ? cloudCurrent?.name ?? "选择电脑" : localCurrent?.name ?? "当前电脑";
  const currentStatus = authMode === "cloud"
    ? cloudCurrent ? cloudDeviceLastSeen(cloudCurrent.lastSeenAt, cloudCurrent.online) : "尚未选择电脑"
    : connected ? "当前 · 在线" : "当前 · 未连接";
  const pages = configuration.settings.savedPages ?? [];
  const connectedComputer = localCurrent ?? (origin ? { origin, name: "当前电脑" } : null);
  const selectableComputers = connectedComputer && !computers.some(computer => computer.origin === origin)
    ? [connectedComputer, ...computers] : computers;
  const readingAgentsComputers = authMode === "cloud"
    ? !cloudDirectory.loaded && !cloudDirectory.error : !directory.loaded && !directory.error;
  const toolOptions = mobile || nativeConsole() ? TOOL_OPTIONS.filter(({ id }) => id !== "flow") : TOOL_OPTIONS;
  const mobileAnchor = agentsChooserOpen ? null : mobileMenu?.anchor;
  const openedFromToolbar = Boolean(toolbarPanel);
  const open = !pageDialog && (agentsChooserOpen || openedFromToolbar || (mobileMenu ? Boolean(mobileAnchor) : !hideTrigger && toolbarOpen));
  const closeExternal = mobileMenu?.close;
  const closeMenu = useCallback(() => {
    setOpen(false);
    setAgentsChooserOpen(false);
    closeExternal?.();
    if (openedFromToolbar) onCloseToolbarPanel?.();
  }, [closeExternal, openedFromToolbar, onCloseToolbarPanel]);
  const view = agentsChooserOpen ? "computers" : toolbarPanel ?? (mobileAnchor ? "bot" : menuView);
  useEffect(() => {
    if (!mobileAnchor) return;
    setOpen(false);
    setError("");
  }, [mobileAnchor]);

  useEffect(() => {
    if (authMode !== "cloud" || !activeNodeId || !cloudDirectory.loaded || cloudDirectory.directoryFailed) return;
    const selected = cloudDirectory.devices.find(device => device.nodeId === activeNodeId);
    onCloudDeviceChange(selected ?? null);
  }, [authMode, activeNodeId, cloudDirectory.devices, cloudDirectory.loaded, cloudDirectory.directoryFailed, onCloudDeviceChange]);

  useEffect(() => {
    if (configuration.loaded && selectedPageId) onUpdatePage(configuration.settings.savedPages?.find(page => page.id === selectedPageId) ?? null);
  }, [configuration.loaded, configuration.settings.savedPages, selectedPageId, onUpdatePage]);

  useEffect(() => {
    setOrigin(consoleOrigin());
    setPortalNode(root.current?.closest<HTMLElement>(".web-root") ?? document.body);
    const media = window.matchMedia("(max-width: 600px)");
    const resizeMenu = () => setMobile(media.matches);
    resizeMenu(); media.addEventListener("change", resizeMenu);
    return () => { media.removeEventListener("change", resizeMenu); };
  }, []);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) closeMenu();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { closeMenu(); trigger.current?.focus(); }
      if ((!mobile && !mobileAnchor && !agentsChooserOpen) || event.key !== "Tab") return;
      const controls = menu.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]');
      if (!controls?.length) return;
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === menu.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    const resize = () => {
      if (mobileAnchor) { closeMenu(); return; }
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const menuWidth = Math.min(292, innerWidth - 24);
      setPosition({ top: rect.bottom + 8, right: Math.max(12, Math.min(innerWidth - menuWidth - 12, innerWidth - rect.right)) });
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", resize);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape); window.removeEventListener("resize", resize); };
  }, [open, mobile, mobileAnchor, agentsChooserOpen, closeMenu]);

  useEffect(() => {
    if (!open) return;
    if (mobileAnchor) {
      menu.current?.scrollTo(0, 0);
      menu.current?.focus({ preventScroll: true });
    }
    else menu.current?.querySelector<HTMLElement>("button")?.focus();
  }, [open, view, mobileAnchor]);

  useEffect(() => {
    if (!open || view !== "computers") return;
    const controller = new AbortController();
    const refresh = () => {
      for (const computer of computers) {
        if (computer.origin === origin) continue;
        void probeComputerAvailability(computer.origin, controller.signal).then(status => {
          if (!controller.signal.aborted) setAvailability(current => ({ ...current, [computer.origin]: status }));
        });
      }
    };
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener("online", refresh);
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener("online", refresh); };
  }, [open, view, authMode, computers, origin]);

  const closeDialog = useCallback(() => { setDialog(null); trigger.current?.focus(); }, []);
  const closePageDialog = useCallback(() => {
    setPageDialog(null);
    if (!toolbarPanel) trigger.current?.focus();
  }, [toolbarPanel]);
  const navigate = useCallback(async (raw: string, name: string) => {
    if (nativeConsole()) { await nativeConsole()!.pair(raw); return; }
    const target = parsePairingTarget(raw);
    const connection = { origin: target.origin, name: name.trim() || computers.find(computer => computer.origin === target.origin)?.name || target.hostname };
    const navigation = pairingNavigation(raw, mergeComputers(readComputers(), computers, [connection]), name);
    await directory.add(connection.origin, connection.name);
    location.assign(navigation);
  }, [computers, directory.add]);
  const rename = useCallback(async (name: string) => {
    await directory.rename(consoleOrigin(), name);
    closeDialog();
  }, [closeDialog, directory.rename]);

  async function openLocalComputer(computer: Computer, agentsOnly = false) {
    if (computer.origin === origin) {
      if (agentsOnly) {
        closeMenu();
        await onOpenAgents();
      } else setView("home");
      return;
    }
    try {
      const native = nativeConsole();
      const view = agentsOnly ? "agents" : undefined;
      if (native) await native.switchComputer(computer.origin, view);
      else location.assign(computerNavigation(computer.origin, mergeComputers(readComputers(), computers), view));
    } catch (cause) {
      if (agentsOnly) setAgentsChooserOpen(true);
      setError(cause instanceof Error ? cause.message : "无法打开该电脑");
    }
  }

  async function openCloudComputer(device: CloudDevice) {
    if (openingCloudDevice) return;
    setOpeningCloudDevice(true);
    setError("");
    try {
      await onOpenAgents(device);
      closeMenu();
    } catch (cause) {
      setAgentsChooserOpen(true);
      setError(cause instanceof Error ? cause.message : "无法打开该电脑");
    } finally {
      setOpeningCloudDevice(false);
    }
  }

  async function openAgents() {
    setError("");
    closeExternal?.();
    if (authMode === "cloud") {
      const [onlyDevice] = cloudDirectory.devices;
      if (cloudDirectory.loaded && !cloudDirectory.directoryFailed && cloudDirectory.devices.length === 1 && onlyDevice?.online) {
        await openCloudComputer(onlyDevice);
        return;
      }
      setAgentsChooserOpen(true);
      return;
    }
    if (directory.loaded && !directory.error && selectableComputers.length === 1) {
      await openLocalComputer(selectableComputers[0], true);
      return;
    }
    setAgentsChooserOpen(true);
  }

  useEffect(() => {
    if (!agentsEntryRequest || handledAgentsEntry.current === agentsEntryRequest || readingAgentsComputers || !origin) return;
    handledAgentsEntry.current = agentsEntryRequest;
    void openAgents();
  }, [agentsEntryRequest, readingAgentsComputers, origin, openAgents]);

  async function removeLocalComputer(computer: Computer) {
    const native = nativeConsole();
    const prompt = native?.forgetComputer
      ? `断开并移除“${computer.name}”？再次连接需要这台电脑提供新的配对授权。`
      : `从电脑列表移除“${computer.name}”？`;
    if (!window.confirm(prompt)) return;
    setError("");
    try {
      await native?.forgetComputer?.(computer.origin);
      await directory.remove(computer.origin);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法移除该电脑");
    }
  }

  function editPage(page?: ComputerPage) {
    if (!openedFromToolbar) closeMenu();
    setPageDialog({ computer: connectedComputer ?? { origin, name: "当前电脑" }, page });
  }

  function openPage(page: ComputerPage) {
    closeMenu();
    onSelectPage(page);
  }

  function pageLink(page: ComputerPage) {
    return <div className="computer-menu-row">
      <button type="button" className="computer-menu-item" aria-label={`打开 ${page.name}`}
        aria-current={selectedPageId === page.id ? "true" : undefined} onClick={() => openPage(page)}>
        <Globe size={15} aria-hidden="true" /><span><strong>{page.name}</strong>
          <small>{page.openMode === "current" ? "当前页面" : "新页面"} · {new URL(page.url).hostname}</small></span>
        {page.openMode === "new-tab" && <ExternalLink size={13} aria-hidden="true" />}
      </button>
      <button type="button" className="computer-page-control" aria-label={`编辑 ${page.name}`} disabled={configuration.saving}
        onClick={() => editPage(page)}><Pencil size={15} /></button>
      <button type="button" className="computer-page-control" aria-label={`删除 ${page.name}`} disabled={configuration.saving}
        onClick={() => { void configuration.setSavedPages(pages.filter(item => item.id !== page.id)).catch(() => {}); }}><X size={15} /></button>
    </div>;
  }

  return <>
    <style ref={root}>{STYLES}</style>
    {!hideTrigger && <div className="theme-avatar-with-status">
      <button ref={trigger} type="button" className="theme-avatar" aria-label={`电脑与连接状态（${username}）`} title={username} style={{ border: `1px solid ${accent}`, background: accent, color: accentText }} aria-expanded={open} aria-haspopup="true" onClick={() => {
        const rect = trigger.current!.getBoundingClientRect();
        const menuWidth = Math.min(292, innerWidth - 24);
        setPosition({ top: rect.bottom + 8, right: Math.max(12, Math.min(innerWidth - menuWidth - 12, innerWidth - rect.right)) });
        if (!open) {
          setView("home");
          setError("");
          void configuration.reload();
          if (authMode === "cloud") void cloudDirectory.reload();
          else void directory.reload();
        }
        setOpen(value => !value);
      }}>
        {(username.trim()[0] ?? "?").toUpperCase()}
      </button>
      <span className="theme-avatar-status" data-connected={connected} aria-label={connected ? "已连接" : "未连接"} />
    </div>}
    {open && portalNode && createPortal(<div className={`computer-menu-backdrop${agentsChooserOpen ? " computer-menu-backdrop--agents" : mobileAnchor ? " computer-menu-backdrop--bot" : ""}`} data-toolbar-overlay>
      <div ref={menu} className="computer-menu" tabIndex={mobileAnchor ? -1 : undefined} style={mobileAnchor ? {
        left: Math.max(10, Math.min(mobileAnchor.left, window.innerWidth - 242)),
        top: `clamp(min(220px, 50dvh), ${mobileAnchor.centerY}px, max(100dvh - 220px, 50dvh))`,
      } : agentsChooserOpen || mobile ? undefined : position} role="dialog" aria-modal={agentsChooserOpen || mobile || Boolean(mobileAnchor)}
        aria-label={view === "bot" ? "Bot 菜单" : view === "codex" ? "检测 Codex" : view === "tools" ? "配置顶部工具" : view === "shortcuts" ? "快捷链接" : view === "computers" ? authMode === "cloud" ? "选择云端电脑" : "选择电脑" : "电脑与保存页面"}>
      <div className="computer-menu-grip" aria-hidden="true" />
      {view !== "bot" && <div className="computer-menu-heading">
        {!openedFromToolbar && !mobileMenu && view !== "home" && <button type="button" className="computer-close" aria-label="返回电脑菜单"
          onClick={() => { setError(""); setView("home"); }}><ChevronLeft size={20} /></button>}
        {view === "home" ? <button type="button" className="computer-menu-item computer-current" aria-label={authMode === "cloud" ? "选择云端电脑" : "选择电脑"} onClick={() => setView("computers")}><Monitor size={17} /><span><strong>{currentName}</strong><small>{currentStatus}</small></span><ChevronDown size={16} /></button> : <strong>{
          view === "codex" ? "检测 Codex" : view === "shortcuts" ? "快捷链接" : view === "tools"
            ? mobileMenu ? "配置顶部工具" : `${currentName} · 顶部工具` : authMode === "cloud" ? "选择云端电脑" : "选择电脑"
        }</strong>}
        {(!mobileMenu || agentsChooserOpen) && <button type="button" className="computer-close" aria-label="关闭电脑菜单" onClick={() => { closeMenu(); trigger.current?.focus(); }}><X size={20} /></button>}
      </div>}
      {view === "bot" && mobileMenu && <>
        <button type="button" className="computer-menu-item" aria-label="Agents 会话" disabled={readingAgentsComputers || openingCloudDevice} onClick={() => void openAgents()}>
          <Layers size={17} aria-hidden="true" /><span>{openingCloudDevice ? "正在连接电脑…" : readingAgentsComputers ? "正在读取电脑…" : "Agents 会话"}</span><ChevronRight size={16} aria-hidden="true" />
        </button>
        <button type="button" className="computer-menu-item" onClick={() => { closeMenu(); mobileMenu.onOpenBotSettings(); }}>
          <SlidersHorizontal size={17} aria-hidden="true" /><span>Bot 全局配置</span><ChevronRight size={16} aria-hidden="true" />
        </button>
      </>}
      {view === "computers" && authMode === "cloud" && <>
      {!cloudDirectory.loaded && <p className="computer-save-status" role="status">{cloudDirectory.error ? "云端电脑尚未加载" : "正在发现账号下的电脑…"}</p>}
      {cloudDirectory.devices.map(device => {
        const status = device.online ? "online" : "offline";
        const label = device.online ? "在线" : "离线";
        const capabilities = cloudDeviceCapabilities(device.capabilities);
        const currentDevice = device.nodeId === activeNodeId;
        return <div key={device.nodeId} className="computer-menu-row">
          <button type="button" className="computer-menu-item cloud-device-item" aria-label={`${device.name}，${label}${currentDevice ? "，当前电脑" : ""}`}
            aria-current={currentDevice ? "true" : undefined} disabled={agentsChooserOpen && (!device.online || openingCloudDevice)}
            onClick={async () => {
              if (!agentsChooserOpen) {
                onCloudDeviceChange(device);
                setView("home");
                return;
              }
              await openCloudComputer(device);
            }}>
            <Monitor size={17} aria-hidden="true" /><span><strong>{device.name}</strong>
              <small>{cloudDevicePlatform(device.platform)}{capabilities ? ` · ${capabilities}` : ""}</small>
              <small>{cloudDeviceLastSeen(device.lastSeenAt, device.online)}</small>
            </span><span className="computer-status-dot" data-status={status} role="img" aria-label={label} title={label} />
            {currentDevice && <Check size={16} aria-hidden="true" />}
          </button>
          {(!agentsChooserOpen || cloudDirectory.devices.length > 1) && <button type="button" className="computer-page-control computer-delete-control" aria-label={`删除电脑：${device.name}`} title={`删除电脑：${device.name}`}
            disabled={cloudDirectory.revokingId !== null || openingCloudDevice} onClick={() => {
              if (!window.confirm(`断开并移除“${device.name}”？这台电脑需要在桌面端重新登录后才会回到列表。`)) return;
              void cloudDirectory.revoke(device.id).then(() => {
                if (currentDevice) onCloudDeviceChange(null);
              }).catch(() => undefined);
            }}><Trash2 size={15} /></button>}
        </div>;
      })}
      {cloudDirectory.loaded && !cloudDirectory.error && cloudDirectory.devices.length === 0 && <p className="cloud-device-empty">还没有接入电脑。</p>}
      {!mobileMenu && <>
      <p className="cloud-device-note">在另一台电脑登录 AgentRoam 后自动出现。</p>
      <div className="computer-menu-divider" />
      <button type="button" className="computer-menu-item" disabled={cloudDirectory.refreshing} onClick={() => { void cloudDirectory.reload(); }}>
        <RefreshCw size={16} aria-hidden="true" /><span>{cloudDirectory.refreshing ? "正在刷新…" : "刷新云端电脑"}</span>
      </button>
      </>}
      {cloudDirectory.error && <p className="computer-error" role="alert">{cloudDirectory.error}</p>}
      </>}
      {view === "computers" && authMode === "local" && <>
      {!directory.loaded && <p className="computer-save-status" role="status">{directory.error ? "电脑列表尚未加载" : "正在读取电脑列表…"}</p>}
      {selectableComputers.map(computer => {
        const status = computer.origin === origin ? connected ? "online" : "offline" : availability[computer.origin] ?? "checking";
        const label = status === "online" ? "在线" : status === "offline" ? "无法连接" : "检测中";
        return <div key={computer.origin} className="computer-menu-row">
        <button type="button" className="computer-menu-item" data-computer-origin={computer.origin}
          aria-label={`${computer.name}，${label}${computer.origin === origin ? "，当前电脑" : ""}`}
          aria-current={computer.origin === origin ? "true" : undefined}
          onClick={() => { setError(""); void openLocalComputer(computer, agentsChooserOpen); }}>
          <Monitor size={17} aria-hidden="true" /><span><strong>{computer.name}</strong><small>{computer.origin}</small></span><span className="computer-status-dot" data-status={status} role="img" aria-label={label} title={label} />{computer.origin === origin && <Check size={16} aria-hidden="true" />}
        </button>
        {computer.origin !== origin && (!agentsChooserOpen || selectableComputers.length > 1) && <button type="button" className="computer-page-control computer-delete-control" aria-label={`删除电脑：${computer.name}`} title={`删除电脑：${computer.name}`} disabled={directory.saving} onClick={() => void removeLocalComputer(computer)}><Trash2 size={15} /></button>}
        </div>;
      })}
      {agentsChooserOpen && directory.error && <>
        <p className="computer-error" role="alert">{directory.error}</p>
        <button type="button" className="computer-menu-item" onClick={() => void directory.reload()}><RefreshCw size={16} /><span>重新加载电脑列表</span></button>
      </>}
      {!mobileMenu && !agentsChooserOpen && <>
      <div className="computer-menu-divider" />
      <button type="button" className="computer-menu-item" disabled={!directory.loaded || directory.saving} onClick={() => {
        const native = nativeConsole();
        if (native) void native.scan().catch(cause => setError((cause as Error).message));
        else { closeMenu(); setDialog("add"); }
      }}><Plus size={17} aria-hidden="true" /><span>扫码添加电脑</span></button>
      <button type="button" className="computer-menu-item" disabled={!directory.loaded || directory.saving || !localCurrent} onClick={() => { closeMenu(); setDialog("rename"); }}><Pencil size={16} aria-hidden="true" /><span>修改当前电脑名称</span></button>
      {directory.error && <><p className="computer-error" role="alert">{directory.error}</p><button type="button" className="computer-menu-item" onClick={() => { void directory.reload(); }}><RefreshCw size={16} /><span>重新加载电脑列表</span></button></>}
      </>}
      </>}
      {view === "home" && authMode === "cloud" && <>
        <div className="computer-menu-label">云端电脑</div>
        <button type="button" className="computer-menu-item" onClick={() => setView("computers")}>
          <Monitor size={17} aria-hidden="true" /><span><strong>{currentName}</strong><small>{currentStatus} · {username}</small></span><ChevronRight size={16} aria-hidden="true" />
        </button>
        <p className="cloud-device-note">电脑由服务器账号自动发现。Bot 的操作权限在 Bot 全局配置中设置。</p>
        {!mobileMenu && <><div className="computer-menu-divider" />
        <button type="button" className="computer-menu-item" onClick={() => setView("tools")}><SlidersHorizontal size={17} /><span>配置顶部工具</span><ChevronRight size={16} /></button></>}
      </>}
      {view === "home" && authMode === "local" && <>
        <CodexSharingStatus csrfToken={csrfToken} />
      </>}
      {(view === "shortcuts" || (view === "home" && authMode === "local")) && <>
        <div className="computer-menu-label computer-pages-heading"><span>{view === "shortcuts" ? "已保存" : "保存的页面"}</span>
          <button type="button" className="computer-page-control" aria-label={view === "shortcuts" ? "添加快捷链接" : "添加页面"} disabled={!configuration.loaded || configuration.saving}
            onClick={() => editPage()}><Plus size={17} /></button>
        </div>
        {view === "home" && <button type="button" className="computer-menu-item" aria-current={!selectedPageId ? "true" : undefined}
          onClick={() => { closeMenu(); onSelectPage(null); }}>
          <MessagesSquare size={17} /><span>电脑会话</span>{!selectedPageId && <Check size={16} />}
        </button>}
        {pages.map(page => <div key={page.id}>{pageLink(page)}</div>)}
        {view === "shortcuts" && configuration.loaded && pages.length === 0 && <p className="computer-save-status">暂无快捷链接</p>}
        {view === "home" && <>
          <div className="computer-menu-divider" />
          <button type="button" className="computer-menu-item" onClick={() => setView("tools")}>
            <SlidersHorizontal size={17} /><span>配置顶部工具</span><ChevronRight size={16} />
          </button>
        </>}
      </>}
      {view === "codex" && (authMode === "cloud"
        ? <p className="computer-save-status" role="status">请先选择电脑并进入它的 Agents 会话。</p>
        : <CodexSharingStatus csrfToken={csrfToken} checkOnly computerName={connectedComputer?.name} />)}
      {view === "tools" && <div className="computer-tools-list">
        {toolOptions.map(({ id, name, Icon }) => <label key={id} className="computer-tool-option"><Icon size={17} aria-hidden="true" /><span>{name}</span><input type="checkbox" aria-label={`显示${name}`} checked={configuration.settings.visibleTools.includes(id)} disabled={!configuration.loaded || configuration.saving} onChange={event => {
          const tools = configuration.settings.visibleTools;
          void configuration.setVisibleTools(event.target.checked ? [...tools, id] : tools.filter(tool => tool !== id)).catch(() => {});
        }} /></label>)}
      </div>}
      {(view === "home" || view === "tools" || view === "shortcuts") && <p className="computer-save-status" role="status">{!configuration.loaded ? configuration.error ? "配置尚未加载" : "正在读取电脑配置…" : configuration.saving ? "正在保存…" : configuration.notice}</p>}
      {configuration.error && (view === "home" || view === "tools" || view === "shortcuts") && <><p className="computer-error" role="alert">{configuration.error}</p><button type="button" className="computer-menu-item" onClick={() => { void configuration.reload(); }}><RefreshCw size={16} /><span>重新加载配置</span></button></>}
      {error && <p className="computer-error" role="alert">{error}</p>}
    </div></div>, portalNode)}
    {dialog && authMode === "local" && portalNode && createPortal(<ComputerDialog mode={dialog} currentName={localCurrent?.name || ""} onClose={closeDialog} onNavigate={navigate} onRename={rename} />, portalNode)}
    {pageDialog && portalNode && createPortal(<ComputerPageDialog computerName={pageDialog.computer.name} page={pageDialog.page} onClose={closePageDialog} onSave={async page => {
      if (pageDialog.page && !pages.some(item => item.id === page.id)) throw new Error("这个页面已在其他设备删除，请重新添加。");
      await configuration.setSavedPages(pageDialog.page ? pages.map(item => item.id === page.id ? page : item) : [...pages, page]);
      closePageDialog();
    }} />, portalNode)}
  </>;
}

function ComputerDialog({ mode, currentName, onClose, onNavigate, onRename }: {
  mode: "add" | "rename";
  currentName: string;
  onClose: () => void;
  onNavigate: (raw: string, name: string) => Promise<void>;
  onRename: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(mode === "rename" ? currentName : "");
  const nameRef = useRef(name);
  nameRef.current = name;
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [liveCamera, setLiveCamera] = useState(false);
  const [readingPhoto, setReadingPhoto] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const photoGeneration = useRef(0);
  const nameInput = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const scanner = useRef<ReturnType<typeof createPairingScanner> | null>(null);
  const connect = useCallback(async (raw: string) => {
    setSubmitting(true);
    scanner.current?.stop(); setScanning(false); setError("");
    try { await onNavigate(raw, nameRef.current); }
    catch (cause) { setError((cause as Error).message); }
    finally { setSubmitting(false); }
  }, [onNavigate]);

  useEffect(() => {
    setLiveCamera(supportsLiveCamera());
    if (mode === "rename") nameInput.current?.focus();
    else panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key !== "Tab") return;
      const controls = panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)');
      if (!controls?.length) return;
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    const hidden = () => { if (document.hidden) setScanning(false); };
    document.addEventListener("keydown", escape);
    document.addEventListener("visibilitychange", hidden);
    if (mode === "add" && video.current) scanner.current = createPairingScanner(video.current, connect, (message: string) => { setScanning(false); setError(message); });
    return () => { photoGeneration.current++; document.removeEventListener("keydown", escape); document.removeEventListener("visibilitychange", hidden); scanner.current?.dispose(); scanner.current = null; };
  }, [mode, connect, onClose]);

  return <div className="computer-dialog-backdrop" data-toolbar-overlay onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={panel} className="computer-dialog" role="dialog" aria-modal="true" aria-labelledby="computer-dialog-title">
      <div className="computer-dialog-heading"><h2 id="computer-dialog-title">{mode === "add" ? "添加电脑" : "修改电脑名称"}</h2><button type="button" className="computer-close" aria-label="关闭" onClick={onClose}><X size={20} /></button></div>
      <form onSubmit={async event => {
        event.preventDefault();
        if (submitting) return;
        if (mode === "add") await connect(link);
        else {
          setSubmitting(true);
          try { await onRename(name.trim()); }
          catch (cause) { setError((cause as Error).message); }
          finally { setSubmitting(false); }
        }
      }}>
        <label htmlFor="computer-name">电脑名称{mode === "add" ? "（选填）" : ""}</label>
        <input ref={nameInput} id="computer-name" maxLength={60} value={name} required={mode === "rename"} disabled={submitting} onChange={event => setName(event.target.value)} placeholder="例如：A 电脑 / 家里的电脑" autoComplete="off" />
        {mode === "add" && <>
          <p className="computer-hint">扫描另一台电脑上的 AgentRoam 授权二维码，连接后会保留已有电脑。</p>
          <input ref={photoInput} type="file" accept="image/*" capture="environment" hidden aria-label="拍摄授权二维码" onChange={async event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file) return;
            const attempt = ++photoGeneration.current;
            scanner.current?.stop(); setScanning(false); setReadingPhoto(true); setError("");
            try { const raw = await decodePairingImage(file); if (attempt === photoGeneration.current) connect(raw); }
            catch (cause) { if (attempt === photoGeneration.current) setError((cause as Error).message); }
            finally { if (attempt === photoGeneration.current) setReadingPhoto(false); }
          }} />
          <video ref={video} playsInline muted hidden={!scanning} aria-label="扫码相机画面" />
          <button className="computer-action" type="button" disabled={readingPhoto} onClick={() => {
            setError("");
            if (scanning) { scanner.current?.stop(); setScanning(false); }
            else if (!supportsLiveCamera()) photoInput.current?.click();
            else { setScanning(true); void scanner.current?.start(); }
          }}><Camera size={17} aria-hidden="true" />{readingPhoto ? "正在识别二维码…" : scanning ? "取消扫码" : liveCamera ? "打开相机扫码" : "拍照扫码"}</button>
          {liveCamera && <button className="computer-action" type="button" disabled={readingPhoto} onClick={() => { scanner.current?.stop(); setScanning(false); photoInput.current?.click(); }}>拍照识别二维码</button>}
          <label htmlFor="computer-link">或粘贴授权二维码链接</label>
          <input id="computer-link" value={link} onChange={event => setLink(event.target.value)} placeholder="http(s)://…/pair#pair=…" autoComplete="off" spellCheck={false} />
        </>}
        {error && <p className="computer-error" role="alert">{error}</p>}
        <button className="computer-action computer-primary" type="submit" disabled={submitting || (mode === "add" ? !link.trim() || readingPhoto : !name.trim())}>{mode === "add" ? "连接这台电脑" : submitting ? "正在保存…" : "保存名称"}</button>
      </form>
    </section>
  </div>;
}

const STYLES = `
.computer-menu-backdrop--agents{background:color-mix(in srgb,var(--ui-text) 20%,transparent)}
@media(min-width:601px){.computer-menu-backdrop--agents .computer-menu{left:50%;top:50%;transform:translate(-50%,-50%);width:min(390px,calc(100vw - 24px));padding:12px}}
.computer-menu-backdrop{position:fixed;inset:0;z-index:10000}
.computer-menu-heading{display:flex;align-items:center;gap:4px;padding:2px 4px}.computer-menu-heading>strong{flex:1;min-width:0;font-size:14px;font-weight:500;overflow-wrap:anywhere}.computer-menu-heading>.computer-current{flex:1;min-width:0}.computer-menu-heading>.computer-close{flex-shrink:0}
.computer-menu-grip{display:none}.computer-pages-heading{display:flex;align-items:center;justify-content:space-between}.computer-tool-option{display:flex;align-items:center;gap:12px;min-height:44px;padding:8px 12px;cursor:pointer}.computer-tool-option span{flex:1;font-size:14px}.computer-tool-option input{width:18px;height:18px;accent-color:var(--ui-tab-accent,#7aa2f7)}.computer-tool-option svg{flex-shrink:0}.computer-save-status{margin:6px 10px 2px;line-height:18px;color:var(--ui-muted-text,#999dab);font-size:12px}.computer-save-status:empty{display:none}.computer-menu button:disabled,.computer-tool-option:has(input:disabled){opacity:.55;cursor:default}
@media(max-width:600px){.computer-menu-backdrop{background:#0006}.computer-menu-backdrop .computer-menu{top:auto;bottom:0;left:0;right:0;width:100%;max-height:calc(100dvh - 64px);border-radius:18px 18px 0 0;padding:9px 10px calc(14px + env(safe-area-inset-bottom,0px));overscroll-behavior:contain}.computer-menu-grip{display:block;width:32px;height:4px;border-radius:4px;background:var(--ui-tabbar-border,#303442);margin:0 auto 10px}.computer-menu .computer-page-control,.computer-menu .computer-close{width:44px;height:44px;flex-basis:44px}.computer-menu .computer-menu-item{min-height:44px}}
.computer-menu,.computer-dialog{background:var(--ui-tree-bg,#121218);color:var(--ui-text,#e8e8ee);border:1px solid var(--ui-tabbar-border,#303442);border-radius:12px;box-shadow:0 12px 40px #0006;font-family:system-ui,sans-serif}
.computer-menu{position:fixed;z-index:10000;width:min(292px,calc(100vw - 24px));padding:7px;box-sizing:border-box;max-height:calc(100dvh - 76px);overflow-y:auto}
.computer-menu-backdrop--bot{background:color-mix(in srgb, var(--ui-text) 14%, transparent)}
.computer-menu-backdrop--bot .computer-menu{right:10px;bottom:auto;width:auto;max-width:330px;max-height:min(420px, calc(100dvh - 24px));transform:translateY(-50%);border-radius:18px;padding:8px;background:color-mix(in srgb,var(--ui-tree-bg) 92%,transparent);backdrop-filter:blur(20px);box-shadow:0 12px 32px #0003;overscroll-behavior:contain}
.computer-menu-backdrop--bot .computer-menu:focus{outline:none}
.computer-menu-backdrop--bot .computer-menu-heading{position:sticky;top:-8px;z-index:1;background:var(--ui-tree-bg,#121218)}
.computer-menu-backdrop--bot .computer-menu-grip{display:none}
.computer-menu-backdrop--bot .computer-menu-heading>strong{font-size:16px;font-weight:650;padding-inline:5px}
.computer-menu-backdrop--bot .computer-menu-item{min-height:44px;padding:7px 8px}
.computer-menu-backdrop--bot .computer-menu-item span{overflow-wrap:anywhere}
.computer-menu-label{padding:7px 9px;color:var(--ui-muted-text,#999dab);font-size:12px}.computer-menu-divider{height:1px;background:var(--ui-tabbar-border,#303442);margin:6px}
.computer-menu-row{display:flex;align-items:center;min-width:0;border-radius:8px}
.computer-page-row{padding-left:20px}
.computer-page-control{display:grid;place-items:center;flex:0 0 30px;width:30px;height:36px;border:0;border-radius:6px;color:var(--ui-muted-text,#999dab);background:transparent;cursor:pointer}
.computer-delete-control{margin-inline-end:8px}
.computer-menu-item{display:flex;align-items:center;gap:10px;width:100%;padding:10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.computer-menu-item svg{flex-shrink:0}.computer-menu-item span{flex:1;min-width:0;font-size:13px}.computer-menu-item strong{display:block;font-weight:500;overflow-wrap:anywhere}.computer-menu-item small{display:block;color:var(--ui-muted-text,#999dab);font-size:11px;font-weight:400;overflow-wrap:anywhere;margin-top:3px}
.cloud-device-note,.cloud-device-empty{margin:8px 10px;color:var(--ui-muted-text,#999dab);font-size:12px;line-height:1.55}.cloud-device-empty{padding:12px;border:1px dashed var(--ui-tabbar-border,#303442);border-radius:10px;text-align:center}.cloud-device-item small+small{margin-top:1px}
.computer-menu-item[aria-current=true],.computer-menu-row:has(>.computer-menu-item[aria-current=true]){background:color-mix(in srgb,var(--ui-tab-accent,#7aa2f7) 9%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ui-tab-accent,#7aa2f7) 22%,transparent)}
.computer-menu-item[aria-current=true]>svg{color:var(--ui-tab-accent,#7aa2f7)}.computer-menu-item[aria-current=true]>span{font-weight:600}
.computer-menu-row>.computer-menu-item{flex:1;min-width:0;background:transparent;box-shadow:none}
.computer-menu-item:focus-visible,.computer-page-control:focus-visible,.computer-close:focus-visible{outline:2px solid var(--ui-tab-accent,#7aa2f7);outline-offset:-2px}
@media(hover:hover){
  .computer-menu-item:hover,.computer-menu-row:hover{background:color-mix(in srgb,var(--ui-text,#e8e8ee) 5%,transparent)}
  .computer-menu-item[aria-current=true]:hover,.computer-menu-row:has(>.computer-menu-item[aria-current=true]):hover{background:color-mix(in srgb,var(--ui-tab-accent,#7aa2f7) 12%,transparent)}
  .computer-menu-row>.computer-menu-item:hover{background:transparent}
  .computer-page-control:hover{background:color-mix(in srgb,var(--ui-text,#e8e8ee) 7%,transparent);color:var(--ui-text,#e8e8ee)}
}
.computer-menu-item .computer-status-dot{width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:var(--ui-connection-text,#777b8c)}.computer-status-dot[data-status=online]{background:var(--ui-success,#7dcf96)}.computer-status-dot[data-status=offline]{background:var(--ui-error,#f7768e)}
.computer-dialog-backdrop{position:fixed;inset:0;z-index:10001;background:#0008;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
.computer-dialog{width:100%;max-width:400px;max-height:calc(100dvh - 32px);overflow-y:auto;padding:20px;box-sizing:border-box}.computer-dialog-heading{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}.computer-dialog h2{margin:0;font-size:18px;font-weight:500}.computer-close{display:grid;place-items:center;border:0;background:transparent;color:inherit;width:36px;height:36px;cursor:pointer}
.computer-dialog label{display:block;font-size:13px;margin:16px 0 8px}.computer-dialog input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid var(--ui-panel-input-border,#30303a);border-radius:8px;background:var(--ui-panel-input-bg,#0f0f15);color:inherit;font:inherit;font-size:16px}.computer-dialog video{width:100%;max-height:240px;border-radius:8px;background:#000;margin:4px 0}.computer-dialog video[hidden]{display:none}
.computer-dialog select{width:100%;padding:11px 8px;border:1px solid var(--ui-panel-input-border,#30303a);border-radius:8px;background:var(--ui-panel-input-bg,#0f0f15);color:inherit;font:inherit;font-size:14px}
.computer-hint{color:var(--ui-muted-text,#999dab);font-size:13px;line-height:1.7}.computer-action{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;padding:12px;margin-top:12px;border:1px solid var(--ui-panel-input-border,#30303a);border-radius:8px;background:var(--ui-tab-bg,#1b1e28);color:inherit;font:inherit;cursor:pointer}.computer-primary{background:var(--ui-tab-accent,#7aa2f7);color:var(--ui-root-bg,#0b0b10);border-color:transparent}.computer-action:disabled{opacity:.45;cursor:default}.computer-error{font-size:13px;line-height:1.6;color:var(--ui-danger,#ffb2a7);padding:0 8px}
@media(pointer:coarse){.computer-menu-item{min-height:44px}.computer-close{width:44px;height:44px}.computer-page-control{height:44px;flex-basis:36px;width:36px}}
`;
