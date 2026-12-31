import { ArrowUpRight, CircleCheck, Info, Keyboard, Monitor, MonitorPlay, RefreshCw, ScreenShare } from "lucide-react";
import { type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  desktopRemoteClient, type RemoteDesktopAction, type RemoteDesktopStatus, type RemotePermission,
} from "../remote-desktop-client";
import { WebRemoteDesktopContext } from "../browser-live-header-context";
import "./desktop-live-settings.css";

interface DesktopLiveSettingsProps {
  onboarding?: boolean;
  footerAction?: ReactNode;
}

/** Only mounted during first-run guidance or while General settings are visible. */
export default function DesktopLiveSettings({ api, ...props }: DesktopLiveSettingsProps & { api?: Parameters<typeof desktopRemoteClient>[0] }) {
  const webClient = useContext(WebRemoteDesktopContext);
  const client = useMemo(() => (
    typeof api?.desktopLiveGetStatus === "function" ? desktopRemoteClient(api) : webClient
  ), [api, webClient]);
  const [status, setStatus] = useState<RemoteDesktopStatus | null>(null);
  const [pending, setPending] = useState<RemoteDesktopAction | null>(null);
  const [error, setError] = useState("");
  const revision = useRef(0);

  useEffect(() => {
    if (!client) return;
    const initial = ++revision.current;
    void client.read().then(next => {
      if (revision.current === initial) setStatus(next);
    }).catch(reason => {
      if (revision.current === initial) setError(reason instanceof Error ? reason.message : "无法读取远程桌面状态");
    });
    const unsubscribe = client.subscribe?.(next => {
      revision.current++;
      setStatus(next);
    });
    return () => { revision.current++; unsubscribe?.(); };
  }, [client]);

  const available = status?.supported && status.installed;
  const needsPermission = status?.platform !== "win32" && status?.enabled && (!status.screen || !status.accessibility);
  useEffect(() => {
    if (!client || !available || pending) return;
    let active = true;
    let checking = false;
    const check = async (probe: boolean) => {
      if (checking) return;
      checking = true;
      const current = revision.current;
      try {
        const next = await (probe ? client.act("recheck") : client.read());
        if (active && current === revision.current) setStatus(next);
      } catch { /* Manual checks expose errors; background checks stay quiet. */ }
      finally { checking = false; }
    };
    const onFocus = () => void check(Boolean(status?.enabled));
    window.addEventListener("focus", onFocus);
    // IPC pushes changes. Web clients also need to refresh the connection badge.
    const timer = needsPermission || !client.subscribe
      ? window.setInterval(() => void check(Boolean(needsPermission)), needsPermission ? 3000 : 2000) : undefined;
    return () => { active = false; window.removeEventListener("focus", onFocus); window.clearInterval(timer); };
  }, [client, available, needsPermission, pending, status?.enabled]);

  if (!client) return null;
  const act = async (action: RemoteDesktopAction, permission?: RemotePermission) => {
    revision.current++;
    setPending(action);
    setError("");
    try { setStatus(await (status ? client.act(action, permission) : client.read())); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "远程桌面操作失败"); }
    finally { setPending(null); }
  };
  return <DesktopLiveSettingsView {...props} status={status} pending={pending} error={error} act={act} />;
}

const permissions = [
  { key: "screen", label: "屏幕录制", Icon: ScreenShare },
  { key: "accessibility", label: "辅助功能", Icon: Keyboard },
] as const;

