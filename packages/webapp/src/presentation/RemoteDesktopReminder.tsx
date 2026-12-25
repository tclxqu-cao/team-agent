import type { RemoteDesktopStatus } from "@agent/shared/workspace-ui/components/live-view/browser-live-header-context";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

function ReminderDialog({ message, showGuidance, mobile, windows, onClose }: {
  message: string; showGuidance: boolean; mobile: boolean; windows: boolean; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return createPortal(<dialog ref={dialog} aria-label="远程桌面提醒" onCancel={onClose}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    style={{ margin: "auto", inset: 0, width: "min(370px, calc(100vw - 32px))", maxHeight: "calc(100dvh - 32px)", overflowY: "auto", padding: 0, borderRadius: 12, border: "1px solid var(--border-default)", background: "var(--bg-surface, white)", color: "var(--text-primary)", fontSize: 14, lineHeight: 1.7 }}>
    <div style={{ padding: 20 }}>
      <strong>远程桌面提醒</strong>
      <p>{message}</p>
      {showGuidance && <>
        <p>请在运行 AgentRoam 的电脑上打开「设置 → 通用 → 远程桌面」，开启桌面直播。</p>
        {!mobile && <p>在电脑终端运行 <code>agentroam service status</code> 可查看本机地址。</p>}
        <p>{windows ? "请保持 Windows 用户已登录、桌面未锁定。" : "在系统设置中为 AgentRoam Remote Desktop 开启「屏幕录制」和「辅助功能」权限。"}完成后此处会自动更新。</p>
      </>}
      <button type="button" className="ui-quiet-button" onClick={onClose} autoFocus>知道了</button>
    </div>
  </dialog>, document.body);
}

/** Paired viewers can see guidance but never receive the local authorization controls. */
export default function RemoteDesktopReminder({ mobile }: { mobile: boolean }) {
  const [status, setStatus] = useState<(RemoteDesktopStatus & { locked?: boolean | null }) | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let active = true;
    const read = async () => {
      try {
        const res = await fetch("/api/remote-authorization/status", { credentials: "same-origin", cache: "no-store" });
        if (!res.ok) return;
        const next = await res.json();
        if (active) setStatus(next);
      } catch { /* Leave the viewer available while offline. */ }
    };
    void read();
    const timer = setInterval(read, 2000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  if (!status || status.enabled && status.online && status.screen && status.accessibility) return null;
  const windows = status.platform === "win32";
  const message = !status.supported ? "这台电脑暂不支持远程桌面。"
    : !status.installed ? "电脑缺少远程桌面组件，请在电脑上升级 CLI。"
    : !status.enabled ? "电脑尚未开启桌面直播。"
    : windows && status.locked && status.unlock === "available" ? "Windows 已锁屏。打开「远程桌面」并选择本机桌面，即可唤醒屏幕或输入密码/PIN 解锁。"
    : windows && status.locked ? "Windows 已锁屏，但远程解锁服务尚未安装。请在电脑上运行 agentroam unlock-service install。"
    : status.locked ? "macOS 已锁屏。打开「远程桌面」并选择本机桌面会自动唤醒屏幕，随后可在锁屏画面输入密码。"
    : !status.screen || !status.accessibility ? windows ? "Windows 桌面暂不可用，请检查 UAC 提示或登录状态。" : "电脑的远程桌面授权尚未完成。"
    : "电脑桌面正在连接，请稍候。";
  return <div className="remote-desktop-guidance">
    <button type="button" className="ui-icon-button" aria-label="查看远程桌面提醒" aria-haspopup="dialog" aria-expanded={expanded} onClick={() => setExpanded(true)} style={{ color: "var(--warning)", minWidth: 44, minHeight: 44 }}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v6m0 4h.01" /></svg>
    </button>
    {expanded && <ReminderDialog windows={windows} mobile={mobile} message={message}
      showGuidance={status.supported && status.installed && (!status.enabled || !status.screen || !status.accessibility)} onClose={() => setExpanded(false)} />}
  </div>;
}
