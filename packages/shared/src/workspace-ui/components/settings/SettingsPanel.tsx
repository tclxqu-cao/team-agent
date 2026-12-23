import { SyncButton, useSettingsFilter, useModelDraft } from "../settings/NativeSettings";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Bell, BellRing, Check, CheckCheck, GitBranch, ListChecks, MessageCircleQuestion, Monitor, Volume2 } from "lucide-react";
import { hasAutoCreateWorktreeChanges, hasTaskNotificationChanges, useSettingsStore } from "../../stores/settingsStore";
import type { MagpieConnectionInput, MagpieModel, ModelProfile } from "../../../contracts/agent-api.d.ts";
import AppActionNotice, { type AppActionNoticeValue } from "../notifications/AppActionNotice";

import MacDesktopUnlockSettings from "./MacDesktopUnlockSettings";

const PROVIDERS = [
  { value: "magpie", label: "Magpie" },
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "deepseek", label: "DeepSeek" },
  { value: "aihub", label: "AI Hub（网页版）" },
];

const PROVIDER_DEFAULT_MODELS: Record<string, string> = {
  anthropic: "claude-sonnet-4-6",
  openai: "gpt-4o",
  deepseek: "deepseek-chat",
  aihub: "deepseek",
};

function emptyProfile(): Omit<ModelProfile, "id"> {
  return {
    name: "",
    provider: "magpie",
    modelId: "",
    apiKey: "",
    baseUrl: "",
  };
}

function isStoredKey(apiKey: string) {
  return ["managed", "__agentroam_stored_secret__"].includes(apiKey);
}

export function ModelSettings() { return <SettingsPanel modelsOnly />; }

