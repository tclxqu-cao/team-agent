import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, Copy, Eye, MessagesSquare, RefreshCw, Share2, X } from "lucide-react";
import type { AgentApi } from "../../../contracts/agent-api";
import "./exchange.css";
import "./share-conversation.css";

type Preview = { partial:boolean; title:string; messages:{id:string;author:string;text:string}[]; digest:string };
type Share = { visible:boolean; expires:number; remaining:number|null; token:string; code:string; origin:string; room:string; locked:boolean; snapshot:boolean };
type Target = { kind:"discussion"|"session"; id:string; api:AgentApi };

export function ShareConversation(props:Target) {
  const [open,setOpen] = useState(false);
  return <>
    <button type="button" className="ui-icon-button chat-header-action" aria-label="分享会话" title="分享会话" onClick={() => setOpen(true)}>
      <Share2 size={16} aria-hidden="true"/>
    </button>
    {open && <ShareDialog key={props.id} {...props} close={() => setOpen(false)}/>}
  </>;
}
function ShareDialog({ kind,id,api,close }:Target & {close:()=>void}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState(""), [copied,setCopied] = useState("");
  const [preview, setPreview] = useState<Preview>(), [share, setShare] = useState<Share>();
  const [validDays,setDays] = useState(0), [maxJoins,setMax] = useState(0);
  const [snapshot, setSnapshot] = useState(false), [requireCode, setRequireCode] = useState(false);
  const [origin, setOrigin] = useState(""), [busy,setBusy] = useState(false);
  const call = <T,>(op:string) => api.collaboration({action:"sharing",input:{
    op,kind,id,snapshot,requireCode,validDays,maxJoins,digest:preview?.digest,
  }}) as Promise<T>;
  const load = async () => {
    const s = await call<Share>("status");
    setShare(s);
    if (!s) setPreview(await call<Preview>("preview"));
  };
  useEffect(() => {
    ref.current?.showModal();
    void load().catch(e => setError(e.message));
    if (/^https?:$/.test(location.protocol)) setOrigin(location.origin);
    void window.sharedServiceApi?.cloudAccountStatus?.().then(s => { if (s.serverUrl) setOrigin(s.serverUrl); }).catch(() => {});
  },[id,api]);
  const change = async (op:string) => {
    if (busy) return;
    setError(""); setBusy(true); setCopied("");
    try {
      const result = await call<Share>(op);
      if (op === "revoke") { close(); return; }
      if (!result) throw new Error("分享已关闭，请重新打开");
      setShare(result);
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const copy = async (value:string,what:string) => {
    setError("");setCopied("");
    try { await navigator.clipboard.writeText(value); setCopied(what+"已复制"); }
    catch { setError("无法访问剪贴板，请手动选择复制"); }
  };
  const base = (share?.origin || origin).replace(/\/$/,"");
  const url = share && base ? base+(share.visible ? "/s/"+share.token : "/rooms/"+share.room) : "";
  const field = (label:string, value:string, what:string) => (
    <div className="share-field">
      <div className="share-head">
        <strong>{label}</strong>
        {what === "邀请码" && <button type="button" className="share-quiet" disabled={busy}
          onClick={() => { if(confirm("旧码将失效，加入名额会重置。")) void change("rotateCode"); }}>
          <RefreshCw size={14}/>更换
        </button>}
      </div>
      <div className="share-copy">
        <input aria-label={label} readOnly value={value} onFocus={e => e.target.select()}/>
        <button type="button" disabled={busy} aria-label={"复制"+what} onClick={() => void copy(value,what)}>
          {copied === what+"已复制" ? <><Check size={16}/>已复制</> : <><Copy size={16}/>复制</>}
        </button>
      </div>
    </div>
  );
  return <dialog ref={ref} className="ar-pop share-dialog" onCancel={close} aria-label={share ? "管理分享" : "分享会话"}>
    <div className="share-body">
      <div className="share-head"><h2>{share ? "管理分享" : "分享会话"}</h2>
        <button type="button" className="share-quiet" aria-label="关闭" onClick={close}><X size={18}/></button></div>
      {share ? <>
        <div>
          <div className="share-status">
            <span>{share.snapshot ? <><Eye size={15}/>只读快照</> : <><MessagesSquare size={15}/>公开讨论</>}</span>
            <small>{!share.visible ? "公开链接已关闭或过期" : share.expires ? "有效至 "+new Date(share.expires).toLocaleDateString() : "长期有效"}
              {!share.snapshot && share.visible && share.remaining !== null && " · 剩余 "+share.remaining+" 个加入名额"}</small>
          </div>
          <p>{!share.visible ? "已加入的成员仍可从「我的群聊」打开。" :
            share.snapshot ? "持有链接或邀请码的人只能阅读快照，不能发言。" :
            (share.locked ? "持链接可阅读，登录并输入群邀请码后可加入。" : "持链接可阅读，登录后可加入讨论。")+
            "成员调用原会话 Agent 需你逐次批准。"}</p>
        </div>
        {share.visible && <>
          {url && field("分享链接",url,"链接")}
          <div>{field("群邀请码",share.code,"邀请码")}
            <small>在「我的群聊」中使用，不能用于注册账号。</small></div>
        </>}
        {url && <a className="share-primary" href={url} target="_blank" rel="noreferrer" onClick={e => {
          if(window.sharedServiceApi){e.preventDefault();void api.openExternal(url).catch(()=>setError("无法打开分享，请复制链接到浏览器。"))}
        }}>{share.snapshot ? "查看快照" : "打开讨论与审批"}<ArrowUpRight size={17}/></a>}
        <details>
          <summary>更多管理操作</summary>
          {share.visible && <button type="button" disabled={busy} onClick={() => {
            if(confirm("关闭公开链接和邀请码？已加入的成员仍可访问。")) void change("unlist");
          }}>关闭公开链接</button>}
          <button type="button" disabled={busy} onClick={() => { if(confirm("旧链接和邀请码将失效，已加入成员保留访问权。")) void change("rotate"); }}>重置链接和邀请码</button>
          <button type="button" className="share-danger" disabled={busy} onClick={() => { if(confirm("停止同步并关闭所有人的共享访问？")) void change("revoke"); }}>结束共享</button>
        </details>
        <span className="share-feedback" role="status">{copied}</span>
      </> : preview ? <>
        <b>{preview.title}</b>
        <small>公开以下 {preview.messages.length} 条正文（最近最多 100 条）。不含附件、工具日志及外部渠道原文。请检查正文中的敏感信息。</small>
        <div className="share-preview">
          {preview.messages.map(m => <p key={m.id}><b>{m.author}</b><br/>{m.text}</p>)}
        </div>
        <label>链接有效期<select value={validDays} onChange={e => setDays(Number(e.target.value))}>
          <option value="0">长期</option><option value="1">1 天</option><option value="7">7 天</option><option value="30">30 天</option>
        </select></label>
        {!snapshot && <label>加入名额<input type="number" min="0" max="10000" value={maxJoins} onChange={e => setMax(Number(e.target.value))}/><small>0 表示不限</small></label>}
        <label><input type="checkbox" checked={snapshot} onChange={e => setSnapshot(e.target.checked)}/>仅分享只读快照</label>
        {!snapshot && <>
          <label><input type="checkbox" checked={requireCode} onChange={e => setRequireCode(e.target.checked)}/>登录后需群邀请码才能加入</label>
          <small>后续正文和群内发言会持续公开。{preview.partial ? "当前只分享了部分历史，暂不开放原会话 Agent 调用。" : "加入者可 @ 成员，调用原会话 Agent 需你在分享页逐次确认。"}</small>
        </>}
        <button type="button" className="share-primary" disabled={busy} onClick={() => void change("publish")}>{busy ? "生成中…" : "生成分享链接和邀请码"}</button>
      </> : !error && <small>正在加载…</small>}
      {error && <small role="alert">{error}</small>}
    </div>
  </dialog>;
}
