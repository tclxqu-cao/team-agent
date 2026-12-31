import { useSettingsScope } from "../settings/layout/SettingsScope";
import { Plus } from "lucide-react";
import { SyncButton, useSettingsFilter } from "../settings/NativeSettings";
import { useState, useEffect } from "react";
import type { AgentDefinition, ContextPlaceholder, AgentCapabilities } from "../../../contracts/agent-api.d.ts";

const BUILTIN_TOOLS = [
  { name: "read_file",  label: "读取文件" },
  { name: "write_file", label: "写入文件" },
  { name: "bash",       label: "执行命令" },
  { name: "web_fetch",  label: "网页抓取" },
  { name: "web_search", label: "网络搜索" },
  { name: "grep",       label: "文件搜索" },
];

function emptyCapabilities(): AgentCapabilities {
  return { profileId: "", enabledTools: [], enabledSkills: [], enabledMCPServers: [] };
}

function emptyAgent(): Omit<AgentDefinition, "id" | "created" | "updated"> {
  return {
    name: "",
    description: "",
    systemPrompt: "",
    contextPlaceholders: [],
    capabilities: emptyCapabilities(),
    isDefault: false,
  };
}

// ── Small shared button styles ──────────────────────────────────────────────
const btnSmall: React.CSSProperties = {
  padding: "5px 12px",
  borderRadius: 7,
  border: "1px solid var(--border-default)",
  background: "var(--bg-deep)",
  color: "var(--text-secondary)",
  fontSize: "var(--settings-text-size, 13px)",
  fontWeight: 500,
  cursor: "pointer",
};
const btnXs: React.CSSProperties = {
  padding: "3px 9px",
  borderRadius: 6,
  border: "1px solid var(--border-default)",
  background: "transparent",
  color: "var(--text-muted)",
  fontSize: "var(--settings-text-size, 13px)",
  cursor: "pointer",
};
const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "7px 10px",
  borderRadius: 7,
  border: "1px solid var(--border-default)",
  background: "var(--settings-control, var(--bg-surface))",
  color: "var(--text-primary)",
  fontSize: "var(--settings-text-size, 13px)",
  outline: "none",
  boxSizing: "border-box",
};
const labelStyle: React.CSSProperties = {
  fontSize: "var(--settings-text-size, 13px)",
  fontWeight: 550,
  color: "var(--text-muted)",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
  marginBottom: 5,
  display: "block",
};

// ── Context placeholder editor ───────────────────────────────────────────────
function PlaceholderRow({
  ph, onChange, onDelete,
}: {
  ph: ContextPlaceholder;
  onChange: (updated: ContextPlaceholder) => void;
  onDelete: () => void;
}) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1.5fr 1fr auto", gap: 6, alignItems: "center" }}>
      <input
        style={inputStyle}
        placeholder="变量名 (e.g. project)"
        value={ph.key}
        onChange={(e) => onChange({ ...ph, key: e.target.value })}
      />
      <input
        style={inputStyle}
        placeholder="说明"
        value={ph.description}
        onChange={(e) => onChange({ ...ph, description: e.target.value })}
      />
      <input
        style={inputStyle}
        placeholder="默认值"
        value={ph.defaultValue}
        onChange={(e) => onChange({ ...ph, defaultValue: e.target.value })}
      />
      <button onClick={onDelete} style={{ ...btnXs, color: "var(--danger)", borderColor: "color-mix(in srgb, var(--danger) 25%, var(--border-subtle))", flexShrink: 0 }}>✕</button>
    </div>
  );
}