export default function SettingsPanel({ modelsOnly = false, actions, links }: {
  modelsOnly?: boolean;
  actions?: HTMLDivElement | null;
  links?: ReactNode;
}) {
  const matches = useSettingsFilter();
  const initialModel = useModelDraft();
  const {
    revision,
    profiles, activeProfileId,
    taskNotifications, autoCreateWorktree,
    setField, loadFromSystem, saveToSystem,
    addProfile, updateProfile, switchActiveProfile,
  } = useSettingsStore();

  const panelRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeType, setNoticeType] = useState<"success" | "error">("success");
  const [actionNotice, setActionNotice] = useState<AppActionNoticeValue | null>(null);
  // Profile editor state
  const [savingReminders, setSavingReminders] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isNew, setIsNew] = useState(!!initialModel);
  const [draft, setDraft] = useState<Omit<ModelProfile, "id">>({ ...emptyProfile(), ...initialModel });

  useEffect(() => { loadFromSystem(); }, []);

  const startNew = () => {
    setNotice(null);
    setIsNew(true);
    setEditingId(null);
    setDraft(emptyProfile());
  };

  const startEdit = (p: ModelProfile) => {
    setNotice(null);
    setIsNew(false);
    setEditingId(p.id);
    setDraft({
      name: p.name,
      provider: p.provider,
      modelId: p.modelId,
      apiKey: isStoredKey(p.apiKey) ? "" : p.apiKey,
      baseUrl: p.baseUrl,
      maxOutputTokens: p.maxOutputTokens,
      requestTimeoutSeconds: p.requestTimeoutSeconds,
      balanceQuery: p.balanceQuery,
    });
  };

  const cancelEdit = () => { setEditingId(null); setIsNew(false); setNotice(null); };

  const saveDraft = async () => {
    // aihub 模型来源（桌面 AI Hub 网页模型）不需要 API Key
    const apiKeyRequired = draft.provider !== "aihub";
    const editingProfile = editingId ? profiles.find((profile) => profile.id === editingId) : undefined;
    const hasStoredApiKey = Boolean(editingProfile && isStoredKey(editingProfile.apiKey));
    if (!draft.name.trim() || (apiKeyRequired && !draft.apiKey.trim() && !hasStoredApiKey) || !draft.modelId.trim()) {
      setNotice(apiKeyRequired ? "名称、API Key 和模型 ID 为必填项" : "名称和模型 ID（AI Hub 站点 ID）为必填项");
      setNoticeType("error");
      return;
    }
    const balanceQuery = draft.balanceQuery;
    if (balanceQuery && (!balanceQuery.path || !balanceQuery.field)) {
      setNotice("请输入额度接口路径和额度字段");
      setNoticeType("error");
      return;
    }
    try {
      if (isNew) addProfile(draft);
      else if (editingId) updateProfile(editingId, draft);
      await saveToSystem();
      setEditingId(null);
      setIsNew(false);
      setNotice(null);
      setActionNotice({ message: "模型配置保存成功", type: "success" });
    } catch (error) {
      setActionNotice({ message: error instanceof Error ? error.message : "模型配置保存失败", type: "error" });
    }
  };

  const handleDelete = async (ids: string[]) => {
    const remaining = profiles.filter(profile => !ids.includes(profile.id));
    const active = ids.includes(activeProfileId) ? remaining[0]?.id ?? "" : activeProfileId;
    try {
      await window.agentApi.saveSettings({
        revision, profiles: remaining, activeProfileId: active,
        ...(remaining.length === 0 ? { modelId: "" } : {}),
      });
      if (editingId && ids.includes(editingId)) cancelEdit();
      await loadFromSystem();
    } catch (error) {
      setActionNotice({ message: error instanceof Error ? error.message : "删除失败", type: "error" });
    }
  };

  const onMagpieSaved = async () => {
    await loadFromSystem();
    cancelEdit();
    setNotice(null);
    setActionNotice({ message: "Magpie 模型已保存，可在输入框中切换", type: "success" });
  };

  const handleSwitch = async (id: string) => {
    await switchActiveProfile(id);
    setNotice("已切换模型");
    setNoticeType("success");
    setTimeout(() => setNotice(null), 1500);
  };

  const handleSaveGeneral = async () => {
    setSavingReminders(true);
    try {
      await saveToSystem();
      setActionNotice({ message: "通用设置已保存", type: "success" });
    } catch (err) {
      setActionNotice({ message: err instanceof Error ? err.message : "通用设置保存失败", type: "error" });
    } finally {
      setSavingReminders(false);
    }
  };

  const saveGeneral = <button type="button"
    className={links ? "app-settings__header-action app-settings__header-action--save" : "settings-button settings-button--primary"}
    aria-label={savingReminders ? "保存中" : "保存设置"}
    data-changed={hasTaskNotificationChanges(taskNotifications) || hasAutoCreateWorktreeChanges(autoCreateWorktree)}
    disabled={savingReminders} onClick={handleSaveGeneral}>
    {links ? <Check size={22} aria-hidden="true" /> : savingReminders ? "保存中…" : "保存设置"}
  </button>;
  const feedback = notice && <p className="settings-notice" role={noticeType === "error" ? "alert" : "status"}>{notice}</p>;

  return (
    <div ref={panelRef} className="settings-page settings-general">
      {modelsOnly ? (
      <section className="settings-card" aria-label="模型提供商">
        <div className="settings-card__heading settings-head-row">
          <h2>模型提供商</h2>
          <div className="settings-actions">
            <button type="button" className="settings-button settings-button--primary" onClick={startNew}>添加提供商</button>
          </div>
        </div>
        <div className="settings-provider-list">
          {isNew && (
            <div className="settings-provider">
              <div className="settings-provider__form settings-fields">
                <ProviderSelect value={draft.provider} onChange={provider => {
                  setNotice(null);
                  setDraft({ ...emptyProfile(), ...initialModel, provider, modelId: initialModel?.modelId ?? PROVIDER_DEFAULT_MODELS[provider] ?? "" });
                }} />
                {draft.provider === "magpie" ? (
                  <MagpieForm revision={revision} onSaved={onMagpieSaved} onCancel={cancelEdit} />
                ) : (
                  <ProfileForm draft={draft} setDraft={setDraft} hasStoredApiKey={false} onSave={saveDraft} onCancel={cancelEdit} />
                )}
                {feedback}
              </div>
            </div>
          )}
          {!profiles.length && !isNew && <p className="settings-copy settings-card__empty">添加提供商后，即可在输入框里选择模型。</p>}
          {profiles.map(p => {
            const group = p.magpieConnectionId
              ? profiles.filter(profile => profile.magpieConnectionId === p.magpieConnectionId)
              : [p];
            if (p !== group[0] || !group.some(item => matches(item.name, item.modelId))) return null;
            const isMagpie = p.provider === "magpie";
            const isActive = group.some(profile => profile.id === activeProfileId);
            const isEditing = p.id === editingId;
            return (
              <div key={p.id} className="settings-provider" data-active={isActive}>
                <div className="settings-provider__row profile-row">
                  <div className="settings-provider__identity">
                    <div className="settings-provider__title">
                      <strong>{isMagpie ? "Magpie" : p.name || p.modelId}</strong>
                      {isActive && <span className="settings-provider__state">使用中</span>}
                    </div>
                    <p className="settings-provider__model">{isMagpie ? `${group.length} 个模型` : p.modelId}</p>
                  </div>
                  <div className="settings-actions profile-row-actions">
                    <SyncButton id={p.id} name={p.name} choices={group.map(item => ({ id: item.id, name: item.name + " · " + item.modelId }))} />
                    {!isActive && !isMagpie && <button type="button" className="settings-button" onClick={() => void handleSwitch(p.id)}>切换</button>}
                    <button type="button" className="settings-button" aria-expanded={isEditing} onClick={() => isEditing ? cancelEdit() : startEdit(p)}>
                      {isEditing ? "收起" : "编辑"}
                    </button>
                    <button type="button" className="settings-button settings-button--danger" onClick={() => void handleDelete(group.map(profile => profile.id))}>
                      删除
                    </button>
                  </div>
                </div>
                {isEditing && <div className="settings-provider__form">
                  {isMagpie || draft.provider === "magpie" ? (
                    <MagpieForm savedProfiles={group} initialConnection={isMagpie ? undefined : draft}
                      revision={revision} onSaved={onMagpieSaved} onCancel={cancelEdit} />
                  ) : (
                    <ProfileForm draft={draft} setDraft={setDraft} hasStoredApiKey={isStoredKey(p.apiKey)} editProvider
                      onSave={saveDraft} onCancel={cancelEdit}
                      onLoadMagpie={p.provider === "openai" && p.baseUrl.trim()
                        ? () => setDraft(current => ({ ...current, provider: "magpie" }))
                        : undefined}
                    />
                  )}
                  {feedback}
                </div>}
              </div>
            );
          })}
        </div>
        {!isNew && !editingId && feedback}
      </section>) : (
      <>
        <section className="settings-group settings-reminders" aria-label="通知与提醒">
          <h3><Bell size={18} aria-hidden="true" />通知与提醒</h3>
          <div className="settings-tiles">
            {([
              ["completionEnabled", "任务完成通知", CheckCheck],
              ["approvalEnabled", "需要审批或回答时通知", MessageCircleQuestion],
              ["todoEnabled", "待办提醒与执行结果", ListChecks],
              ["soundEnabled", "播放提示音", Volume2],
              ["notifyWhileForeground", "应用在前台时也显示系统通知", BellRing],
            ] as const).map(([key, label, Icon]) => (
              <label key={key} className="settings-row settings-tile">
                <Icon size={18} aria-hidden="true" /><span>{label}</span>
                <input type="checkbox" role="switch" className="settings-switch" checked={taskNotifications[key] ?? true} disabled={savingReminders}
                  onChange={event => setField("taskNotifications", { ...taskNotifications, [key]: event.target.checked })} />
              </label>
            ))}
          </div>
        </section>
        <section className="settings-group">
          <h3><Monitor size={18} aria-hidden="true" />工作区</h3>
          <label className="settings-row">
            <GitBranch size={18} aria-hidden="true" /><span>新会话自动创建 Worktree</span>
            <input type="checkbox" role="switch" className="settings-switch" checked={autoCreateWorktree} disabled={savingReminders}
              onChange={event => setField("autoCreateWorktree", event.target.checked)} />
          </label>
        </section>
        {links}
        <MacDesktopUnlockSettings />
        {actions ? createPortal(saveGeneral, actions) : saveGeneral}
      </>)}
      <AppActionNotice notice={actionNotice} onDismiss={setActionNotice}
        portalTarget={panelRef.current?.closest("dialog")} />
    </div>
  );
}

