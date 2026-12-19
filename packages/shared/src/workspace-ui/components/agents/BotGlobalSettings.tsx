import { useDialogDismiss } from "../../../motion/presence";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Box, ChevronDown, Network, Sparkles, X } from "lucide-react";
import type { ModelProfile } from "@agent/core/browser";
import { profileIsConfigured, useSettingsStore } from "../../stores/settingsStore";
import SessionLoading from "../sessions/SessionLoading";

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

export default function BotGlobalSettings({ mobileHome, onClose }: { mobileHome?: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const dismissDialog = useDialogDismiss(dialog, onClose);
  const titleId = useId();
  const formId = useId();
  const [draft, setDraft] = useState<SharedDefaults>();
  const [choices, setChoices] = useState<Record<Capability, Choice[]>>({ enabledSkills: [], enabledMCPServers: [] });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const loadFromSystem = useSettingsStore(state => state.loadFromSystem);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal?.();
    return () => { if (element?.open) element.close?.(); };
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([window.agentApi.getSettings(), window.agentApi.listSkills(), window.agentApi.mcpList()])
      .then(([settings, skills, servers]) => {
        if (!active) return;
        setDraft(settings);
        setChoices({
          enabledSkills: (skills as { name: string; enabled?: boolean }[]).filter(skill => skill.enabled !== false && skill.name !== "computer-use")
            .map(skill => ({ id: skill.name, label: skill.name })),
          enabledMCPServers: servers.filter(server => server.enabled !== false)
            .map(server => ({ id: server.id, label: server.name })),
        });
      })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "无法加载 Bot 全局配置"); });
    return () => { active = false; };
  }, [reload]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    setError("");
    setSaving(true);
    try {
      const { activeProfileId, enabledSkills, enabledMCPServers, revision } = draft;
      await window.agentApi.saveSettings({
        activeProfileId, enabledSkills: enabledSkills ?? null, enabledMCPServers: enabledMCPServers ?? null, revision,
      });
      await loadFromSystem();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return <dialog ref={dialog} className="personal-agent-panel" data-page="settings" data-mobile-home={mobileHome || undefined}
    data-task-page-overlay="" aria-labelledby={titleId}
    open={typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal ? true : undefined}
    onCancel={event => { event.preventDefault(); if (!saving) dismissDialog(); }}
    onClick={event => {
      if (saving || event.target !== event.currentTarget) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dismissDialog();
    }}>
    <header className="personal-agent-header">
      <div className="personal-agent-settings-heading">
        <h2 id={titleId}>Bot 全局配置</h2>
        <p>应用于所有 Bot 的默认设置</p>
      </div>
      <button type="button" className="ui-icon-button ui-icon-button--close ui-icon-button--danger" autoFocus disabled={saving}
        onClick={dismissDialog} aria-label="关闭 Bot 全局配置"><X size={16} aria-hidden="true" /></button>
    </header>
    <div className="personal-agent-body">
      {!draft && !error && <SessionLoading label="正在读取全局配置" />}
      {draft && <form id={formId} className="personal-agent-form" onSubmit={save}>
        <label className="personal-agent-setting-row">
          <Box size={17} aria-hidden="true" /><span>默认模型</span>
          <select value={draft.activeProfileId} disabled={saving} onChange={event => setDraft({ ...draft, activeProfileId: event.currentTarget.value })}>
            <option value="">跟随系统</option>
            {draft.profiles.map(profile => <option key={profile.id} value={profile.id} disabled={!profileIsConfigured(profile)}>
              {profile.name || profile.modelId}
            </option>)}
          </select>
        </label>
        {capabilityRows.map(({ key, label, Icon }) => {
          const selected = draft[key] ?? choices[key].map(choice => choice.id);
          return <details key={key} className="personal-agent-setting-group">
            <summary className="personal-agent-setting-row"><Icon size={17} aria-hidden="true" /><span>{label}</span>
              <small>{draft[key] === undefined ? "跟随系统" : `${choices[key].filter(choice => selected.includes(choice.id)).length} 项已选`}</small>
              <ChevronDown size={15} aria-hidden="true" />
            </summary>
            <label className="personal-agent-choice sidebar-row">
              <span>跟随系统</span>
              <input type="checkbox" checked={draft[key] === undefined} disabled={saving} onChange={event =>
                setDraft({ ...draft, [key]: event.currentTarget.checked ? undefined : selected })} />
            </label>
            {choices[key].map(choice => <label key={choice.id} className="personal-agent-choice sidebar-row">
              <span>{choice.label}</span>
              <input type="checkbox" checked={selected.includes(choice.id)} disabled={saving} onChange={event => setDraft({
                ...draft, [key]: event.currentTarget.checked ? [...selected, choice.id] : selected.filter(id => id !== choice.id),
              })} />
            </label>)}
            {!choices[key].length && <p className="personal-agent-empty">暂无已启用的{label}</p>}
          </details>;
        })}
      </form>}
    </div>
    {(draft || error) && <footer className="personal-agent-footer">
      {error && <p className="personal-agent-notice" data-error role="alert">{error}</p>}
      {error && <button className="ui-quiet-button" type="button" disabled={saving}
        onClick={() => { setError(""); setDraft(undefined); setReload(value => value + 1); }}>重新加载设置</button>}
      {draft && <button className="personal-agent-save sidebar-new-session-primary" type="submit" form={formId} disabled={saving}>
        {saving ? "保存中…" : "保存设置"}
      </button>}
    </footer>}
  </dialog>;
}
