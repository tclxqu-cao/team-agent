import NativeModelList from "./NativeModelList";
import { createContext, useContext, useState, useRef, useEffect, useLayoutEffect, useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AppWindow, Monitor, Search, Upload, X } from "lucide-react";
import type { ModelFiles, SettingKind, SyncItem, SyncResponse } from "../../../contracts/native-settings";
import { useSettingsStore } from "../../stores/settingsStore";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import "../../styles/native-settings.css";

const scope = "默认仅对 AgentRoam 发起的会话生效。只有手动同步，才会更新原生客户端和命令行的配置。";
const icons = { Codex: "codex", "Claude Code": "claude-code", OpenCode: "opencode", Qoder: "qoder", WorkBuddy: "workbuddy", ZCode: "zcode", Copilot: "copilot", Grok: "grok", DeepSeek: "deepseek-harness", Antigravity: "agy" } as const;
function Brand({ name }: { name: string }) {
  const agentType = icons[name as keyof typeof icons];
  return agentType ? <span title={name}><AgentBrandIcon agentType={agentType} size={16} /></span> : null;
}
type Choice = { id: string; name: string };
type Draft = { modelId: string; name: string; provider: string };
export function useModelDraft() { return useContext(Context).draft; }
const Context = createContext<{ draft?: Draft; query: string; setQuery: (query: string) => void; open: (items: Choice[]) => void; history: SyncItem[] }>({ query: "", setQuery: () => {}, open: () => {}, history: [] });
export function useSettingsFilter() {
  const { query } = useContext(Context);
  return (...fields: string[]) => !query || fields.join(" ").toLowerCase().includes(query.toLowerCase().trim());
}

export function SettingsListSearch({ label }: { label: string }) {
  const { query, setQuery } = useContext(Context);
  return <label className="settings-search">
    <Search size={15} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={label} value={query} onChange={e => setQuery(e.target.value)} />
  </label>;
}

export function SyncButton({ id, name, choices, compact = false }: Choice & { choices?: Choice[]; compact?: boolean }) {
  const { open, history } = useContext(Context);
  const tipId = useId();
  const [tip, setTip] = useState<{ dialog: Element; top: number; right: number }>();
  const rows = history.filter(x => (choices ?? [{ id }]).some(y => y.id === x.id));
  const synced = [...new Set(rows.filter(x => x.status === "synced").map(x => x.target))];
  const changed = rows.filter(x => x.status === "changed");
  const failed = rows.filter(x => x.status === "failed");
  function show(button: HTMLButtonElement) {
    const dialog = button.closest("dialog");
    if (!dialog) return;
    const rect = button.getBoundingClientRect(), box = dialog.getBoundingClientRect();
    setTip({ dialog, top: rect.top - box.top > 90 ? rect.top - box.top - 84 : rect.bottom - box.top + 6,
      right: Math.max(8, Math.min(box.width - 300, box.right - rect.right)) });
  }
  return <span className="sync-action">
    {!compact && !rows.length && <small>未同步</small>}
    {changed.length > 0 && <small title={changed.map(x => x.target + " · " + x.note).join("\n")}>待更新</small>}
    {failed.length > 0 && <small role="alert" title={failed.map(x => x.target + " · " + x.note).join("\n")}>同步失败</small>}
    {synced.length > 0 && <span aria-label={"已同步到 " + synced.join("、")}>{synced.map(target => <Brand name={target} key={target} />)}</span>}
    <button className={compact ? "settings-button settings-row-action" : "settings-button"} type="button"
      aria-label={compact ? `同步 ${name} 到原生` : undefined} aria-describedby={tip ? tipId : undefined}
      onMouseEnter={e => show(e.currentTarget)} onMouseLeave={() => setTip(undefined)}
      onFocus={e => show(e.currentTarget)} onBlur={() => setTip(undefined)}
      onClick={e => { e.stopPropagation(); setTip(undefined); open(choices ?? [{ id, name }]); }}>
      <Upload size={compact ? 16 : 13} aria-hidden="true" />{!compact && "同步"}
    </button>
    {tip && createPortal(<div id={tipId} role="tooltip" className="sync-tip" style={{ top: tip.top, right: tip.right }}>{scope}</div>, tip.dialog)}
  </span>;
}