// ── ProfileForm ──────────────────────────────────────────────────────────────

function ProviderSelect({ value, onChange, includeMagpie = true }: {
  value: string;
  onChange: (provider: string) => void;
  includeMagpie?: boolean;
}) {
  return (
    <Field label="提供商">
      <select aria-label="提供商" value={value} onChange={event => onChange(event.target.value)}>
        {PROVIDERS.filter(provider => includeMagpie || provider.value !== "magpie")
          .map(provider => <option key={provider.value} value={provider.value}>{provider.label}</option>)}
      </select>
    </Field>
  );
}

function MagpieForm({ savedProfiles = [], initialConnection, revision, onSaved, onCancel }: {
  savedProfiles?: ModelProfile[];
  initialConnection?: Pick<MagpieConnectionInput, "baseUrl" | "apiKey">;
  revision?: number;
  onSaved: () => Promise<void>;
  onCancel: () => void;
}) {
  const saved = savedProfiles[0];
  const connectionId = saved?.magpieConnectionId;
  const legacyProfileId = saved?.provider === "openai" ? saved.id : undefined;
  const savedBaseUrl = saved?.baseUrl;
  const savedKeyAvailable = Boolean(saved?.apiKey);
  const initialBaseUrl = initialConnection?.baseUrl ?? savedBaseUrl ?? "";
  const initialApiKey = initialConnection?.apiKey ?? "";
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [apiKey, setApiKey] = useState(initialApiKey);
  const [models, setModels] = useState<MagpieModel[] | null>(null);
  const [selected, setSelected] = useState(() => new Set(savedProfiles.map(profile => profile.modelId)));
  const [pending, setPending] = useState<"list" | "save" | null>(null);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const hasStoredKey = savedKeyAvailable && baseUrl.trim() === savedBaseUrl;
  const canFetch = Boolean(baseUrl.trim() && (apiKey.trim() || hasStoredKey));
  const input = { baseUrl, apiKey, connectionId, legacyProfileId };
  const available = models?.filter(model => {
    const query = search.trim().toLowerCase();
    return model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query);
  });
  const missing = models ? [...selected].filter(id => !models.some(model => model.id === id)) : [];

  const listModels = useCallback(async (connection: MagpieConnectionInput) => {
    setPending("list");
    setError("");
    try {
      setModels((await window.agentApi.listMagpieModels(connection)).models);
    } catch (error) {
      setError(error instanceof Error ? error.message : "拉取模型失败");
    } finally {
      setPending(null);
    }
  }, []);

  useEffect(() => {
    if (initialBaseUrl.trim() && (initialApiKey.trim() || (savedKeyAvailable && initialBaseUrl.trim() === savedBaseUrl))) {
      void listModels({ baseUrl: initialBaseUrl, apiKey: initialApiKey, connectionId, legacyProfileId });
    }
  }, [connectionId, initialBaseUrl, initialApiKey, legacyProfileId, listModels, savedBaseUrl, savedKeyAvailable]);

  const save = async () => {
    setPending("save");
    setError("");
    try {
      await window.agentApi.saveMagpieModels({ ...input, modelIds: [...selected], revision });
      await onSaved();
    } catch (error) {
      setError(error instanceof Error ? error.message : "保存模型失败");
    } finally {
      setPending(null);
    }
  };

  const toggle = (id: string, checked: boolean) => setSelected(current => {
    const next = new Set(current);
    if (checked) next.add(id);
    else next.delete(id);
    return next;
  });

  return (
    <div className="settings-fields">
      <Field label="接口地址">
        <input aria-label="接口地址" value={baseUrl} disabled={Boolean(pending)}
          onChange={event => { setBaseUrl(event.target.value); setModels(null); setError(""); }} />
      </Field>
      <Field label="API 密钥">
        <input aria-label="API 密钥" type="password" value={apiKey} disabled={Boolean(pending)}
          placeholder={hasStoredKey ? "已保存" : undefined}
          onChange={event => { setApiKey(event.target.value); setModels(null); setError(""); }} />
      </Field>
      <div>
        <button type="button" className="settings-button" disabled={!canFetch || Boolean(pending)} onClick={() => void listModels(input)}>
          {pending === "list" ? "正在拉取…" : saved ? "重新拉取模型" : "拉取模型"}
        </button>
      </div>
      {models && (
        <>
          {models.length > 0 ? (
            <Field label={`选择模型（已选 ${selected.size}）`}>
              <input aria-label="搜索模型" placeholder="搜索模型" value={search} onChange={event => setSearch(event.target.value)} />
              <div className="settings-model-list">
                {available?.map(model => (
                  <label key={model.id} className="settings-model-choice">
                    <input type="checkbox" checked={selected.has(model.id)} disabled={Boolean(pending)}
                      onChange={event => toggle(model.id, event.target.checked)} />
                    <span style={{ overflowWrap: "anywhere" }}>{model.name} {model.name !== model.id && <small style={{ color: "var(--text-muted)" }}>{model.id}</small>}</span>
                  </label>
                ))}
                {!available?.length && <span>没有匹配的模型</span>}
              </div>
            </Field>
          ) : <span>Magpie 当前没有可选模型</span>}
          {missing.length > 0 && (
            <Field label="勾选中的模型已从目录下架，请取消勾选">
              {missing.map(id => (
                <label key={id} className="settings-model-choice">
                  <input type="checkbox" checked onChange={() => toggle(id, false)} /> {id}
                </label>
              ))}
            </Field>
          )}
        </>
      )}
      {error && <div role="alert" style={{ color: "var(--danger)", fontSize: 13 }}>{error}</div>}
      <div className="settings-actions">
        <button type="button" className="settings-button settings-button--primary" disabled={!models || !selected.size || Boolean(missing.length) || Boolean(pending)}
          onClick={() => void save()}>{pending === "save" ? "正在保存…" : "保存模型"}</button>
        <button type="button" className="settings-button" disabled={Boolean(pending)} onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}

