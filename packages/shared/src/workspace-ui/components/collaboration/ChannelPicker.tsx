import { useEffect, useRef, useState } from "react";
import { channel, type ChannelAccount, type ChannelLink, type ChannelState, type Directory } from "../../../contracts/channels";
import ChannelSettings from "../settings/integrations/ChannelSettings";
import "./exchange.css";

export function ChannelPicker({ links, change }: { links: ChannelLink[]; change: (links: ChannelLink[]) => void }) {
  const [accounts, setAccounts] = useState<ChannelAccount[]>([]);
  const [key, setKey] = useState(""), [query, setQuery] = useState(""), [error, setError] = useState("");
  const [page, setPage] = useState<Directory>(), [version, refresh] = useState(0);
  const request = useRef(0);
  const account = accounts.find(a => a.id === key) ?? accounts[0];
  useEffect(() => {
    let live = true;
    void channel({ op: "list" }).then(r => { if (live) setAccounts(r.accounts.filter(a => !a.waiting)); })
      .catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [version]);
  const search = async (cursor?: string) => {
    const n = ++request.current;
    setError("");
    try {
      const result = await channel<Directory>({ op: "directory", connection: account.id, query, cursor });
      if (n === request.current) setPage({ ...result, items: [...(cursor ? page?.items ?? [] : []), ...result.items] });
    } catch (e) { if (n === request.current) setError(String(e)); }
  };
  useEffect(() => {
    setPage(undefined);
    if (!account) return;
    const t = setTimeout(() => void search(), 260);
    return () => { clearTimeout(t); request.current++; };
  }, [account?.id, query]);
  return <div className="ar-exchange">
    <strong>外部群与联系人</strong>
    <small>默认只汇入消息。点击回复可发回原群。两端都开启双向同步后，才互转实时真人消息。</small>
    {account && <>
      <div className="ar-row">
        <select aria-label="渠道账号" value={account.id} onChange={e => setKey(e.target.value)}>
          {accounts.map(a => <option key={a.id} value={a.id}>{a.name}{a.caps.accountLabel ? " · " + a.caps.accountLabel : ""}</option>)}
        </select>
        <input value={query} placeholder="搜索群、联系人或服务" onChange={e => setQuery(e.target.value)}/>
      </div>
      <div style={{maxHeight:180,overflow:"auto"}}>
        {page?.items.map(item => {
          const found = links.find(l => l.destination === item.id && l.connection === account.id);
          return <label key={item.id}><input type="checkbox" checked={!!found}
            onChange={() => change(found ? links.filter(l => l !== found) : links.concat({
              name: item.name, destination: item.id, connection: account.id, kind: item.kind,
              direction: account.caps.receive === "none" ? "send" : account.caps.send && item.canSend !== false ? "reply" : "receive",
            }))}/>{item.name} <small>{item.kind === "group" ? "群" : item.kind === "person" ? "联系人" : "服务"}{item.canSend === false && " · 只读"}{account.caps.members ? "" : " · " + item.id}</small></label>;
        })}
        {page && !page.items.length && <small>未找到来源</small>}
        {page?.next && <button type="button" onClick={() => void search(page.next)}>加载更多</button>}
      </div>
    </>}
    {links.map(l => {
      const a = accounts.find(a => a.id === l.connection);
      const update = (value: Partial<ChannelLink>) => change(links.map(m => m === l ? { ...m, ...value } : m));
      return <fieldset key={JSON.stringify([l.connection,l.destination])}><legend>{a?.name} · {l.name}</legend>
        <div className="ar-row"><select aria-label="同步方向" value={l.direction} onChange={e => update({direction:e.target.value as ChannelLink["direction"]})}>
          {a?.caps.receive !== "none" && <option value="receive">仅接收</option>}
          {a?.caps.send && a.caps.receive !== "none" && <option value="reply">可回复原群</option>}
          {a?.caps.send && a.caps.receive !== "none" && a.caps.echoIds && <option value="sync">双向同步</option>}
          {a?.caps.send && <option value="send">仅发送</option>}
        </select><button type="button" onClick={() => change(links.filter(m => m !== l))}>移除</button></div>
        {l.direction !== "send" && <>
          <label><input type="checkbox" disabled={a?.caps.receive === "mentions" || (a?.caps.supportsMentions === false && !l.mentionsOnly)} checked={a?.caps.receive === "mentions" || !!l.mentionsOnly}
            onChange={e => update({mentionsOnly:e.target.checked})}/>仅收 @ 接入账号的消息{a?.caps.receive === "mentions" && "（渠道限制）"}{a?.caps.supportsMentions === false && "（设备未提供账号 ID）"}</label>
          <details><summary>Agent 执行权限</summary>
            <small>这些外部身份可直接调用本机 Agent。请核实发送人 ID，留空只允许聊天。</small>
            {a?.caps.members && l.kind === "group"
              ? <TrustedMembers link={l} update={trusted => update({trusted})}/>
              : <input aria-label="可信身份" placeholder="发送人 ID，逗号分隔" defaultValue={l.trusted?.join(",")} onChange={e => update({trusted:e.target.value.split(/[,，]/).map(v => v.trim()).filter(Boolean)})}/>}
            <label><input type="checkbox" checked={!!l.coordinate} onChange={e => update({coordinate:e.target.checked})}/>允许群主主动处理这些人的消息</label>
          </details>
          <small>{l.error || (l.updated ? "最近同步 " + new Date(l.updated).toLocaleTimeString() : "保存后开始同步")}</small>
        </>}
      </fieldset>;
    })}
    <details><summary>添加渠道账号</summary><ChannelSettings onChange={() => refresh(v => v + 1)}/></details>
    {error && <small role="alert">{error}</small>}
  </div>;
}

export function EditChannels({ room, value, done }: { room:string; value:ChannelLink[]; done:(result?:ChannelState) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [links, change] = useState(value), [error, setError] = useState("");
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="ar-pop" onCancel={() => done()}>
    <ChannelPicker links={links} change={change}/>
    <div className="ar-exchange">{error && <small role="alert">{error}</small>}
      <div className="ar-row"><button onClick={() => done()}>取消</button>
      <button onClick={() => void channel({ op:"bind", room, links }).then(done).catch(e => setError(e.message))}>保存到本讨论</button></div>
    </div>
  </dialog>;
}

type MemberPage = { items: { id: string; name: string }[]; complete: boolean };

function TrustedMembers({ link, update }: { link: ChannelLink; update: (ids: string[]) => void }) {
  const [page, setPage] = useState<MemberPage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const trusted = link.trusted ?? [];
  const load = async () => {
    setBusy(true); setError("");
    try {
      setPage(await channel<MemberPage>({ op: "members", connection: link.connection, destination: link.destination }));
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const names = new Map(page?.items.map(m => [m.id, m.name]));
  const filtered = page?.items.filter(m => (m.id + " " + m.name).toLowerCase().includes(query.toLowerCase()));
  return <div>
    <div className="ar-row">
      <button type="button" disabled={busy} onClick={() => void load()}>{busy ? "读取中…" : page ? "刷新群成员" : "查看群成员"}</button>
      <small>已授权 {trusted.length} 人</small>
    </div>
    {trusted.map(id => <button type="button" key={id} onClick={() => update(trusted.filter(v => v !== id))}>
      移除 {names.get(id) ?? id} ×</button>)}
    {error && <small role="alert">{error}</small>}
    {page && <>
      {!page.complete && <small>仅显示已同步的部分成员。</small>}
      <input aria-label="搜索群成员" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索姓名或成员 ID"/>
      <div style={{ maxHeight: 160, overflow: "auto" }}>
        {filtered?.map(m => <label key={m.id}>
          <input type="checkbox" checked={trusted.includes(m.id)} disabled={trusted.length >= 100 && !trusted.includes(m.id)}
            onChange={e => update(e.target.checked ? [...trusted, m.id] : trusted.filter(v => v !== m.id))}/>
          {m.name} <small>{m.id}</small>
        </label>)}
        {!filtered?.length && <small>未找到群成员</small>}
      </div>
    </>}
  </div>;
}
