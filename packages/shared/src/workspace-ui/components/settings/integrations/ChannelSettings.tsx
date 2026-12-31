import { useEffect, useRef, useState } from "react";
import { channel, type ChannelAccount } from "../../../../contracts/channels";
import { useSettingsScope } from "../layout/SettingsScope";
import "../../collaboration/exchange.css";
import "./channel-settings.css";

type Scan = { status: string; id: string; qr?: string; verificationCode?: string };
type Transport = "message-hub" | "http" | "websocket";
const defaultHub = "https://msg-hub.mj100.net";

export default function ChannelSettings({ onChange }: { onChange?: () => void }) {
  const { api } = useSettingsScope();
  const [accounts, setAccounts] = useState<ChannelAccount[]>([]);
  const [transport, setTransport] = useState<Transport>("message-hub");
  const [name, setName] = useState(""), [endpoint, setEndpoint] = useState(defaultHub);
  const [token, setToken] = useState(""), [appKey, setAppKey] = useState("");
  const [scan, setScan] = useState<Scan>(), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const scope = useRef(api);
  const listVersion = useRef(0);
  const poll = useRef<Promise<Scan> | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const hub = transport === "message-hub";
  const locked = busy || !!scan;
  const accountName = name.trim() || (hub ? "Message Hub" : "");
  const ready = !!accountName && !!endpoint.trim() && !locked;
  const refresh = async () => {
    const version = ++listVersion.current;
    const result = await channel({ op: "list" }, api);
    if (scope.current === api && version === listVersion.current) setAccounts(result.accounts);
  };
  const select = (value: Transport) => {
    setTransport(value); setEndpoint(value === "message-hub" ? defaultHub : "");
    setAppKey(""); setToken(""); setName(""); setNotice(""); setError("");
  };
  useEffect(() => {
    scope.current = api;
    setAccounts([]); select("message-hub"); setScan(undefined); setBusy(false); setCancelling(false);
    let live = true;
    void refresh().catch(e => { if (live) setError(e.message); });
    const timer = setInterval(() => {
      if (document.hidden) return;
      void refresh().catch(() => {});
    }, 5000);
    return () => { live = false; listVersion.current++; clearInterval(timer); };
  }, [api]);
  const connected = () => {
    setError(""); setScan(undefined); setToken(""); setAppKey(""); setName("");
    setNotice("已连接。创建群聊时，可在「外部群与联系人」中选择来源。");
    onChange?.();
  };
  useEffect(() => {
    if (!scan || cancelling) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        poll.current = channel<Scan>({ op: "authorize", connection: scan.id }, api);
        const next = await poll.current;
        if (!live) return;
        if (next.status === "connected" || next.status === "expired") {
          setScan(undefined);
          if (next.status === "expired") setError("二维码已失效，请重新扫码");
          else connected();
          await refresh();
        } else if (!scan.qr && !next.qr && next.status === "waiting") {
          setScan(undefined); setError("尚未确认。若已关闭原二维码，请移除这条等待记录后重新扫码。");
        } else setScan({ ...scan, status: next.status, qr: next.qr ?? scan.qr });
      } catch (e) { if (live) { setError(String(e)); setScan(undefined); } }
    }, 1800);
    return () => { live = false; poll.current = null; clearTimeout(timer); };
  }, [scan, api, cancelling]);
  const connect = async (qr: boolean) => {
    if (!ready) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const credential = hub ? (qr ? "" : JSON.stringify({ app_key: appKey.trim(), app_secret: token.trim() })) : token;
      const result = await channel<Scan>({ op: "connect", provider: transport, endpoint: endpoint.trim(),
        name: accountName, token: credential, qr }, api);
      if (scope.current !== api) return;
      setToken("");
      if (result.status === "expired") setError("二维码已过期，请重新扫码");
      else if (result.status !== "connected") setScan(result);
      else connected();
      await refresh();
    } catch (e) { if (scope.current === api) setError(String(e)); }
    finally { if (scope.current === api) setBusy(false); }
  };
  const disconnect = async (id: string, waiting: boolean) => {
    if (!waiting && !window.confirm("解绑会停止所有关联群的收发，保留已收到的消息。"
      + (accounts.find(a => a.id === id)?.provider === "message-hub" ? "如需彻底撤销应用权限，请同时在 Message Hub 控制台撤销对应应用。" : "") + "继续？")) return;
    const cancelScan = scan?.id === id;
    if (cancelScan) setCancelling(true);
    setError(""); setNotice("");
    try {
      // Stop scheduling polls and let any one-time approval already in flight settle.
      const final = cancelScan ? await poll.current?.catch(() => undefined) : undefined;
      const result = final?.status === "connected" || final?.status === "expired"
        ? await channel({ op: "list" }, api)
        : await channel({ op: "disconnect", connection: id }, api);
      if (scope.current !== api) return;
      listVersion.current++;
      if (cancelScan) setScan(undefined);
      setAccounts(result.accounts);
      if (waiting && result.accounts.some(a => a.id === id && !a.waiting)) {
        setNotice("手机已确认授权。如需断开，请点击「解绑」。");
      }
      onChange?.();
    } catch (e) {
      if (scope.current === api) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (cancelScan && scope.current === api) setCancelling(false);
    }
  };
  return <div className="ar-exchange ar-channels">
    {accounts.filter(a => a.id !== scan?.id).map(a => <div className="ar-row ar-channel-entry" key={a.id}>
      <span><b>{a.name}</b><br/><small>
        {a.provider === "message-hub" ? (a.caps.accountLabel || (a.waiting ? "扫码" : "设备授权")) : a.provider === "websocket"
          ? "WebSocket" + (a.waiting ? "" : a.connected ? " · 已连接" : a.connected === false ? " · 已断开" : " · 待连接")
          : "HTTP · " + a.caps.name} · {a.waiting ? "等待授权" : ({ all: "已授权消息", mentions: "仅 @ 接入账号", none: "不接收" })[a.caps.receive]}
        {!a.waiting && (a.caps.send ? " · 可发送" : " · 只读")}</small></span>
      {a.waiting && a.provider === "message-hub" && <button type="button" disabled={locked} onClick={() => {
        setError(""); setScan({ id: a.id, status: "confirming" });
      }}>检查授权</button>}
      <button type="button" onClick={() => void disconnect(a.id,a.waiting)}>{a.waiting ? "移除" : "解绑"}</button>
    </div>)}
    <div className="ar-channel-switch" role="group" aria-label="渠道类型">
      <button type="button" aria-pressed={hub} disabled={locked} onClick={() => !hub && select("message-hub")}>Message Hub</button>
      <button type="button" aria-pressed={!hub} disabled={locked} onClick={() => hub && select("http")}>自定义插件</button>
    </div>
    {scan ? <div className="ar-channel-scan" role="status">
      {scan.qr && <img width="200" height="200" src={scan.qr} alt="渠道授权二维码"/>}
      <div>
        <b>{scan.status === "confirming" ? "正在确认授权" : "请用手机扫码"}</b>
        {scan.verificationCode && <><p>登录 Message Hub 管理员账号，选择设备并输入核对码。</p>
          <strong className="ar-channel-code">{scan.verificationCode}</strong>
          <p>二维码有效期 3 分钟，请勿转发。</p></>}
        <button type="button" disabled={cancelling} onClick={() => void disconnect(scan.id,true)}>
          {cancelling ? "取消中…" : "取消绑定"}
        </button>
      </div>
    </div> : hub ? <>
      <small>使用 Message Hub V2 已绑定的企业微信设备。授权保存在当前工作区。</small>
      <div className="ar-row"><button className="ar-channel-primary" type="button" disabled={!ready} onClick={() => void connect(true)}>
        {busy ? "正在连接…" : "扫码绑定"}</button><small>{endpoint}</small></div>
      <details><summary>连接名称与服务地址</summary>
        <label>连接名称<input disabled={busy} value={name} placeholder="Message Hub" onChange={e => setName(e.target.value)}/></label>
        <label>服务地址<input disabled={busy} value={endpoint} placeholder={defaultHub} onChange={e => { setEndpoint(e.target.value); setAppKey(""); setToken(""); }}/></label>
      </details>
      <details><summary>使用 App Key 和 App Secret</summary>
        <small>在可信的 Message Hub 控制台为应用授权设备、会话和消息。回发需另开消息发送权限。</small>
        <label>App Key<input autoComplete="off" value={appKey} disabled={busy} onChange={e => setAppKey(e.target.value)}/></label>
        <label>App Secret<input autoComplete="off" type="password" value={token} disabled={busy} onChange={e => setToken(e.target.value)}/></label>
        <button type="button" disabled={!ready || !appKey.trim() || !token.trim()} onClick={() => void connect(false)}>连接应用</button>
      </details>
    </> : <>
      <small>连接支持 AgentRoam v1 协议的 HTTP 或 WebSocket 插件。</small>
      <label>连接名称<input value={name} disabled={busy} onChange={e => setName(e.target.value)} placeholder="例如 飞书 · 研发账号"/></label>
      <label>接入方式<select value={transport} disabled={busy} onChange={e => {
        setTransport(e.target.value === "websocket" ? "websocket" : "http"); setEndpoint(""); setToken(""); setError("");
      }}>
        <option value="http">HTTP · 增量轮询</option>
        <option value="websocket">WebSocket · 实时推送</option>
      </select></label>
      <label>插件地址<input value={endpoint} disabled={busy} onChange={e => {
        const url = e.target.value.trim();
        setEndpoint(url);
        if (/^wss?:\/\//i.test(url)) setTransport("websocket");
        if (/^https?:\/\//i.test(url)) setTransport("http");
      }} placeholder={transport === "websocket" ? "wss://…/v1/ws" : "https://… 或 http://127.0.0.1:端口"}/></label>
      <label>访问令牌<input autoComplete="off" type="password" value={token} disabled={busy} placeholder="扫码授权时可留空" onChange={e => setToken(e.target.value)}/></label>
      <div className="ar-row">{[false,true].map(qr => <button type="button" key={String(qr)} disabled={!ready}
        onClick={() => void connect(qr)}>{qr ? "扫码绑定" : "连接接口"}</button>)}</div>
    </>}
    {notice && <small role="status">{notice}</small>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
