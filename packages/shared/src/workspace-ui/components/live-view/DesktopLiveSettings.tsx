import { ArrowUpRight, CircleCheck, Info, Keyboard, MonitorPlay, RefreshCw, ScreenShare } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import type { DesktopLiveStatus } from "../../../contracts/agent-api";
import "./desktop-live-settings.css";

interface DesktopLiveSettingsProps {
  onboarding?: boolean;
  footerAction?: ReactNode;
}

/** Settings section for the desktop live view / remote control switch. Desktop app only. */
export default function DesktopLiveSettings({ onboarding = false, footerAction }: DesktopLiveSettingsProps) {
  const helpId = useId();
  const api = typeof window === "undefined" ? undefined : window.agentApi;
  const supported = Boolean(api?.desktopLiveGetStatus);
  const [status, setStatus] = useState<DesktopLiveStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [platformSupported, setPlatformSupported] = useState(true);

  useEffect(() => {
    if (!api?.desktopLiveGetStatus || !api?.onDesktopLiveStatus) return;
    let active = true;
    void api.desktopLiveSetup()
      .then((next) => { if (active) { setStatus(next.status); setPlatformSupported(next.supported); } })
      .catch(() => undefined);
    const unsubscribe = api.onDesktopLiveStatus((next) => setStatus(next));
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api]);

  const recheck = async () => {
    if (!api?.desktopLiveRecheck) return;
    setRechecking(true);
    try { setStatus(await api.desktopLiveRecheck()); setError(null); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setRechecking(false); }
  };

  useEffect(() => {
    if (!supported || !platformSupported) return;
    let active = true;
    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try { const next = await api!.desktopLiveRecheck(); if (active) setStatus(next); }
      catch { /* Explicit recheck exposes errors; background checks remain quiet. */ }
      finally { checking = false; }
    };
    window.addEventListener("focus", check);
    const timer = status?.enabled && (status.permissionScreen !== "granted" || status.accessibilityTrusted !== true) ? window.setInterval(check, 3000) : undefined;
    return () => { active = false; window.removeEventListener("focus", check); if (timer) window.clearInterval(timer); };
  }, [api, supported, platformSupported, status?.enabled, status?.permissionScreen, status?.accessibilityTrusted]);

  const authorize = async (permission: "screen" | "accessibility") => {
    if (!api) return;
    setPending(true);
    try {
      setStatus(await api.desktopLiveSetEnabled(true));
      await api.desktopLiveOpenPermission(permission);
      setError(null);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setPending(false); }
  };

  if (!supported) return null;

  const toggle = async () => {
    if (!api?.desktopLiveSetEnabled) return;
    setPending(true);
    try {
      setStatus(await api.desktopLiveSetEnabled(!status?.enabled));
      setError(null);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setPending(false); }
  };

  const screenGranted = status?.permissionScreen === "granted";
  const permissions = [
    { key: "screen", label: "屏幕录制", Icon: ScreenShare, granted: screenGranted },
    { key: "accessibility", label: "辅助功能", Icon: Keyboard, granted: status?.accessibilityTrusted },
  ] as const;
  const liveLabel = onboarding ? "手机查看" : "桌面直播";

  return (
    <section className="desktop-permission-settings">
      <header className="desktop-permission-heading">
        <h3>{onboarding ? "设置桌面端权限" : "桌面直播与远程控制"}</h3>
        <span className="desktop-permission-help">
          <button type="button" className="ui-icon-button ui-icon-button--small" aria-label="查看授权说明" aria-describedby={helpId}>
            <Info size={15} aria-hidden="true" />
          </button>
          <span id={helpId} className="desktop-permission-tooltip" role="tooltip">
            开启直播后，已配对的手机可查看电脑画面。授权辅助功能后，还可控制键盘和鼠标。
            <span>点「去授权」，在系统设置中允许 AgentRoam Remote Desktop。返回后会自动检测。</span>
          </span>
        </span>
      </header>

      <div className="desktop-permission-list">
        <div className="desktop-permission-row desktop-permission-live">
          <span className="desktop-permission-label">
            <MonitorPlay size={17} aria-hidden="true" />
            {liveLabel}
            {status?.enabled && (
              <span className={status.sessionOnline ? "is-online" : "is-offline"}>
                {status.sessionOnline ? "已连接" : "未连接"}
              </span>
            )}
          </span>
          <button
            type="button"
            role="switch"
            aria-label={liveLabel}
            aria-checked={Boolean(status?.enabled)}
            className="desktop-permission-switch"
            onClick={() => void toggle()}
            disabled={pending || !platformSupported}
          />
        </div>
        {platformSupported && permissions.map(({ key, label, Icon, granted }) => (
          <div className="desktop-permission-row" key={key}>
            <span className="desktop-permission-label"><Icon size={17} aria-hidden="true" />{label}</span>
            {granted ? (
              <span className="desktop-permission-granted"><CircleCheck size={15} aria-hidden="true" />已授权</span>
            ) : (
              <>
                {granted === null && <span className="desktop-permission-waiting">待检测</span>}
                <button type="button" className="ui-quiet-button desktop-permission-button" aria-label={`去授权${label}`}
                  disabled={pending} onClick={() => void authorize(key)}>
                  去授权<ArrowUpRight size={14} aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        ))}
      </div>

      {!platformSupported && <p role="status">当前远程桌面仅支持 macOS，其他桌面功能可正常使用。</p>}
      {error && <p role="alert">{error}</p>}
      {status?.error && <p role="alert">{status.error}</p>}
      <footer className="desktop-permission-footer">
        {platformSupported && (
          <>
            <button type="button" className="ui-quiet-button" onClick={() => void recheck()} disabled={rechecking || pending}>
              <RefreshCw size={14} aria-hidden="true" />{rechecking ? "检测中…" : "重新检测"}
            </button>
            {status && !screenGranted && (
              <button type="button" className="ui-quiet-button" onClick={() => void api?.desktopLiveRestart()}>重启桌面端</button>
            )}
          </>
        )}
        {footerAction && <span className="desktop-permission-dismiss">{footerAction}</span>}
      </footer>
    </section>
  );
}
