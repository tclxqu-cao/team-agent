import { useSettingsScope } from "./layout/SettingsScope";
import { useEffect, useState } from "react";
import { Box, Network, Sparkles } from "lucide-react";
import type { ModelProfile } from "@agent/core/browser";
import { profileIsConfigured } from "../../stores/settingsStore";

type Capability = "enabledSkills" | "enabledMCPServers";
type SharedDefaults = Partial<Record<Capability, string[]>> & {
  activeProfileId: string;
  profiles: ModelProfile[];
  revision?: number;
};
type Choice = { id: string; label: string };

const capabilityRows = [
  { key: "enabledSkills", label: "技能", Icon: Sparkles },
  { key: "enabledMCPServers", label: "MCP 服务", Icon: Network },
] as const;

/** 设置弹窗里的 Bot 全局默认配置页签：复用 BotGlobalSettings 的数据与保存契约。 */
export default function BotSettingsPanel() {
  const { api, store: useScopedSettings } = useSettingsScope();
  const [draft, setDraft] = useState<SharedDefaults>();
  const [choices, setChoices] = useState<Record<Capability, Choice[]>>({ enabledSkills: [], enabledMCPServers: [] });
  const [notice, setNotice] = useState<{ message: string; error?: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const loadFromSystem = useScopedSettings(state => state.loadFromSystem);

  useEffect(() => {
    let active = true;
    void Promise.all([api.getSettings(), api.listSkills(), api.mcpList()])
      .then(([settings, skills, servers]) => {
        if (!active) return;
        setDraft(settings);
        setChoices({
          enabledSkills: (skills as { name: string; enabled?: boolean }[]).filter(skill => skill.enabled !== false && skill.name !== "computer-use")
            .map(skill => ({ id: skill.name, label: skill.name })),
          enabledMCPServers: (servers as { id: string; name: string; enabled?: boolean }[]).filter(server => server.enabled !== false)
            .map(server => ({ id: server.id, label: server.name })),
        });
      })
      .catch(cause => { if (active) setNotice({ message: cause instanceof Error ? cause.message : "无法加载 Bot 全局配置", error: true }); });
    return () => { active = false; };
  }, [reload]);

  async function save() {
    if (!draft || saving) return;
    setNotice(null);
    setSaving(true);
    try {
      const { activeProfileId, enabledSkills, enabledMCPServers, revision } = draft;
      await api.saveSettings({
        activeProfileId, enabledSkills: enabledSkills ?? null, enabledMCPServers: enabledMCPServers ?? null, revision,
      });
      await loadFromSystem();
      setNotice({ message: "Bot 默认设置已保存" });
    } catch (cause) {
      setNotice({ message: cause instanceof Error ? cause.message : "保存失败", error: true });
    } finally {
      setSaving(false);
    }
  }

  return <div className="settings-page settings-page--stacked">
    {notice && <p className="settings-notice" role={notice.error ? "alert" : "status"}>{notice.message}</p>}
    {!draft && !notice && <p role="status">正在打开设置…</p>}
    {draft && <>
      <section className="settings-group" aria-label="默认模型">
        <h3>默认模型</h3>
        <div className="settings-tiles">
          <label className="settings-row settings-tile">
            <Box size={18} aria-hidden="true" /><span>跟随系统</span>
            <input type="radio" name="bot-default-model" disabled={saving} checked={!draft.activeProfileId}
              onChange={() => setDraft({ ...draft, activeProfileId: "" })} />
          </label>
          {draft.profiles.map(profile => <label key={profile.id} className="settings-row settings-tile">
            <Box size={18} aria-hidden="true" /><span>{profile.name || profile.modelId}</span>
            <input type="radio" name="bot-default-model" checked={draft.activeProfileId === profile.id} disabled={saving || !profileIsConfigured(profile)}
              onChange={() => setDraft({ ...draft, activeProfileId: profile.id })} />
          </label>)}
        </div>
      </section>
      {capabilityRows.map(({ key, label, Icon }) => {
        const selected = draft[key] ?? choices[key].map(choice => choice.id);
        return <section key={key} className="settings-group" aria-label={label}>
          <h3>{label}</h3>
          <label className="settings-row">
            <Icon size={18} aria-hidden="true" /><span>跟随系统</span>
            <input type="checkbox" role="switch" className="settings-switch" checked={draft[key] === undefined} disabled={saving}
              onChange={event => setDraft({ ...draft, [key]: event.currentTarget.checked ? undefined : selected })} />
          </label>
          {draft[key] !== undefined && choices[key].map(choice => <label key={choice.id} className="settings-row">
            <span>{choice.label}</span>
            <input type="checkbox" checked={selected.includes(choice.id)} disabled={saving} onChange={event => setDraft({
              ...draft, [key]: event.currentTarget.checked ? [...selected, choice.id] : selected.filter(id => id !== choice.id),
            })} />
          </label>)}
          {draft[key] !== undefined && !choices[key].length && <p className="personal-agent-empty">暂无已启用的{label}</p>}
        </section>;
      })}
      <div className="settings-toolbar">
        {notice?.error && <button type="button" className="settings-button" onClick={() => { setNotice(null); setDraft(undefined); setReload(v => v + 1); }}>重新加载</button>}
        <button type="button" className="settings-button settings-button--primary" disabled={saving || !draft} onClick={() => void save()}>
          {saving ? "保存中…" : "保存设置"}
        </button>
      </div>
    </>}
  </div>;
}
