import { useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import type { SyncItem } from "../../../contracts/native-settings";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import SettingsSplitPane from "./layout/SettingsSplitPane";

const icons: Record<string, "codex" | "claude-code" | "opencode" | "qoder" | "workbuddy" | "zcode" | "copilot" | "grok" | "deepseek-harness" | "agy"> = {
  Codex: "codex", "Claude Code": "claude-code", OpenCode: "opencode", Qoder: "qoder", WorkBuddy: "workbuddy", ZCode: "zcode", Copilot: "copilot", Grok: "grok", DeepSeek: "deepseek-harness", Antigravity: "agy",
};
function Brand({ name, size }: { name: string; size: number }) {
  const agentType = icons[name];
  return agentType ? <AgentBrandIcon agentType={agentType} size={size} /> : <span aria-hidden="true" style={{ width: size, height: size }} />;
}

export default function NativeItemsSplit({ items, busy, query, onQuery, onAdd, split }: {
  items: readonly SyncItem[];
  busy: boolean;
  query: string;
  onQuery(query: string): void;
  onAdd(item: SyncItem): void;
  split: boolean;
}) {
  const groupsMap = new Map<string, SyncItem[]>();
  for (const item of items) {
    const group = groupsMap.get(item.target) ?? [];
    group.push(item);
    groupsMap.set(item.target, group);
  }
  const groups = [...groupsMap].map(([target, rows]) => ({ target, rows }));
  const [open, setOpen] = useState<Partial<Record<string, boolean>>>();
  const [selectedId, setSelectedId] = useState<string>();
  const entries = groups.flatMap(group => group.rows.map(row => ({ target: group.target, row })));
  const selected = entries.find(entry => `${entry.target}:${entry.row.id}` === selectedId) ?? entries[0];
  const firstTarget = groups[0]?.target;
  const search = <label className="settings-search">
    <Search size={15} aria-hidden="true" />
    <input type="search" aria-label="搜索名称" placeholder="搜索名称" value={query}
      onChange={event => onQuery(event.target.value)} />
  </label>;
  const body = !groups.length ? <p className="settings-split__empty">{query ? "没有匹配项" : "没有发现原生配置"}</p>
    : groups.map(group => {
      const expanded = open?.[group.target] ?? (query ? true : group.target === firstTarget);
      return <div key={group.target}>
        <button type="button" className="settings-split__group" aria-expanded={expanded}
          onClick={() => setOpen(prev => ({ ...prev, [group.target]: !expanded }))}>
          <ChevronRight size={13} aria-hidden="true" />
          <Brand name={group.target} size={14} />
          <span>{group.target}</span>
          <small>{group.rows.length}</small>
        </button>
        {expanded && group.rows.map(row => {
          const key = `${group.target}:${row.id}`;
          if (!split) return <div key={key} className="settings-card native-list__row"
            aria-pressed={selected?.row === row} onClick={() => setSelectedId(key)}>
            <Brand name={group.target} size={16} />
            <div><strong>{row.name}</strong>{row.note && <small>{row.note}</small>}</div>
            {!row.disabled && <button type="button" disabled={busy} className="settings-button"
              onClick={event => { event.stopPropagation(); onAdd(row); }}>添加到 AgentRoam</button>}
          </div>;
          return <button key={key} type="button" className="settings-split__item"
            aria-pressed={selected?.row === row} onClick={() => setSelectedId(key)}>
            <span className="settings-split__item-label"><strong>{row.name}</strong>
              {row.note && <span className="settings-provider__model">{row.note}</span>}
            </span>
            {row.disabled && <span className="settings-split__badge">已停用</span>}
          </button>;
        })}
      </div>;
    });
  if (!split) return <div className="native-list">
    <div className="settings-toolbar">{search}</div>
    {body}
  </div>;
  return <SettingsSplitPane label="原生配置"
    toolbar={search}
    list={body}
    title={selected ? selected.row.name : "原生配置"}
    icon={selected ? <Brand name={selected.target} size={20} /> : <Search size={20} aria-hidden="true" />}
    actions={selected && !selected.row.disabled && <button type="button" className="settings-button settings-button--primary"
      disabled={busy} onClick={() => onAdd(selected.row)}>添加到 AgentRoam</button>}>
    {selected ? <div className="native-model-detail">
      <div className="settings-row"><span>引擎</span><span>{selected.target}</span></div>
      {selected.row.note && <div className="settings-row"><span>说明</span><span>{selected.row.note}</span></div>}
      {selected.row.disabled && <p className="settings-split__empty">该配置已停用，无法导入。</p>}
    </div> : <p className="settings-split__empty">{query ? "没有匹配项" : "没有发现原生配置"}</p>}
  </SettingsSplitPane>;
}
