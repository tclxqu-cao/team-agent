import { useEffect, useState } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import { NATIVE_AGENT_TYPES, type NativeAgentType } from "@agent/core/browser";
import type { RuntimeHealth } from "../../../contracts/agent-api";
import type { ModelFiles } from "../../../contracts/native-settings";
import { AGENT_LABELS } from "../../lib/agents/agent-catalog";
import { nativeModelKey } from "../../lib/composer/native-agent-run-prefs";
import { loadSettingsCatalogs, mergeModelRows } from "../../lib/settings/settings-model-catalog";
import type { NativeModelCatalogState } from "../../lib/settings/use-native-model-catalog";
import AgentBrandIcon from "../agents/AgentBrandIcon";

type Catalogs = Partial<Record<NativeAgentType, NativeModelCatalogState>>;

function statusText(type: NativeAgentType, state?: NativeModelCatalogState, health?: RuntimeHealth) {
  if (health?.available === false) return "运行环境不可用";
  switch (state?.status) {
    case "ready": return "";
    case "unsupported": return "引擎不支持列出模型";
    case "error": return "模型列表读取失败";
    case "empty": return type === "copilot" ? "VS Code 未返回可选模型" : "引擎未返回可选模型";
    default: return "读取中…";
  }
}

export default function NativeModelList({ query, files, refresh, onDraft }: {
  query: string; files?: ModelFiles; refresh: () => void; onDraft: (id: string, name: string, type: NativeAgentType) => void;
}) {
  const [catalogs, setCatalogs] = useState<Catalogs>({});
  const [health, setHealth] = useState<RuntimeHealth[]>([]);
  const [searchFold, setSearchFold] = useState<{ term: string; closed: NativeAgentType[] }>({ term: "", closed: [] });
  const [expanded, setExpanded] = useState<Partial<Record<NativeAgentType, boolean>>>({ codex: true });
  useEffect(() => {
    let live = true;
    const cancel = loadSettingsCatalogs(type => window.agentApi.listAgentModels(type), (type, state) =>
      setCatalogs(prev => ({ ...prev, [type]: state })));
    void window.agentApi.getRuntimeHealth().then(list => { if (live) setHealth(list); }).catch(() => {});
    return () => { live = false; cancel(); };
  }, []);

  const term = query.trim().toLowerCase();
  const closed = searchFold.term === term ? searchFold.closed : [];
  const groups = NATIVE_AGENT_TYPES.map(type => {
    const state = catalogs[type];
    const file = files?.[type];
    const title = AGENT_LABELS[type];
    const matches = !term || [type, title].join(" ").toLowerCase().includes(term);
    const rows = mergeModelRows(state?.models ?? [], file?.models ?? [])
      .filter(m => matches || [m.label, m.id, m.provider].join(" ").toLowerCase().includes(term));
    const status = statusText(type, state, health.find(h => h.agentType === type));
    return { type, title, rows, matches, status, fileError: file?.readError };
  });
  const loading = !files || groups.some(g => !catalogs[g.type] || catalogs[g.type]?.status === "loading");
  const visible = groups.filter(group => group.matches || group.rows.length);
  const total = visible.reduce((count, g) => count + g.rows.length, 0);

  return <section className="model-discovery" aria-label="原生模型">
    <header>
      <strong>{term ? "搜索结果" : "原生模型"}</strong>
      <span role="status">{total} 个模型{loading && " · 读取中…"}</span>
      <button className="settings-button" type="button" onClick={refresh}>
        <RefreshCw size={13} className={loading ? "model-refreshing" : undefined} />刷新
      </button>
    </header>
    {!visible.length && !loading && <p>没有匹配的原生模型</p>}
    {visible.map(({ type, title, rows, status, fileError }) => {
      const open = !!rows.length && (term ? !closed.includes(type) : !!expanded[type]);
      function toggle() {
        if (term) setSearchFold({ term, closed: open ? [...closed, type] : closed.filter(t => t !== type) });
        else setExpanded(prev => ({ ...prev, [type]: !open }));
      }
      return <section key={type} className="model-engine">
        <button type="button" className="model-engine-title" aria-expanded={open}
          disabled={!rows.length} onClick={toggle}>
          <AgentBrandIcon agentType={type} size={18} />
          <strong>{title}</strong>
          <span>{[fileError && "配置读取失败", status, rows.length].filter(Boolean).join(" · ")}</span>
          <ChevronRight size={15} style={{ visibility: rows.length ? "visible" : "hidden" }} />
        </button>
        {open && <ul>{rows.map(row => <li key={row.id}>
          <div>{row.label}
            {(row.id !== row.label || row.provider) && <small>{[row.provider, row.id !== row.label && row.id].filter(Boolean).join(" · ")}</small>}
          </div>
          {row.configuredDefault && <span>配置默认</span>}
          {row.current && <span>引擎当前</span>}
          <button type="button" className="settings-button" title="带入模型 ID，自行填写 API 地址和密钥" onClick={() => {
            const raw = [...(catalogs[type]?.models ?? []), ...(files?.[type]?.models ?? [])].find(m => nativeModelKey(m) === row.id);
            onDraft(raw?.id ?? row.id, row.label, type);
          }}>带入配置</button>
          {!row.runtime && <em>{status === "读取中…" ? "本机配置" : "仅配置"}</em>}
        </li>)}</ul>}
      </section>;
    })}
  </section>;
}