export function DesktopLiveSettingsView({ onboarding, footerAction, status, pending, error, act }: DesktopLiveSettingsProps & {
  status: RemoteDesktopStatus | null;
  pending: RemoteDesktopAction | null;
  error: string;
  act(action: RemoteDesktopAction, permission?: RemotePermission): void;
}) {
  const headingId = useId();
  const helpId = useId();
  const windows = status?.platform === "win32";
  const component = status?.component;
  const liveLabel = onboarding ? "手机查看" : "桌面直播";
  const available = status?.supported && status.installed;
  const row = onboarding ? "desktop-permission-row" : "settings-row";
  const button = onboarding ? "ui-quiet-button" : "settings-button";
  const busy = pending !== null;
  // A registered session can still be waiting for screen capture permission.
  const connected = status?.online && status.screen;
  const hint = status?.enabled ? "用于手机远程查看与接管这台电脑"
    : !windows && (!status?.screen || !status.accessibility) ? "点「去授权」会开启桌面直播，已配对手机可查看电脑画面"
    : "开启后，已配对手机可查看电脑画面并远程控制";
  const controls = available && <>
    <label className={`${row} desktop-permission-live`}>
      <MonitorPlay size={18} aria-hidden="true" /><span>{liveLabel}</span>
      {status.enabled && <span className={connected ? "is-online" : "is-offline"} role="status">
        {connected ? "已连接" : "未连接"}
      </span>}
      <input type="checkbox" role="switch" aria-label={liveLabel} checked={status.enabled} disabled={busy}
        className={onboarding ? "desktop-permission-switch" : "settings-switch"}
        onChange={event => act(event.target.checked ? "enable" : "disable")} />
    </label>
    {!windows && permissions.map(({ key, label, Icon }) => <div className={row} key={key}>
      <Icon size={18} aria-hidden="true" /><span>{label}</span>
      {status[key] ? <span className="desktop-permission-granted"><CircleCheck size={15} aria-hidden="true" />已授权</span> : <>
        {(!onboarding || status[key] === null) && <span className="desktop-permission-waiting">
          {status[key] === null ? "待检测" : key === "screen" ? "未授权" : "待授权"}
        </span>}
        <button type="button" className={`${button} desktop-permission-button`} aria-label={`去授权${label}`}
          disabled={busy} onClick={() => act("authorize", key)}>去授权<ArrowUpRight size={14} aria-hidden="true" /></button>
      </>}
    </div>)}
  </>;
  return <section className={onboarding ? "desktop-permission-settings" : "settings-group settings-remote-desktop"} aria-labelledby={headingId}>
    <header className="desktop-permission-heading">
      <h3 id={headingId}>{!onboarding && <Monitor size={18} aria-hidden="true" />}{onboarding ? "设置桌面端权限" : "远程桌面"}</h3>
      <span className="desktop-permission-help">
        <button type="button" className="ui-icon-button ui-icon-button--small" aria-label="查看远程桌面授权说明" aria-describedby={helpId}>
          <Info size={15} aria-hidden="true" />
        </button>
        <span id={helpId} className="desktop-permission-tooltip" role="tooltip">
          {available && !onboarding ? hint : <>开启直播后，已配对的手机可查看电脑画面。{windows ? "接管后可控制键盘和鼠标。" : "授权辅助功能后，还可控制键盘和鼠标。"}</>}
          {!windows && !(available && !onboarding) && <span>点「去授权」会开启直播。请在系统设置中允许 AgentRoam Remote Desktop，返回后会自动检测。</span>}
        </span>
      </span>
    </header>
    {!status ? !error && <p role="status">正在检测远程桌面…</p>
      : !status.supported ? <p role="status">远程桌面支持 Windows 10/11 x64 和 macOS 14 及以上的 Apple Silicon 电脑。</p>
      : !available ? <p role="status">当前 CLI 未包含远程桌面组件，请升级 CLI。</p>
      : onboarding ? <div className="desktop-permission-list">{controls}</div> : controls}
    {(error || status?.error) && <p role="alert">{error || status?.error}</p>}
    <footer className={onboarding ? "desktop-permission-footer" : "settings-row remote-desktop-actions"}>
      {(available || !status && error) && <button type="button" className={button} disabled={busy} onClick={() => act("recheck")}>
        <RefreshCw size={14} aria-hidden="true" />{pending === "recheck" ? "检测中…" : "重新检测"}
      </button>}
      {available && status.enabled && !windows && !status.screen && <button type="button" className={button} disabled={busy}
        onClick={() => act("restart")}>{component ? "重启授权组件" : "重启桌面端"}</button>}
      {footerAction && <span className="desktop-permission-dismiss">{footerAction}</span>}
    </footer>
    {available && windows && status.unlock && <p>远程解锁服务：{status.unlock === "available" ? "已安装，可在锁屏后远程唤醒和解锁。" : "未安装；在 Windows 终端运行 agentroam unlock-service install 后可启用。"}</p>}
    {component?.updatePending && <p role="status">旧版组件仍在使用。结束其他 AgentRoam 的桌面共享后，点击「重新检测」更新。</p>}
    {component && <details className="settings-disclosure">
      <summary>远控组件信息</summary>
      <p>组件版本：{component.version === "legacy" ? `旧版（${component.fingerprint ?? "未记录版本"}）` : component.version}</p>
      <p>{windows ? "组件位置" : "授权应用位置"}：<code>{component.path}</code></p>
      {component.installed === false && <p>点击「重新检测」后会安装到此位置。</p>}
      {available && status.enabled && (windows || status.screen) && <button type="button" className={button} disabled={busy} onClick={() => act("restart")}>重启授权组件</button>}
    </details>}
  </section>;
}
