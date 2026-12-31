import { useEffect, useState } from "react";
import { Cloud, LoaderCircle } from "lucide-react";
import type { CloudDesktopCredentials } from "../../../../contracts/desktop-connection";
import type { CloudAccountStatus } from "../../../lib/connection/shared-service";

export default function CloudAccountAuthForm({ status, onStatus, onBusy }: {
  status: CloudAccountStatus | null;
  onStatus(status: CloudAccountStatus): void;
  onBusy(busy: boolean): void;
}) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [method, setMethod] = useState<"password" | "phone">("password");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [retryUntil, setRetryUntil] = useState(0);
  const [retrySeconds, setRetrySeconds] = useState(0);
  const [busy, setBusy] = useState<"submit" | "send-code" | null>(null);
  const [error, setError] = useState("");
  const api = window.sharedServiceApi;
  const registering = mode === "register";
  const phoneAvailable = status?.signupMethods?.phone === true && typeof api.cloudAccountSendPhoneCode === "function";
  const passwordAvailable = !registering || status?.signupMethods?.password === true;
  const usingPhone = phoneAvailable && (method === "phone" || !passwordAvailable);
  const actionLabel = registering ? "注册并登录" : "登录";

  useEffect(() => {
    if (!retryUntil) return;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((retryUntil - Date.now()) / 1000));
      setRetrySeconds(remaining);
      if (!remaining) setRetryUntil(0);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [retryUntil]);

  function changeMethod(next: typeof method) {
    setMethod(next);
    setPassword("");
    setCode("");
    setCodeSent(false);
    setError("");
  }

  async function run(action: NonNullable<typeof busy>, work: () => Promise<void>) {
    if (busy) return;
    setBusy(action);
    onBusy(true);
    setError("");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "服务器账号操作未完成"); }
    finally { setBusy(null); onBusy(false); }
  }

  function sendCode() {
    return run("send-code", async () => {
      const { retryAfterSeconds } = await api.cloudAccountSendPhoneCode({ phone: phone.trim(), purpose: mode });
      setCode("");
      setCodeSent(true);
      setRetrySeconds(retryAfterSeconds);
      setRetryUntil(Date.now() + retryAfterSeconds * 1000);
    });
  }

  function submit() {
    const credentials: CloudDesktopCredentials = usingPhone
      ? { operation: registering ? "register-phone" : "login-phone", phone: phone.trim(), code }
      : { ...(registering ? { operation: "register-password" } : {}), username: username.trim(), password };
    return run("submit", async () => {
      try { onStatus(await api.cloudAccountLogin(credentials)); }
      finally { setPassword(""); setCode(""); }
    });
  }

  return <form className="cloud-account-login" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {phoneAvailable && passwordAvailable && <div className="cloud-account-methods" role="group" aria-label={registering ? "注册方式" : "登录方式"}>
      <button type="button" aria-pressed={usingPhone} disabled={Boolean(busy)} onClick={() => changeMethod("phone")}>手机号验证码</button>
      <button type="button" aria-pressed={!usingPhone} disabled={Boolean(busy)} onClick={() => changeMethod("password")}>用户名密码</button>
    </div>}
    {usingPhone ? <>
      <label htmlFor="cloud-account-phone">手机号</label>
      <div className="cloud-account-server-input">
        <input id="cloud-account-phone" type="tel" value={phone} autoComplete="tel" disabled={Boolean(busy)} required
          onChange={event => { setPhone(event.target.value); setCode(""); setCodeSent(false); }} />
      </div>
      <label htmlFor="cloud-account-code">验证码</label>
      <div className="cloud-account-code-row">
        <div className="cloud-account-server-input">
          <input id="cloud-account-code" value={code} inputMode="numeric" autoComplete="one-time-code" maxLength={6}
            disabled={Boolean(busy)} required onChange={event => setCode(event.target.value.replace(/\D/g, ""))} />
        </div>
        <button type="button" className="cloud-account-secondary" onClick={() => void sendCode()}
          disabled={Boolean(busy) || !phone.trim() || retrySeconds > 0}>
          {busy === "send-code" ? "正在发送…" : retrySeconds ? `${retrySeconds} 秒后重发` : "发送验证码"}
        </button>
      </div>
      {codeSent && <small role="status">验证码已发送，5 分钟内有效</small>}
    </> : passwordAvailable ? <>
      <label htmlFor="cloud-account-username">用户名</label>
      <div className="cloud-account-server-input">
        <input id="cloud-account-username" value={username} autoComplete="username" autoCapitalize="none" autoCorrect="off"
          disabled={Boolean(busy)} onChange={event => setUsername(event.target.value)} required />
      </div>
      <label htmlFor="cloud-account-password">密码</label>
      <div className="cloud-account-server-input">
        <input id="cloud-account-password" type="password" value={password} autoComplete={registering ? "new-password" : "current-password"}
          minLength={registering ? 10 : undefined} placeholder={registering ? "至少 10 位" : undefined}
          disabled={Boolean(busy)} onChange={event => setPassword(event.target.value)} required />
      </div>
    </> : <p role="status">服务器暂未开放自助注册</p>}
    {(usingPhone || passwordAvailable) && <button type="submit" className="cloud-account-primary" disabled={Boolean(busy)
      || (usingPhone ? !phone.trim() || code.length !== 6 : !username.trim() || password.length < (registering ? 10 : 1))}>
      {busy === "submit" ? <LoaderCircle className="spin" size={16} /> : <Cloud size={16} />}
      {busy === "submit" ? (registering ? "正在注册…" : "正在登录…") : actionLabel}
    </button>}
    <button type="button" className="cloud-account-mode-link" disabled={Boolean(busy)} onClick={() => {
      setMode(registering ? "login" : "register");
      changeMethod(!registering && phoneAvailable ? "phone" : "password");
    }}>{registering ? "已有账号，返回登录" : "注册账号"}</button>
    {error && <p className="cloud-account-error" role="alert">{error}</p>}
  </form>;
}