function SyncDialog({ kind, choices, close, done }: { kind: SettingKind; choices: Choice[]; close: () => void; done: (items: SyncItem[]) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [id, setId] = useState(choices[0].id);
  const [preview, setPreview] = useState<SyncResponse>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    let live = true;
    window.agentApi.nativeSettings({ action: "preview", kind, id }).then(data => {
      if (live) setPreview(data);
    }).catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [kind, id]);
  async function submit() {
    if (!preview?.revision || busy || !selected.length) return;
    setBusy(true);
    try {
      const { items } = await window.agentApi.nativeSettings({ action: "sync", kind, id, revision: preview.revision, targets: selected });
      done(items);
    } catch (e) { setError(String(e)); setBusy(false); }
  }
  return <dialog className="sync-dialog" ref={ref} aria-label="同步到原生客户端"
    onCancel={e => { e.stopPropagation(); e.preventDefault(); if (!busy) close(); }}>
    <header><strong>同步到原生客户端</strong><button type="button" className="ui-icon-button" aria-label="关闭同步" disabled={busy} onClick={close}><X size={17} /></button></header>
    {choices.length > 1 ? <select value={id} disabled={busy} aria-label="同步模型" onChange={e => {
      setPreview(undefined); setSelected([]); setError(""); setId(e.target.value);
    }}>{choices.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select> : <b>{choices[0].name}</b>}
    <p>选择要写入的 Agent。{kind === "skill" && "共享目录的客户端也会生效。"}</p>
    {!preview && !error && <p role="status">正在检查原生配置…</p>}
    <div className="sync-grid">{preview?.items.map(x => <label key={x.target} aria-disabled={x.disabled}>
      <Brand name={x.target} /><span>{x.target}<small>{x.note}</small></span>
      <input type="checkbox" disabled={busy || x.disabled} checked={selected.includes(x.target)}
        onChange={e => setSelected(e.target.checked ? [...selected, x.target] : selected.filter(t => t !== x.target))} />
    </label>)}</div>
    {error && <p role="alert">{error}</p>}
    <p>{scope} 本次同步后，后续编辑不会自动写入。</p>
    <footer><span>已选 {selected.length} 个</span>
      <button type="button" className="settings-button" onClick={close} disabled={busy}>取消</button>
      <button type="button" className="settings-button settings-button--primary" disabled={!selected.length || busy} onClick={submit}>{busy ? "同步中…" : "确认同步"}</button>
    </footer>
  </dialog>;
}

export default function NativeSettings({ kind, children }: { kind: SettingKind | "history"; children?: ReactNode }) {
  const [draft, setDraft] = useState<Draft>();
  const [native, setNative] = useState(false);
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [files, setFiles] = useState<ModelFiles>();
  const [items, setItems] = useState<SyncItem[]>();
  const [notice, setNotice] = useState("");
  const [choices, open] = useState<Choice[]>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (native || kind === "history") return;
    const refresh = () => setRevision(n => n + 1);
    window.addEventListener("focus", refresh);
    window.addEventListener("agentroam-settings-saved", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("agentroam-settings-saved", refresh);
    };
  }, [native, kind]);
  useEffect(() => {
    let live = true;
    window.agentApi.nativeSettings(native && kind !== "history" ? { action: "list", kind } : { action: "history", current: kind === "history" ? undefined : kind })
      .then(data => { if (live) { setItems(data.items); setFiles(data.modelFiles ?? {}); } })
      .catch(e => { if (live) { setNotice(e.message); setItems([]); setFiles({}); } });
    return () => { live = false; };
  }, [kind, native, revision]);
  const change = (value: boolean) => { if (value !== native) { setDraft(undefined); setQuery(""); setItems(undefined); setNative(value); setNotice(""); } };
  async function add(x: SyncItem) {
    setBusy(true);
    try {
      await window.agentApi.nativeSettings({ action: "import", kind: x.kind, target: x.target, id: x.id });
      if (x.kind === "model") await useSettingsStore.getState().loadFromSystem();
      change(false);
      setNotice(x.name + " 已添加，原生配置未改动" + (kind === "model" ? "，请补充 API 密钥并确认协议" : kind === "mcp" ? "，请按需启用" : ""));
    } catch (e) { setNotice(String(e)); }
    finally { setBusy(false); }
  }
  const models = native && kind === "model";
  const visible = items?.filter(x => [x.name, x.target, x.note].join(" ").toLowerCase().includes(query.toLowerCase().trim()));
  const nativeGroups = new Map<string, SyncItem[]>();
  if (native && !models) for (const item of visible ?? []) {
    const group = nativeGroups.get(item.target) ?? [];
    group.push(item);
    nativeGroups.set(item.target, group);
  }
  const split = !native && (kind === "model" || kind === "mcp");
  return <div className={`settings-page native-settings${split ? " native-settings--split" : ""}`}>
    <div className="native-toolbar">
      {kind !== "history" && <div>
        <button type="button" disabled={busy} aria-pressed={!native} onClick={() => change(false)}><AppWindow size={15} aria-hidden="true" />AgentRoam</button>
        <button type="button" disabled={busy} aria-pressed={native} onClick={() => change(true)}><Monitor size={15} aria-hidden="true" />原生</button>
      </div>}
      {!split && <label><Search size={14} aria-hidden="true" /><input type="search" aria-label="搜索名称" placeholder="搜索名称" value={query} onChange={e => setQuery(e.target.value)} /></label>}
    </div>
    {notice && <p className="settings-notice" role="status">{notice}</p>}
    {models && <NativeModelList key={revision} files={files} query={query} onDraft={(modelId, name, type) => {
      change(false);
      setDraft({ modelId, name, provider: type === "claude-code" ? "anthropic" : "openai" });
      setNotice("已带入模型 ID，请核对协议、地址和密钥。原生登录凭据不会复制。");
    }} refresh={() => {
      setNotice(""); setItems(undefined); setFiles(undefined); setRevision(r => r + 1);
    }} />}
    {native || kind === "history" ? models ? null : <div className="native-list">
      {!visible ? <p role="status">正在读取…</p> : !visible.length ? <p>{query ? "没有匹配项" : native ? "没有发现原生配置" : "暂无同步记录"}</p> :
        native ? [...nativeGroups].map(([target, group]) => <section key={target} className="native-list__group" aria-label={target}>
          <h3><Brand name={target} />{target}</h3>
          {group.map(x => <div className="settings-card native-list__row" key={x.id}>
            <div><strong>{x.name}</strong>{x.note && <small>{x.note}</small>}</div>
            {!x.disabled && <button type="button" disabled={busy} className="settings-button" onClick={() => void add(x)}>
              添加到 AgentRoam
            </button>}
          </div>)}
        </section>) : visible.map((x, i) => <div className="settings-card native-list__row" key={i}>
          <Brand name={x.target} /><div><strong>{x.name}</strong><small>{x.target} {x.time && new Date(x.time).toLocaleString()} {x.disabled && "· 失败"} {x.note}</small></div>
        </div>)}
    </div> : <Context.Provider value={{ draft, query, setQuery, open, history: items?.filter(x => x.kind === kind) ?? [] }}>
      {children}
      {choices && <SyncDialog kind={kind} choices={choices} close={() => open(undefined)} done={results => {
        setRevision(n => n + 1); open(undefined);
        setNotice(results.map(x => x.target + " · " + x.note).join("，"));
      }} />}
    </Context.Provider>}
  </div>;
}
