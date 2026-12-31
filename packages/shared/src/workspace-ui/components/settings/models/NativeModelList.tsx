import { useSettingsScope } from "../layout/SettingsScope";
import { useEffect, useState } from "react";
import { ChevronRight, RefreshCw, Search } from "lucide-react";
import { NATIVE_AGENT_TYPES, type NativeAgentType } from "@agent/core/browser";
import type { ModelFiles } from "../../../../contracts/native-settings";
import { AGENT_LABELS } from "../../../lib/agents/agent-catalog";
import { nativeModelKey } from "../../../lib/composer/native-agent-run-prefs";
import { loadSettingsCatalogs, mergeModelRows } from "../../../lib/settings/settings-model-catalog";
import type { NativeModelCatalogState } from "../../../lib/settings/use-native-model-catalog";
import AgentBrandIcon from "../../agents/AgentBrandIcon";
import SettingsSplitPane from "../layout/SettingsSplitPane";

type Catalogs = Partial<Record<NativeAgentType, NativeModelCatalogState>>;
type Row = ReturnType<typeof mergeModelRows>[number];
type Group = { type: NativeAgentType; title: string; rows: Row[]; matches: boolean; status: string; fileError?: boolean };
type Entry = { type: NativeAgentType; row: Row; key: string; status: string; fileError?: boolean };

function statusText(type: NativeAgentType, state?: NativeModelCatalogState) {
  switch (state?.status) {
    case "ready": return "";
    case "unsupported": return "引擎不支持列出模型";
    case "error": return "模型列表读取失败";
    case "empty": return type === "copilot" ? "VS Code 未返回可选模型" : "引擎未返回可选模型";
    default: return "读取中…";
  }
}

export default function NativeModelList({ query, onQuery, files, refresh, onDraft }: {
  query: string;
  onQuery: (query: string) => void;
  files?: ModelFiles;
  refresh: () => void;
  onDraft: (id: string, name: string, type: NativeAgentType) => void;
}) {
  const { api } = useSettingsScope();
  const [catalogs, setCatalogs] = useState<Catalogs>({});
  const [selectedKey, setSelectedKey] = useState<string>();
  const [open, setOpen] = useState<Partial<Record<NativeAgentType, boolean>>>();
  useEffect(() => {
    let live = true;
    const cancel = loadSettingsCatalogs(type => api.listAgentModels(type), (type, state) =>
      setCatalogs(prev => ({ ...prev, [type]: state })));
    return () => { live = false; cancel(); };
  }, []);

  const term = query.trim().toLowerCase();
  const groups: Group[] = NATIVE_AGENT_TYPES.map(type => {
    const state = catalogs[type];
    const title = AGENT_LABELS[type];
    const matches = !term || [type, title].join(" ").toLowerCase().includes(term);
    const rows = mergeModelRows(state?.models ?? [], files?.[type]?.models ?? [])
      .filter(row => matches || [row.label, row.id, row.provider].join(" ").toLowerCase().includes(term));
    return { type, title, rows, matches, status: statusText(type, state), fileError: Boolean(files?.[type]?.readError) };
  });
  const loading = !files || groups.some(group => !catalogs[group.type] || catalogs[group.type]?.status === "loading");
  const visible = groups.filter(group => group.matches || group.rows.length);
  // Only the first group with models is open by default; the rest stay collapsed.
  const firstWithModels = visible.find(group => group.rows.length)?.type;
  const isOpen = (group: Group) => open?.[group.type] ?? (term ? Boolean(group.rows.length) : group.type === firstWithModels);
  const entries: Entry[] = visible.flatMap(group => group.rows.map(row => ({
    type: group.type, row, key: `${group.type}:${row.id}`, status: group.status, fileError: group.fileError,
  })));
  const total = entries.length;
  const selected = entries.find(entry => entry.key === selectedKey) ?? entries[0];
  const selectDraft = (entry: Entry) => {
    const raw = [...(catalogs[entry.type]?.models ?? []), ...(files?.[entry.type]?.models ?? [])]
      .find(model => nativeModelKey(model) === entry.row.id);
    onDraft(raw?.id ?? entry.row.id, entry.row.label, entry.type);
  };
  const statusLabel = selected
    ? [selected.fileError && "配置读取失败", selected.status, !selected.row.runtime && "仅配置"].filter(Boolean).join(" · ")
    : "";

  return <SettingsSplitPane label="原生模型"
    toolbar={<>
      <label className="settings-search">
        <Search size={15} aria-hidden="true" />
        <input type="search" aria-label="搜索原生模型" placeholder="搜索原生模型" value={query}
          onChange={event => onQuery(event.target.value)} />
      </label>
      <button type="button" className="settings-button settings-icon-action" aria-label="刷新原生模型" title="刷新原生模型"
        onClick={refresh}><RefreshCw size={16} className={loading ? "model-refreshing" : undefined} aria-hidden="true" /></button>
    </>}
    list={!visible.length && !loading ? <p className="settings-split__empty">没有匹配的原生模型</p> : visible.map(group => {
      const expanded = Boolean(group.rows.length) && isOpen(group);
      return <div key={group.type}>
        <button type="button" className="settings-split__group" aria-expanded={expanded}
          disabled={!group.rows.length} onClick={() => setOpen(prev => ({ ...prev, [group.type]: !expanded }))}>
          <ChevronRight size={13} aria-hidden="true" />
          <AgentBrandIcon agentType={group.type} size={14} />
          <span>{group.title}</span>
          <small>{[group.fileError && "配置读取失败", group.status, group.rows.length].filter(Boolean).join(" · ")}</small>
        </button>
        {expanded && group.rows.map(row => {
          const key = `${group.type}:${row.id}`;
          return <button key={key} type="button" className="settings-split__item"
            aria-pressed={selected?.key === key} onClick={() => setSelectedKey(key)}>
            <span className="settings-split__item-label"><strong>{row.label}</strong>
              <span className="settings-provider__model">{row.provider || row.id}</span>
            </span>
            {row.configuredDefault && <span className="settings-split__badge">配置默认</span>}
            {row.current && <span className="settings-split__badge">引擎当前</span>}
          </button>;
        })}
      </div>;
    })}
    title={selected ? selected.row.label : "原生模型"}
    icon={selected ? <AgentBrandIcon agentType={selected.type} size={20} /> : <Search size={20} aria-hidden="true" />}
    actions={selected && <button type="button" className="settings-button settings-button--primary"
      title="带入模型 ID，自行填写 API 地址和密钥" onClick={() => selectDraft(selected)}>带入配置</button>}>
    {selected ? <div className="native-model-detail">
      <div className="settings-row"><span>模型 ID</span><code>{selected.row.id}</code></div>
      <div className="settings-row"><span>引擎</span><span>{AGENT_LABELS[selected.type]}</span></div>
      {selected.row.provider && <div className="settings-row"><span>提供商</span><span>{selected.row.provider}</span></div>}
      {statusLabel && <p className="settings-split__empty">{statusLabel}</p>}
      <p className="settings-split__empty">带入配置后，可自行补充 API 地址和密钥；原生登录凭据不会复制。共 {total} 个原生模型{loading && " · 读取中…"}。</p>
    </div> : <p className="settings-split__empty">{loading ? "正在读取原生模型…" : "暂无原生模型"}</p>}
  </SettingsSplitPane>;
}
