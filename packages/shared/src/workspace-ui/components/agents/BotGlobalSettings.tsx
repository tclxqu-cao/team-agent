import { useDialogDismiss } from "../../../motion/presence";
import { lazy, Suspense, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Box, ChevronRight, Network, Sparkles } from "lucide-react";
import type { ModelProfile } from "@agent/core/browser";
import { profileIsConfigured, useSettingsStore } from "../../stores/settingsStore";
import { useSettingsViewport } from "../settings/layout/useSettingsViewport";
import BotSettingsFrame from "./BotSettingsFrame";

type Capability = "enabledSkills" | "enabledMCPServers";
type SharedDefaults = Partial<Record<Capability, string[]>> & {
  activeProfileId: string;
  profiles: ModelProfile[];
  revision?: number;
  allowLegacyBrowserImport?: boolean;
};
type Choice = { id: string; label: string };
type SettingsPage = "defaults" | "mcp" | "models";
const MCPServerList = lazy(() => import("../settings/integrations/MCPServerList"));
const ModelSettings = lazy(() => import("../settings/SettingsPanel"));
const capabilityRows = [
  { key: "enabledSkills", label: "技能", Icon: Sparkles },
  { key: "enabledMCPServers", label: "MCP 服务", Icon: Network },
] as const;

const sections = [{ id: "model", label: "默认模型", icon: Box },
  ...capabilityRows.map(({ key, label, Icon }) => ({ id: key, label, icon: Icon }))] as const;

