import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Cloud, CloudOff, LoaderCircle, LogOut, Server, X } from "lucide-react";
import type { CloudAccountStatus } from "../lib/shared-service";

export default function CloudAccountButton({ labelled = false }: { labelled?: boolean }) {
  const [available] = useState(() => typeof window !== "undefined"
    && typeof window.sharedServiceApi?.cloudAccountStatus === "function");
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<CloudAccountStatus | null>(null);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    const api = typeof window === "undefined" ? undefined : window.sharedServiceApi;
    if (!api || typeof api.cloudAccountStatus !== "function") return;
    let active = true;
    void api.cloudAccountStatus().then(value => {
      if (active) setStatus(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  if (!available) return null;
  const Icon = status?.loggedIn ? Cloud : CloudOff;
  return <>
    <button
      type="button"
      className="ui-icon-button desktop-app-action cloud-account-trigger"
      title={status?.loggedIn ? `服务器账号：${status.deviceName || status.serverUrl}` : "登录 AgentRoam 服务器"}
      aria-label="服务器账号"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => setOpen(true)}
    >
      <Icon size={17} aria-hidden="true" />
      {labelled && <span className="desktop-header-action-label">服务器账号</span>}
      {status?.loggedIn && <span className="cloud-account-online-dot" aria-hidden="true" />}
    </button>
    {open && createPortal(
      <CloudAccountDialog
        initial={status}
        onClose={close}
        onStatus={next => setStatus(next)}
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
  const [serverUrl, setServerUrl] = useState(initial?.serverUrl || "");
  const [busy, setBusy] = useState<"loading" | "login" | "logout" | null>(initial ? null : "loading");
  const [error, setError] = useState("");
  const panel = useRef<HTMLElement>(null);

  const apply = useCallback((next: CloudAccountStatus) => {
    setStatus(next);
    onStatus(next);
    setServerUrl(next.serverUrl || "");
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
    if (!initial) void refresh();
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLElement>("input, button")?.focus();
    return () => { previous?.focus(); };
  }, [initial, refresh]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [busy, onClose]);

  const login = async () => {
    setBusy("login");
    setError("");
    try {
      apply(await window.sharedServiceApi.cloudAccountLogin(serverUrl));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "服务器登录未完成");
    } finally {
      setBusy(null);
    }
  };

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

      {status?.loggedIn && <div className="cloud-account-session">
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
        <p>这台电脑会主动连接服务器。其他设备使用同一账号登录后，会出现在手机端设备列表。</p>
        <button type="button" className="cloud-account-secondary" disabled={Boolean(busy)} onClick={() => void refresh()}>刷新状态</button>
        <button type="button" className="cloud-account-danger" disabled={Boolean(busy)} onClick={() => void logout()}>
          {busy === "logout" ? <LoaderCircle className="spin" size={15} /> : <LogOut size={15} />}
          {busy === "logout" ? "正在退出…" : "退出并撤销这台电脑"}
        </button>
      </div>}

      {!status?.loggedIn && busy !== "loading" && <form className="cloud-account-login" onSubmit={event => {
        event.preventDefault();
        void login();
      }}>
        <p>已有账号可直接登录。新账号可从登录页的“创建账号”入口使用管理员邀请码注册，成功后会自动登记这台电脑。</p>
        <label htmlFor="cloud-account-server">服务器地址</label>
        <div className="cloud-account-server-input">
          <Cloud size={16} aria-hidden="true" />
          <input
            id="cloud-account-server"
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={serverUrl}
            placeholder="https://dots.example.com"
            disabled={busy === "login"}
            onChange={event => setServerUrl(event.target.value)}
            required
          />
        </div>
        <button type="submit" className="cloud-account-primary" disabled={busy === "login" || !serverUrl.trim()}>
          {busy === "login" ? <LoaderCircle className="spin" size={16} /> : <Cloud size={16} />}
          {busy === "login" ? "请在浏览器中完成登录…" : "打开浏览器登录"}
        </button>
        <small>登录页在系统浏览器打开。AgentRoam 只在登录完成后保存服务器签发的独立设备凭证。</small>
      </form>}

      {status?.error && <p className="cloud-account-error" role="alert">{status.error}</p>}
      {error && <p className="cloud-account-error" role="alert">{error}</p>}
    </section>
  </div>;
}