interface ProfileFormProps {
  draft: Omit<ModelProfile, "id">;
  setDraft: React.Dispatch<React.SetStateAction<Omit<ModelProfile, "id">>>;
  hasStoredApiKey: boolean;
  editProvider?: boolean;
  onLoadMagpie?: () => void;
  onSave: () => void;
  onCancel: () => void;
}

function ProfileForm({ draft, setDraft, hasStoredApiKey, editProvider, onLoadMagpie, onSave, onCancel }: ProfileFormProps) {
  const set = (key: "name" | "modelId" | "apiKey" | "baseUrl", value: string) =>
    setDraft(current => ({ ...current, [key]: value }));
  const [advanced, setAdvanced] = useState(Boolean(draft.baseUrl || draft.balanceQuery));
  const [quotaQueryOpen, setQuotaQueryOpen] = useState(Boolean(draft.balanceQuery));
  const updateBalanceQuery = (change: Partial<NonNullable<ModelProfile["balanceQuery"]>>) => setDraft(current => ({
    ...current, balanceQuery: { path: "", field: "", ...current.balanceQuery, ...change },
  }));

  return (
    <div className="settings-fields">
      {editProvider && <ProviderSelect value={draft.provider} includeMagpie={false} onChange={provider => setDraft(current => ({
        ...current, provider, modelId: PROVIDER_DEFAULT_MODELS[provider] ?? "", requestTimeoutSeconds: undefined, balanceQuery: null,
      }))} />}
      <Field label="名称">
        <input aria-label="名称" value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder="我的 Claude" />
      </Field>
      <Field label="模型 ID">
        <input aria-label="模型 ID" value={draft.modelId} onChange={(e) => set("modelId", e.target.value)} placeholder={PROVIDER_DEFAULT_MODELS[draft.provider]} />
      </Field>
      {draft.provider === "aihub" ? (
        <p className="settings-copy">模型 ID 填 AI Hub 站点 ID。使用时需保持桌面端在线，并登录对应站点。</p>
      ) : (
        <>
          <Field label="API 密钥">
            <input
              type="password"
              value={draft.apiKey}
              onChange={(e) => set("apiKey", e.target.value)}
              placeholder={hasStoredApiKey ? "••••••••••••" : "sk-..."}
              aria-label={hasStoredApiKey ? "API 密钥（已保存）" : "API 密钥"}
            />
          </Field>
          <details className="settings-disclosure" open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}>
            <summary>高级选项</summary>
            <div className="settings-fields">
              <Field label="接口地址（可选）">
                <input aria-label="接口地址（可选）" value={draft.baseUrl} onChange={event => set("baseUrl", event.target.value)} placeholder="https://api.anthropic.com" />
              </Field>
              <details className="settings-disclosure" open={quotaQueryOpen} onToggle={event => setQuotaQueryOpen(event.currentTarget.open)}>
                <summary>自定义额度查询</summary>
                <div className="settings-fields">
                  <Field label="额度接口路径">
                    <input aria-label="额度接口路径" placeholder="/api/usage/token" value={draft.balanceQuery?.path ?? ""}
                      onChange={event => updateBalanceQuery({ path: event.target.value.trim() })} />
                  </Field>
                  <Field label="额度字段">
                    <input aria-label="额度字段" placeholder="data.total_available" value={draft.balanceQuery?.field ?? ""}
                      onChange={event => updateBalanceQuery({ field: event.target.value.trim() })} />
                  </Field>
                  <Field label="额度单位（可选）">
                    <input aria-label="额度单位（可选）" placeholder="例如 USD" maxLength={16} value={draft.balanceQuery?.unit ?? ""}
                      onChange={event => updateBalanceQuery({ unit: event.target.value || undefined })} />
                  </Field>
                  <Field label="额度除数（可选）">
                    <input type="number" aria-label="额度除数（可选）" placeholder="1" step="any" value={draft.balanceQuery?.divisor ?? ""}
                      onChange={event => updateBalanceQuery({ divisor: event.target.value ? event.target.valueAsNumber : undefined })} />
                  </Field>
                  {draft.balanceQuery && <div><button type="button" className="settings-button"
                    onClick={() => setDraft(current => ({ ...current, balanceQuery: null }))}>移除额度查询配置</button></div>}
                </div>
              </details>
              {onLoadMagpie && <div><button type="button" className="settings-button" onClick={onLoadMagpie}>重新拉取 Magpie 模型</button></div>}
            </div>
          </details>
        </>
      )}
      <div className="settings-actions">
        <button type="button" onClick={onSave} className="settings-button settings-button--primary">保存</button>
        <button type="button" onClick={onCancel} className="settings-button">取消</button>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="settings-field"><span>{label}</span>{children}</div>;
}