export default function BotGlobalSettings({ mobileHome, onClose, onSaved }: {
  mobileHome?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const dismissDialog = useDialogDismiss(dialog, onClose);
  const titleId = useId();
  const mobile = useSettingsViewport(dialog);
  const [active, setActive] = useState<"model" | Capability>("model");
  const [page, setPage] = useState<SettingsPage>("defaults");
  const loadedDefaults = useRef<SharedDefaults>();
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
    if (page !== "defaults") return;
    let active = true;
    void Promise.all([window.agentApi.getSettings(), window.agentApi.listSkills(), window.agentApi.mcpList()])
      .then(([settings, skills, servers]) => {
        if (!active) return;
        const previous = loadedDefaults.current;
        loadedDefaults.current = settings;
        setDraft(current => {
          if (!current || !previous) return settings;
          return {
            ...settings,
            activeProfileId: current.activeProfileId !== previous.activeProfileId
              && (!current.activeProfileId || settings.profiles.some((profile: ModelProfile) => profile.id === current.activeProfileId))
              ? current.activeProfileId : settings.activeProfileId,
            enabledSkills: current.enabledSkills !== previous.enabledSkills ? current.enabledSkills : settings.enabledSkills,
            enabledMCPServers: current.enabledMCPServers !== previous.enabledMCPServers ? current.enabledMCPServers : settings.enabledMCPServers,
          };
        });
        setChoices({
          enabledSkills: (skills as { name: string; enabled?: boolean }[]).filter(skill => skill.enabled !== false && skill.name !== "computer-use")
            .map(skill => ({ id: skill.name, label: skill.name })),
          enabledMCPServers: servers.filter(server => server.enabled !== false)
            .map(server => ({ id: server.id, label: server.name })),
        });
      })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "无法加载 Bot 全局配置"); });
    return () => { active = false; };
  }, [page, reload]);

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
      if (mobile) onSaved();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return <dialog ref={dialog} className={`app-settings bot-settings${!mobile && page === "defaults" ? " app-settings--workspace" : ""}`}
    data-page="settings" data-mobile-home={mobileHome || undefined}
    aria-labelledby={titleId}
    open={typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal ? true : undefined}
    onCancel={event => { event.preventDefault(); if (page !== "defaults") setPage("defaults"); else if (!saving) dismissDialog(); }}
    onClick={event => {
      if (saving || event.target !== event.currentTarget) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dismissDialog();
    }}>
    {page !== "defaults" ? <>
      <header className="app-settings__header">
        <button type="button" className="ui-icon-button" aria-label="返回 Bot 全局配置" onClick={() => setPage("defaults")}><ArrowLeft size={18} /></button>
        <h1 id={titleId}>{page === "mcp" ? "MCP 服务" : "模型配置"}</h1>
      </header>
      <div className="app-settings__content">
        <Suspense fallback={<p role="status">正在读取配置</p>}>
          {page === "mcp" ? <MCPServerList /> : <ModelSettings modelsOnly />}
        </Suspense>
      </div>
    </> : <BotSettingsFrame titleId={titleId} title="Bot 全局配置" mobile={mobile} sections={sections} active={active}
      onSelect={setActive} onSave={save} ready={Boolean(draft)} busy={saving} onDismiss={dismissDialog}
      notice={error ? { message: error, error: true } : undefined}
      onRetry={() => { setError(""); setDraft(undefined); setReload(value => value + 1); }}>
      {draft && <>
        {!mobile && <h2 className="bot-settings__section-title">{sections.find(section => section.id === active)?.label}</h2>}
        {draft.allowLegacyBrowserImport === false && <div className="personal-agent-account-actions">
          <button type="button" className="settings-button" disabled={saving} onClick={() => setPage("models")}>管理模型</button>
          <button type="button" className="settings-button" disabled={saving} onClick={() => setPage("mcp")}>管理 MCP</button>
        </div>}
        {mobile ? <section className="settings-group">
          <label className="settings-row">
            <Box size={18} aria-hidden="true" /><span>默认模型</span>
            <select value={draft.activeProfileId} disabled={saving} onChange={event => setDraft({ ...draft, activeProfileId: event.currentTarget.value })}>
              <option value="">跟随系统</option>
              {draft.profiles.map(profile => <option key={profile.id} value={profile.id} disabled={!profileIsConfigured(profile)}>
                {profile.name || profile.modelId}
              </option>)}
            </select>
          </label>
        </section> : active === "model" && <section className="settings-tiles" aria-label="默认模型">
          <label className="settings-row settings-tile">
            <Box size={18} aria-hidden="true" /><span>跟随系统</span>
            <input type="radio" name="model" disabled={saving} checked={!draft.activeProfileId}
              onChange={() => setDraft({ ...draft, activeProfileId: "" })} />
          </label>
          {draft.profiles.map(profile => <label key={profile.id} className="settings-row settings-tile">
            <Box size={18} aria-hidden="true" /><span>{profile.name || profile.modelId}</span>
            <input type="radio" name="model" checked={draft.activeProfileId === profile.id} disabled={saving || !profileIsConfigured(profile)}
              onChange={() => setDraft({ ...draft, activeProfileId: profile.id })} />
          </label>)}
        </section>}
        {capabilityRows.map(({ key, label, Icon }) => {
          if (!mobile && active !== key) return null;
          const selected = draft[key] ?? choices[key].map(choice => choice.id);
          const content = <>
            <label className="settings-row">
              <span>跟随系统</span>
              <input type="checkbox" role="switch" className="settings-switch" checked={draft[key] === undefined} disabled={saving}
                onChange={event => setDraft({ ...draft, [key]: event.currentTarget.checked ? undefined : selected })} />
            </label>
            {choices[key].map(choice => <label key={choice.id} className="settings-row">
              <span>{choice.label}</span>
              <input type="checkbox" checked={selected.includes(choice.id)} disabled={saving} onChange={event => setDraft({
                ...draft, [key]: event.currentTarget.checked ? [...selected, choice.id] : selected.filter(id => id !== choice.id),
              })} />
            </label>)}
            {!choices[key].length && <p className="personal-agent-empty">暂无已启用的{label}</p>}
          </>;
          return mobile ? <details key={key} className="settings-group">
            <summary className="settings-row"><Icon size={18} aria-hidden="true" /><span>{label}</span>
              <small>{draft[key] === undefined ? "跟随系统" : `${choices[key].filter(choice => selected.includes(choice.id)).length} 项已选`}</small>
              <ChevronRight size={16} aria-hidden="true" />
            </summary>
            {content}
          </details> : <section key={key} className="settings-group">{content}</section>;
        })}
      </>}
    </BotSettingsFrame>}
  </dialog>;
}