// ── Full agent form ──────────────────────────────────────────────────────────
function AgentForm({
  initial,
  activeAgentId,
  onSave,
  onCancel,
}: {
  initial: Partial<AgentDefinition>;
  activeAgentId: string;
  onSave: (data: Omit<AgentDefinition, "id" | "created" | "updated">) => Promise<void>;
  onCancel: () => void;
}) {
  const { api, store: useScopedSettings } = useSettingsScope();
  const { profiles, loadFromSystem } = useScopedSettings();
  useEffect(() => { void loadFromSystem(); }, [loadFromSystem]);
  const [skills, setSkills] = useState<Array<{ name: string; description: string }>>([]);
  const [mcpServers, setMcpServers] = useState<Array<{ id: string; name: string }>>([]);

  const [draft, setDraft] = useState<Omit<AgentDefinition, "id" | "created" | "updated">>({
    ...emptyAgent(),
    ...initial,
    capabilities: { ...emptyCapabilities(), ...(initial.capabilities ?? {}) },
  });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!api) return;
    api.listSkills().then((list) => {
      setSkills((list as Array<{ name: string; description: string }>).filter((s) => s.name));
    }).catch(() => setError("技能列表读取失败，请重新打开编辑器"));
    api.mcpList().then(list => setMcpServers(list.filter(m => m.enabled !== false)))
      .catch(() => setError("MCP 列表读取失败，请重新打开编辑器"));
  }, []);

  const setCap = (update: Partial<AgentCapabilities>) =>
    setDraft((d) => ({ ...d, capabilities: { ...d.capabilities, ...update } }));

  const toggleCapability = (kind: "Tools" | "Skills" | "MCPServers", value: string, available: string[]) => {
    const key = `enabled${kind}` as const;
    const disabled = `disable${kind}` as const;
    const caps = draft.capabilities;
    const current = caps[disabled] ? [] : caps[key].length ? caps[key] : available;
    const next = current.includes(value) ? current.filter(n => n !== value) : [...current, value];
    setCap({ [key]: available.every(n => next.includes(n)) ? [] : next, [disabled]: !next.length });
  };
  const toggleTool = (name: string) => toggleCapability("Tools", name, BUILTIN_TOOLS.map(t => t.name));
  const toggleSkill = (name: string) => toggleCapability("Skills", name, skills.map(s => s.name));
  const toggleMCP = (id: string) => toggleCapability("MCPServers", id, mcpServers.map(m => m.id));

  const addPlaceholder = () =>
    setDraft((d) => ({
      ...d,
      contextPlaceholders: [...d.contextPlaceholders, { key: "", description: "", defaultValue: "" }],
    }));

  const updatePh = (i: number, updated: ContextPlaceholder) =>
    setDraft((d) => {
      const arr = [...d.contextPlaceholders];
      arr[i] = updated;
      return { ...d, contextPlaceholders: arr };
    });

  const deletePh = (i: number) =>
    setDraft((d) => ({ ...d, contextPlaceholders: d.contextPlaceholders.filter((_, j) => j !== i) }));

  const handleSave = async () => {
    if (!draft.name.trim()) { setError("名称为必填项"); return; }
    setSaving(true);
    try {
      await onSave(draft);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const isToolEnabled = (name: string) =>
    !draft.capabilities.disableTools && (draft.capabilities.enabledTools.length === 0 || draft.capabilities.enabledTools.includes(name));

  const sectionHead: React.CSSProperties = {
    fontSize: "var(--settings-section-title-size, 15px)",
    fontWeight: 650,
    color: "var(--text-muted)",
    textTransform: "uppercase",
    letterSpacing: "0.07em",
    marginBottom: 10,
    marginTop: 22,
    paddingBottom: 5,
    borderBottom: "1px solid var(--border-subtle)",
  };

  return (
    <div style={{ padding: "var(--settings-section-padding, 24px 28px)", background: "transparent", borderTop: "1px solid var(--border-subtle)" }}>
      {error && (
        <div style={{
          marginBottom: 12,
          padding: "8px 12px",
          borderRadius: 7,
          background: "color-mix(in srgb, var(--danger) 8%, var(--settings-card, var(--bg-surface)))",
          border: "1px solid color-mix(in srgb, var(--danger) 25%, var(--border-subtle))",
          color: "var(--danger)",
          fontSize: "var(--settings-detail-size, 12px)",
        }}>{error}</div>
      )}

      {/* ── Basic info ── */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <div>
          <label style={labelStyle}>名称 *</label>
          <input style={inputStyle} value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="智能体名称" />
        </div>
        <div>
          <label style={labelStyle}>描述</label>
          <input style={inputStyle} value={draft.description} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} placeholder="一句话描述" />
        </div>
      </div>

      {/* ── System prompt ── */}
      <div style={{ marginTop: 14 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 }}>
          <label style={{ ...labelStyle, marginBottom: 0 }}>角色设定 / 工作指令</label>
          <span style={{ fontSize: "var(--settings-meta-size, 11px)", color: "var(--text-muted)", opacity: 0.6 }}>支持 {"{{变量名}}"} 占位符</span>
        </div>
        <textarea
          value={draft.systemPrompt}
          onChange={(e) => setDraft((d) => ({ ...d, systemPrompt: e.target.value }))}
          placeholder={"你是一名专业的代码审查助手，请用中文回复所有问题。\n\n当前项目：{{project_name}}"}
          rows={6}
          style={{
            ...inputStyle,
            resize: "vertical",
            fontFamily: "var(--font-mono)",
            fontSize: "var(--settings-detail-size, 12px)",
            lineHeight: 1.6,
          }}
        />
      </div>

      {/* ── Context placeholders ── */}
      <p style={sectionHead}>上下文占位符</p>
      {draft.contextPlaceholders.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1.5fr 1fr auto", gap: 6 }}>
            {["变量名", "说明", "默认值", ""].map((h) => (
              <span key={h} style={{ fontSize: "var(--settings-meta-size, 11px)", color: "var(--text-muted)", letterSpacing: "0.05em" }}>{h}</span>
            ))}
          </div>
          {draft.contextPlaceholders.map((ph, i) => (
            <PlaceholderRow key={i} ph={ph} onChange={(u) => updatePh(i, u)} onDelete={() => deletePh(i)} />
          ))}
        </div>
      )}
      <button onClick={addPlaceholder} style={{ ...btnXs, color: "var(--accent)", borderColor: "color-mix(in srgb, var(--accent) 25%, var(--border-subtle))" }}>
        + 添加占位符
      </button>

      {/* ── Capabilities ── */}
      <p style={sectionHead}>能力配置</p>

      {/* Model */}
      <div style={{ marginBottom: 14 }}>
        <label style={labelStyle}>模型</label>
        <select
          value={draft.capabilities.profileId}
          onChange={(e) => setCap({ profileId: e.target.value })}
          style={{ ...inputStyle, cursor: "pointer" }}
        >
          <option value="">跟随会话模型</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>{p.name || p.modelId} ({p.provider})</option>
          ))}
        </select>
      </div>

      {/* Tools */}
      <div style={{ marginBottom: 14 }}>
        <p style={{ fontSize: "var(--settings-detail-size, 12px)", color: "var(--text-secondary)" }}>原生引擎按模型 ID 匹配，使用引擎自己的账号。技能和 MCP 限制适用于 AgentRoam 提供的能力。原生内置工具和轮数限制以角色指令传达。</p>
        <label style={labelStyle}>内置工具 {draft.capabilities.disableTools ? "（不启用）" : draft.capabilities.enabledTools.length === 0 ? "（全部启用）" : `（${draft.capabilities.enabledTools.length}/${BUILTIN_TOOLS.length}）`}</label>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {BUILTIN_TOOLS.map((t) => {
            const on = isToolEnabled(t.name);
            return (
              <button
                key={t.name}
                onClick={() => toggleTool(t.name)}
                style={{
                  padding: "4px 10px",
                  borderRadius: 20,
                  border: on ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                  background: on ? "var(--accent-dim)" : "transparent",
                  color: on ? "var(--accent)" : "var(--text-muted)",
                  fontSize: "var(--settings-detail-size, 12px)",
                  cursor: "pointer",
                  transition: "all 0.12s",
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>
        <p style={{ fontSize: "var(--settings-meta-size, 11px)", color: "var(--text-muted)", marginTop: 5, opacity: 0.7 }}>
          点击切换；全选时恢复为"全部启用"
        </p>
      </div>

      {/* Skills */}
      {skills.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <label style={labelStyle}>技能 {draft.capabilities.disableSkills ? "（不启用）" : draft.capabilities.enabledSkills.length === 0 ? "（全部）" : `（${draft.capabilities.enabledSkills.length}/${skills.length}）`}</label>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {skills.map((s) => {
              const on = !draft.capabilities.disableSkills && (draft.capabilities.enabledSkills.length === 0 || draft.capabilities.enabledSkills.includes(s.name));
              return (
                <button
                  key={s.name}
                  onClick={() => toggleSkill(s.name)}
                  title={s.description}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 20,
                    border: on ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                    background: on ? "var(--accent-dim)" : "transparent",
                    color: on ? "var(--accent)" : "var(--text-muted)",
                    fontSize: "var(--settings-detail-size, 12px)",
                    cursor: "pointer",
                    transition: "all 0.12s",
                  }}
                >
                  {s.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* MCP Servers */}
      {mcpServers.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <label style={labelStyle}>MCP 服务器 {draft.capabilities.disableMCPServers ? "（不启用）" : draft.capabilities.enabledMCPServers.length === 0 ? "（全部）" : `（${draft.capabilities.enabledMCPServers.length}/${mcpServers.length}）`}</label>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {mcpServers.map((m) => {
              const on = !draft.capabilities.disableMCPServers && (draft.capabilities.enabledMCPServers.length === 0 || draft.capabilities.enabledMCPServers.includes(m.id));
              return (
                <button
                  key={m.id}
                  onClick={() => toggleMCP(m.id)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 20,
                    border: on ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                    background: on ? "var(--accent-dim)" : "transparent",
                    color: on ? "var(--accent)" : "var(--text-muted)",
                    fontSize: "var(--settings-detail-size, 12px)",
                    cursor: "pointer",
                    transition: "all 0.12s",
                  }}
                >
                  {m.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Advanced */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", alignItems: "flex-end", paddingBottom: 2 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: "var(--settings-text-size, 13px)", color: "var(--text-secondary)" }}>
            <input
              type="checkbox"
              checked={draft.isDefault}
              onChange={(e) => setDraft((d) => ({ ...d, isDefault: e.target.checked }))}
              style={{ width: 14, height: 14, accentColor: "var(--accent)", cursor: "pointer" }}
            />
            新会话默认使用此智能体
          </label>
        </div>
      </div>

      {/* Actions */}
      <div style={{ display: "flex", gap: 8 }}>
        <button
          onClick={handleSave}
          disabled={saving}
          style={{
            ...btnSmall,
            background: "var(--settings-primary, var(--accent))",
            color: "var(--text-inverse)",
            border: "none",
            fontWeight: 600,
            opacity: saving ? 0.6 : 1,
          }}
        >
          {saving ? "保存中…" : "保存"}
        </button>
        <button onClick={onCancel} style={btnSmall}>取消</button>
      </div>
    </div>
  );
}

// ── Main AgentManager component ──────────────────────────────────────────────
export default function AgentManager() {
  const { api } = useSettingsScope();
  const matches = useSettingsFilter();
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [activeAgentIds, setActiveAgentIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeType, setNoticeType] = useState<"success" | "error">("success");

  const showNotice = (msg: string, type: "success" | "error" = "success") => {
    setNotice(msg);
    setNoticeType(type);
    setTimeout(() => setNotice(null), 2000);
  };

  const load = async () => {
    if (!api) return;
    const list = await api.listAgentDefs();
    setAgents(list);
    const s = await api.getSettings();
    setActiveAgentIds((s as Record<string, unknown>).activeAgentIds as string[] ?? []);
  };

  useEffect(() => { void load(); }, []);

  const handleCreate = async (data: Omit<AgentDefinition, "id" | "created" | "updated">) => {
    await api.createAgentDef(data as Record<string, unknown>);
    setIsNew(false);
    showNotice("智能体已创建");
    await load();
  };

  const handleUpdate = async (id: string, data: Omit<AgentDefinition, "id" | "created" | "updated">) => {
    await api.updateAgentDef(id, data as Record<string, unknown>);
    setEditingId(null);
    showNotice("保存成功");
    await load();
  };

  const handleDelete = async (id: string) => {
    await api.deleteAgentDef(id);
    if (editingId === id) setEditingId(null);
    showNotice("已删除");
    await load();
  };

  const handleSetActive = async (id: string) => {
    const result = await api.setActiveAgentDef(id);
    const newIds = (result as Record<string, unknown>).activeAgentIds as string[] ?? [];
    setActiveAgentIds(newIds);
    showNotice(newIds.includes(id) ? "输入框可选" : "已从输入框隐藏");
  };

  return (
    <div className="settings-page settings-page--stacked">
      {notice && (
        <div style={{
          marginBottom: "var(--settings-block-margin, 16px)",
          padding: "8px 14px",
          borderRadius: 8,
          border: noticeType === "success" ? "1px solid color-mix(in srgb, var(--success) 35%, var(--border-subtle))" : "1px solid color-mix(in srgb, var(--danger) 35%, var(--border-subtle))",
          background: noticeType === "success" ? "color-mix(in srgb, var(--success) 8%, var(--settings-card, var(--bg-surface)))" : "color-mix(in srgb, var(--danger) 8%, var(--settings-card, var(--bg-surface)))",
          color: noticeType === "success" ? "var(--success)" : "var(--danger)",
          fontSize: "var(--settings-text-size, 13px)",
        }}>{notice}</div>
      )}

      <div className="settings-toolbar">
        <button type="button" className="settings-button settings-button--primary settings-icon-action" aria-label="新建智能体" title="新建智能体"
          onClick={() => { setIsNew(true); setEditingId(null); }}>
          <Plus size={18} aria-hidden="true" />
        </button>
      </div>

      {/* New form */}
      {isNew && (
        <div style={{
          borderRadius: "var(--radius-sm)",
          border: "1px solid var(--border-default)",
          overflow: "hidden",
          marginBottom: "var(--settings-block-margin, 16px)",
        }}>
          <div style={{ padding: "10px 16px", background: "var(--settings-card, var(--bg-surface))", display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: "var(--settings-text-size, 13px)", fontWeight: 600, color: "var(--text-secondary)" }}>新建智能体</span>
          </div>
          <AgentForm
            initial={{}}
            activeAgentId={activeAgentIds[0] ?? ""}
            onSave={handleCreate}
            onCancel={() => setIsNew(false)}
          />
        </div>
      )}

      {/* Agent list */}
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--settings-section-gap, 10px)" }}>
        {agents.length === 0 && !isNew && (
          <div style={{
            padding: "28px 20px",
            borderRadius: "var(--radius-sm)",
            border: "1px dashed var(--border-subtle)",
            textAlign: "center",
            color: "var(--text-muted)",
            fontSize: "var(--settings-text-size, 13px)",
          }}>
            暂无智能体配置，点击「新建智能体」开始创建
          </div>
        )}

        {agents.filter(agent => matches(agent.name, agent.description)).map((agent) => {
          const isActive = activeAgentIds.includes(agent.id);
          const isEditing = agent.id === editingId;
          return (
            <div
              key={agent.id}
              style={{
                borderRadius: "var(--radius-sm)",
                border: `1px solid ${isActive ? "var(--accent)" : "var(--border-default)"}`,
                background: isActive ? "var(--settings-selected, var(--accent-dim))" : "var(--settings-card, var(--bg-surface))",
                overflow: "hidden",
                transition: "border-color 0.2s, background 0.2s",
              }}
            >
              {/* Card header */}
              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 10, padding: "12px 16px" }}>
                {/* Icon */}
                <div style={{
                  width: 34,
                  height: 34,
                  borderRadius: 8,
                  flexShrink: 0,
                  background: isActive ? "var(--accent)" : "var(--bg-deep)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={isActive ? "var(--text-inverse)" : "var(--text-muted)"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 1 0-16 0"/>
                  </svg>
                </div>

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: "var(--settings-text-size, 13px)", fontWeight: 600, color: "var(--text-primary)" }}>{agent.name}</span>
                    {isActive && <span style={{ fontSize: "var(--settings-meta-size, 11px)", fontWeight: 700, color: "var(--accent)", background: "var(--settings-selected, var(--accent-dim))", padding: "1px 6px", borderRadius: 4, letterSpacing: "0.05em" }}>可选</span>}
                    {agent.isDefault && <span style={{ fontSize: "var(--settings-meta-size, 11px)", color: "var(--text-muted)", background: "var(--bg-deep)", padding: "1px 6px", borderRadius: 4 }}>默认</span>}
                  </div>
                  {agent.description && (
                    <div style={{ fontSize: "var(--settings-detail-size, 12px)", color: "var(--text-muted)", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {agent.description}
                    </div>
                  )}
                  {/* Capability badges */}
                  <div style={{ display: "flex", gap: 5, marginTop: 5, flexWrap: "wrap" }}>
                    {agent.capabilities.profileId && (
                      <span style={{ fontSize: "var(--settings-meta-size, 11px)", padding: "1px 7px", borderRadius: 10, background: "var(--settings-selected, var(--accent-dim))", color: "var(--accent)", border: "1px solid color-mix(in srgb, var(--accent) 15%, var(--border-subtle))" }}>
                        自定义模型
                      </span>
                    )}
                    {agent.capabilities.enabledTools.length > 0 && (
                      <span style={{ fontSize: "var(--settings-meta-size, 11px)", padding: "1px 7px", borderRadius: 10, background: "var(--bg-deep)", color: "var(--text-muted)", border: "1px solid var(--border-subtle)" }}>
                        {agent.capabilities.enabledTools.length} 工具
                      </span>
                    )}
                    {agent.capabilities.enabledSkills.length > 0 && (
                      <span style={{ fontSize: "var(--settings-meta-size, 11px)", padding: "1px 7px", borderRadius: 10, background: "var(--bg-deep)", color: "var(--text-muted)", border: "1px solid var(--border-subtle)" }}>
                        {agent.capabilities.enabledSkills.length} 技能
                      </span>
                    )}
                    {agent.contextPlaceholders.length > 0 && (
                      <span style={{ fontSize: "var(--settings-meta-size, 11px)", padding: "1px 7px", borderRadius: 10, background: "var(--bg-deep)", color: "var(--text-muted)", border: "1px solid var(--border-subtle)" }}>
                        {agent.contextPlaceholders.length} 变量
                      </span>
                    )}
                  </div>
                </div>

                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <SyncButton id={agent.id} name={agent.name} />
                  <button
                    onClick={() => handleSetActive(agent.id)}
                    style={{
                      ...btnXs,
                      color: isActive ? "var(--accent)" : "var(--text-muted)",
                      borderColor: isActive ? "var(--accent)" : "var(--border-default)",
                      background: isActive ? "var(--accent-dim)" : "transparent",
                    }}
                  >
                    {isActive ? "隐藏" : "在输入框显示"}
                  </button>
                  <button onClick={() => setEditingId(isEditing ? null : agent.id)} style={btnXs}>
                    {isEditing ? "收起" : "编辑"}
                  </button>
                  <button
                    onClick={() => handleDelete(agent.id)}
                    style={{ ...btnXs, color: "var(--danger)", borderColor: "color-mix(in srgb, var(--danger) 25%, var(--border-subtle))" }}
                  >
                    删除
                  </button>
                </div>
              </div>

              {/* Inline editor */}
              {isEditing && (
                <AgentForm
                  initial={agent}
                  activeAgentId={activeAgentIds[0] ?? ""}
                  onSave={(data) => handleUpdate(agent.id, data)}
                  onCancel={() => setEditingId(null)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
