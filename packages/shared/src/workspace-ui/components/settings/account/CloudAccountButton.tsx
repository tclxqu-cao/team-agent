import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Cloud, CloudOff, LoaderCircle, LogIn, LogOut, Monitor, Server, UserRound, X } from "lucide-react";
import type { CloudAccountStatus } from "../../../lib/connection/shared-service";
import type { DesktopWorkspaceAccount } from "../../../SharedServiceRoot";
import { popoverTop } from "../../../../web-console/shell/popover-position";
import { SidebarModelQuotaMenu } from "../models/SidebarModelQuotas";
import SidebarAccountDialog from "./SidebarAccountDialog";
import CloudAccountAuthForm from "./CloudAccountAuthForm";
import { openDesktopWorkspace, readDesktopWorkspaceScope } from "../../../lib/connection/desktop-workspace";

const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export default function CloudAccountButton({
  labelled = false, sidebar = false, accountName, accountAvatarUrl, desktopAccount, onOpenDevices, devicePickerOpen, onDevicePickerChange,
  onLogout,
}: {
  labelled?: boolean;
  sidebar?: boolean;
  accountName?: string;
  accountAvatarUrl?: string;
  desktopAccount?: DesktopWorkspaceAccount;
  onOpenDevices?(): void;
  onLogout?(): Promise<void>;
  devicePickerOpen?: boolean;
  onDevicePickerChange?(open: boolean): void;
}) {
  const [available] = useState(() => typeof window !== "undefined"
    && typeof window.sharedServiceApi?.cloudAccountStatus === "function");
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [standaloneDevicesOpen, setStandaloneDevicesOpen] = useState(false);
  const devicesOpen = devicePickerOpen ?? standaloneDevicesOpen;
  const setDevicesOpen = onDevicePickerChange ?? setStandaloneDevicesOpen;
  const [standaloneStatus, setStatus] = useState<CloudAccountStatus | null>(null);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string>();
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const status = desktopAccount ? desktopAccount.account : standaloneStatus;
  const onAccountChange = desktopAccount?.onAccountChange;
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const scope = available ? readDesktopWorkspaceScope(window.location?.search ?? "") : undefined;
  const applyStatus = useCallback((next: CloudAccountStatus) => {
    if (onAccountChange) onAccountChange(next);
    else setStatus(next);
  }, [onAccountChange]);
  const close = useCallback(() => { setOpen(false); trigger.current?.focus(); }, []);
  const dismissSidebar = () => {
    setMenuOpen(false);
    trigger.current?.focus();
  };

  useEffect(() => {
    const api = typeof window === "undefined" ? undefined : window.sharedServiceApi;
    if (onAccountChange || !api || typeof api.cloudAccountStatus !== "function") return;
    let active = true;
    void api.cloudAccountStatus().then(value => {
      if (active) applyStatus(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [applyStatus, onAccountChange]);

  useEffect(() => {
    if (!devicesOpen || !available) return;
    let active = true;
    setDirectoryLoading(true);
    void window.sharedServiceApi.cloudAccountStatus().then(value => {
      if (active) applyStatus(value);
    }).catch(() => undefined).finally(() => {
      if (active) setDirectoryLoading(false);
    });
    return () => { active = false; };
  }, [applyStatus, available, devicesOpen]);

  useBrowserLayoutEffect(() => {
    const button = trigger.current;
    const panel = menu.current;
    if (!menuOpen || !button || !panel) return;

    const reposition = () => {
      const anchor = button.getBoundingClientRect();
      const width = panel.offsetWidth;
      const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
      panel.style.left = `${left}px`;
      panel.style.top = `${popoverTop(anchor, panel.offsetHeight, window.innerHeight)}px`;
      panel.style.setProperty("--sidebar-account-submenu-width", `${window.innerWidth - left - width - 8}px`);
    };

    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(panel);
    if (button.parentElement) observer.observe(button.parentElement);
    window.addEventListener("resize", reposition);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    menu.current?.querySelector("button")?.focus({ preventScroll: true });
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMenuOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [menuOpen]);

  if (!available && !sidebar) return null;
  const signedIn = available ? Boolean(status?.loggedIn) : Boolean(accountName);
  const Icon = sidebar ? UserRound : signedIn ? Cloud : CloudOff;
  const accountLabel = signedIn ? status?.displayName?.trim() || accountName?.trim() || "已登录" : "我的账号";
  const avatarUrl = status?.avatarUrl || accountAvatarUrl;
  const initial = Array.from(accountLabel)[0]?.toUpperCase();
  const label = sidebar ? accountLabel : "服务器账号";
  const localDevice = status?.directory?.devices.find(device => device.id === status.deviceId);
  const localSelected = !scope || scope.target === status?.deviceId;
  const selectedDevice = status?.directory?.devices.find(device => device.id === scope?.target);
  const quotaDeviceName = !scope || localSelected ? "本机" : scope.target === "cloud" ? "服务器" : selectedDevice?.name || "所选电脑";
  const AccountActionIcon = signedIn ? Cloud : LogIn;
  const showDevices = () => {
    dismissSidebar();
    if (onOpenDevices) { onOpenDevices(); return; }
    setDevicesOpen(true);
  };
  const logout = async () => {
    setLogoutPending(true);
    setLogoutError("");
    try {
      if (available) applyStatus(await window.sharedServiceApi.cloudAccountLogout());
      else await onLogout?.();
      dismissSidebar();
    } catch (error) {
      setLogoutError(error instanceof Error ? error.message : "退出失败，请重试");
    } finally {
      setLogoutPending(false);
    }
  };
  return <>
    <button
      type="button"
      ref={trigger}
      className="ui-icon-button desktop-app-action cloud-account-trigger"
      title={label}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={open || menuOpen}
      aria-controls={menuOpen ? menuId : undefined}
      data-signed-in={sidebar && signedIn ? "true" : undefined}
      onClick={() => sidebar ? setMenuOpen(value => !value) : setOpen(true)}
    >
      {sidebar && signedIn ? <>
        <span className="sidebar-account-avatar" aria-hidden="true">
          {avatarUrl && avatarUrl !== failedAvatarUrl
            ? <img src={avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailedAvatarUrl(avatarUrl)} />
            : initial}
        </span>
        <span className="sidebar-account-name">{label}</span>
      </> : <Icon size={sidebar ? 14 : 17} aria-hidden="true" />}
      {labelled && <span className="desktop-header-action-label">{label}</span>}
      {!sidebar && status?.loggedIn && <span className="cloud-account-online-dot" aria-hidden="true" />}
    </button>
    {menuOpen && createPortal(<div ref={menu} id={menuId} className="sidebar-account-menu" role="dialog" aria-label="我的账号"
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) setMenuOpen(false);
      }}>
      <SidebarModelQuotaMenu deviceName={available ? quotaDeviceName : undefined} />
      {signedIn && (available || onOpenDevices) && <button type="button" onClick={showDevices}>
        <Monitor size={15} aria-hidden="true" />设备切换
      </button>}
      {(available || !signedIn) && <button type="button" onClick={() => { dismissSidebar(); setOpen(true); }}>
        <AccountActionIcon size={15} aria-hidden="true" />{signedIn ? "服务器账号" : "登录"}
      </button>}
      {signedIn && (available || onLogout) && <button type="button" disabled={logoutPending} onClick={() => void logout()}>
        <LogOut size={15} aria-hidden="true" />{logoutPending ? "正在退出…" : "退出登录"}
      </button>}
      {logoutError && <p role="alert">{logoutError}</p>}
    </div>, document.body)}
    {devicesOpen && signedIn && <SidebarAccountDialog title="设备切换" onClose={() => setDevicesOpen(false)}>
      <div className="workspace-device-options">
        <button type="button" aria-pressed={localSelected} onClick={() => {
          if (!scope) setDevicesOpen(false);
          else openDesktopWorkspace();
        }}>
          <Monitor size={16} aria-hidden="true" />
          <span>{localDevice?.name || status?.deviceName || "当前电脑"}（本机）
            <small>{localDevice?.origin || "本地连接 · 公网地址尚未就绪"}</small>
          </span>
          {localSelected && <Check size={15} aria-hidden="true" />}
        </button>
        {status?.loggedIn && status.directory?.devices.filter(device => device.id !== status.deviceId).map(device => <button
          key={device.id} type="button" disabled={!device.online} aria-pressed={scope?.target === device.id}
          onClick={() => {
            if (scope?.target === device.id) setDevicesOpen(false);
            else if (status.accountId) openDesktopWorkspace({ accountId: status.accountId, target: device.id });
          }}>
          <Monitor size={16} aria-hidden="true" /><span>{device.name}{device.origin && <small>{device.origin}</small>}</span>
          {!device.online ? <small>离线</small> : scope?.target === device.id && <Check size={15} />}
        </button>)}
        {directoryLoading ? <p role="status">正在刷新设备目录…</p>
          : !status?.directory && <p role="status">暂时无法读取设备目录</p>}
      </div>
    </SidebarAccountDialog>}
    {open && !available && <SidebarAccountDialog title="服务器账号" onClose={close}>
      <p>{accountName || "请在 AgentRoam 桌面端登录账号。"}</p>
    </SidebarAccountDialog>}
    {open && available && createPortal(
      <CloudAccountDialog
        initial={status}
        onClose={close}
        onStatus={applyStatus}
      />,
      document.body,
    )}
  </>;
}

function CloudAccountDialog({
  initial,
  onClose,
  onStatus,
}: {
  initial: CloudAccountStatus | null;
  onClose(): void;
  onStatus(status: CloudAccountStatus): void;
}) {
  const [status, setStatus] = useState(initial);
  const [busy, setBusy] = useState<"loading" | "auth" | "logout" | null>("loading");
  const [error, setError] = useState("");
  const panel = useRef<HTMLElement>(null);

  const apply = useCallback((next: CloudAccountStatus) => {
    setStatus(next);
    onStatus(next);
  }, [onStatus]);

  const refresh = useCallback(async () => {
    setBusy("loading");
    setError("");
    try {
      apply(await window.sharedServiceApi.cloudAccountStatus());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取服务器账号状态");
    } finally {
      setBusy(null);
    }
  }, [apply]);

  useEffect(() => {
    void refresh();
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLElement>("input, button")?.focus();
    return () => { previous?.focus(); };
  }, [refresh]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [busy, onClose]);

  const logout = async () => {
    setBusy("logout");
    setError("");
    try {
      apply(await window.sharedServiceApi.cloudAccountLogout());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "退出云端账号失败");
    } finally {
      setBusy(null);
    }
  };

  return <div className="cloud-account-backdrop" onPointerDown={event => {
    if (event.currentTarget === event.target && !busy) onClose();
  }}>
    <section ref={panel} className="cloud-account-dialog" role="dialog" aria-modal="true" aria-labelledby="cloud-account-title">
      <header>
        <div>
          <span className="cloud-account-kicker">AGENTROAM CLOUD</span>
          <h2 id="cloud-account-title">服务器账号</h2>
        </div>
        <button type="button" className="ui-icon-button" aria-label="关闭服务器账号" disabled={Boolean(busy)} onClick={onClose}><X size={18} /></button>
      </header>

      {busy === "loading" && <div className="cloud-account-loading"><LoaderCircle className="spin" size={22} /><span>正在读取本机登录状态…</span></div>}

      {status?.loggedIn && busy !== "loading" && <div className="cloud-account-session">
        <div className="cloud-account-device">
          <span className="cloud-account-device-icon"><Server size={18} /></span>
          <span><strong>{status.deviceName || "这台电脑"}</strong><small>{status.platform || "AgentRoam device"}</small></span>
          <span className="cloud-account-connected"><Check size={13} />已绑定</span>
        </div>
        <dl>
          <div><dt>服务器</dt><dd>{status.serverUrl}</dd></div>
          <div><dt>账号</dt><dd>{status.accountId}</dd></div>
          <div><dt>节点</dt><dd>{status.nodeId}</dd></div>
        </dl>
        <button type="button" className="cloud-account-secondary" disabled={Boolean(busy)} onClick={() => void refresh()}>刷新状态</button>
        <button type="button" className="cloud-account-danger" disabled={Boolean(busy)} onClick={() => void logout()}>
          {busy === "logout" ? <LoaderCircle className="spin" size={15} /> : <LogOut size={15} />}
          {busy === "logout" ? "正在退出…" : "退出并撤销这台电脑"}
        </button>
      </div>}

      {!status?.loggedIn && busy !== "loading" && <CloudAccountAuthForm status={status} onStatus={next => {
        apply(next);
        if (next.loggedIn) onClose();
      }}
        onBusy={pending => { if (pending) setError(""); setBusy(pending ? "auth" : null); }} />}

      {status?.error && <p className="cloud-account-error" role="alert">{status.error}</p>}
      {error && <p className="cloud-account-error" role="alert">{error}</p>}
    </section>
  </div>;
}
