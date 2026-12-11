import { useCallback, useEffect, useState } from "react";
import { useSettingsStore } from "../stores/settingsStore";
import type { MagpieConnectionInput, MagpieModel, ModelProfile } from "../../../shared/src/contracts/agent-api.d.ts";
import AppActionNotice, { type AppActionNoticeValue } from "./AppActionNotice";
import BotGlobalSettings from "./BotGlobalSettings";
import { isWebShell } from "../web/webLayout";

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

export default function SettingsPanel({ modelsOnly = false }: { modelsOnly?: boolean } = {}) {
  const {
    revision, isConfigured,
    profiles, activeProfileId,
    taskNotifications,
    setField, loadFromSystem, saveToSystem,
    addProfile, updateProfile, switchActiveProfile,
  } = useSettingsStore();

  const [notice, setNotice] = useState<string | null>(null);
  const [noticeType, setNoticeType] = useState<"success" | "error">("success");
  const [actionNotice, setActionNotice] = useState<AppActionNoticeValue | null>(null);
  // Profile editor state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [botDefaultsOpen, setBotDefaultsOpen] = useState(false);
  const [isNew, setIsNew] = useState(false);
  const [draft, setDraft] = useState<Omit<ModelProfile, "id">>(emptyProfile());

  useEffect(() => { loadFromSystem(); }, []);

  const startNew = () => {
    setIsNew(true);
    setEditingId(null);
    setDraft(emptyProfile());
  };

  const startEdit = (p: ModelProfile) => {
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
    });
  };

  const cancelEdit = () => { setEditingId(null); setIsNew(false); };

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
    setNotice(null);
    try {
      await saveToSystem();
      setNotice(null);
      setActionNotice({ message: "设置保存成功", type: "success" });
    } catch (err) {
      setActionNotice({ message: err instanceof Error ? err.message : "设置保存失败", type: "error" });
    }
  };

  const showForm = isNew || editingId !== null;

  return (
    <div style={{ padding: modelsOnly ? 0 : "40px 48px", maxWidth: 640, animation: "fadeInUp 0.4s var(--ease-out)" }}>
      {!modelsOnly && <>
      <h2 style={{
        fontFamily: "var(--font-display)",
        fontSize: 28,
        color: "var(--text-primary)",
        fontWeight: 400,
        marginBottom: 8,
        letterSpacing: "-0.02em",
      }}>
        设置
      </h2>
      <p style={{ color: "var(--text-muted)", fontSize: 14, marginBottom: 36 }}>
        管理输入框中可选的模型。
        {isWebShell() && <button type="button" className="ui-quiet-button" onClick={() => setBotDefaultsOpen(true)}>Bot 全局配置</button>}
      </p>
      {botDefaultsOpen && <BotGlobalSettings onClose={() => setBotDefaultsOpen(false)} />}
      </>}

      {/* ── Model Profiles ── */}
      <section style={{ marginBottom: modelsOnly ? 0 : 40 }}>
        <div className="settings-head-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
          <h3 style={{ fontSize: 13, fontWeight: 600, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.06em", margin: 0 }}>
            模型提供商
          </h3>
          <button onClick={startNew} style={btnSmallStyle}>
            + 添加
          </button>
        </div>

        {/* Profile list */}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {profiles.length === 0 && !showForm && (
            <div style={{
              padding: "20px 16px",
              borderRadius: "var(--radius-sm)",
              border: "1px dashed var(--border-subtle)",
              textAlign: "center",
              color: "var(--text-muted)",
              fontSize: 13,
            }}>
              暂无配置，点击「+ 添加」创建第一个模型提供商
            </div>
          )}

          {profiles.map((p) => {
            const group = p.magpieConnectionId
              ? profiles.filter(profile => profile.magpieConnectionId === p.magpieConnectionId)
              : [p];
            if (p !== group[0]) return null;
            const isMagpie = p.provider === "magpie";
            const isActive = group.some(profile => profile.id === activeProfileId);
            const isEditing = p.id === editingId;
            const hasStoredApiKey = isStoredKey(p.apiKey);
            return (
              <div key={p.id} style={{
                borderRadius: "var(--radius-sm)",
                border: `1px solid ${isActive ? "var(--accent)" : "var(--border-default)"}`,
                background: isActive ? "var(--accent-dim)" : "var(--bg-surface)",
                overflow: "hidden",
                transition: "border-color 0.2s",
              }}>
                {/* Row */}
                <div className="profile-row" style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px" }}>
                  {/* Provider badge */}
                  <span style={{
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: "0.08em",
                    textTransform: "uppercase",
                    padding: "2px 7px",
                    borderRadius: 4,
                    background: isActive ? "var(--accent)" : "var(--bg-deep)",
                    color: isActive ? "#fff" : "var(--text-muted)",
                    flexShrink: 0,
                  }}>
                    {p.provider}
                  </span>

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {isMagpie ? "Magpie" : p.name || p.modelId}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {isMagpie ? `${group.length} 个模型 · ${p.baseUrl}` : p.modelId}
                    </div>
                  </div>

                  {isActive && (
                    <span style={{ fontSize: 11, color: "var(--accent)", fontWeight: 600, flexShrink: 0 }}>● 使用中</span>
                  )}

                  <div className="profile-row-actions" style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    {!isActive && !isMagpie && (
                      <button onClick={() => handleSwitch(p.id)} style={btnXsStyle}>切换</button>
                    )}
                    <button onClick={() => isEditing ? cancelEdit() : startEdit(p)} style={btnXsStyle}>
                      {isEditing ? "收起" : "编辑"}
                    </button>
                    <button
                      onClick={() => void handleDelete(group.map(profile => profile.id))}
                      style={{ ...btnXsStyle, color: "var(--danger)", borderColor: "rgba(244,63,94,0.25)" }}
                    >
                      删除
                    </button>
                  </div>
                </div>

                {/* Inline edit form */}
                {isEditing && (isMagpie || draft.provider === "magpie" ? (
                  <MagpieForm
                    savedProfiles={group} initialConnection={isMagpie ? undefined : draft}
                    revision={revision} onSaved={onMagpieSaved} onCancel={cancelEdit}
                  />
                ) : (
                  <ProfileForm draft={draft} setDraft={setDraft} hasStoredApiKey={hasStoredApiKey} editProvider
                    onSave={saveDraft} onCancel={cancelEdit}
                    onLoadMagpie={p.provider === "openai" && p.baseUrl.trim()
                      ? () => setDraft(current => ({ ...current, provider: "magpie" }))
                      : undefined}
                  />
                ))}
              </div>
            );
          })}

          {/* New profile form */}
          {isNew && (
            <div style={{
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--accent)",
              background: "var(--bg-surface)",
            }}>
              <div style={{ padding: "10px 14px 0", fontSize: 13, fontWeight: 600, color: "var(--accent)" }}>
                新建提供商
              </div>
              <div style={{ padding: "12px 14px 0" }}>
                <ProviderSelect value={draft.provider} onChange={provider => setDraft({
                  ...emptyProfile(), provider, modelId: PROVIDER_DEFAULT_MODELS[provider] ?? "",
                })} />
              </div>
              {draft.provider === "magpie" ? (
                <MagpieForm revision={revision} onSaved={onMagpieSaved} onCancel={cancelEdit} />
              ) : (
                <ProfileForm draft={draft} setDraft={setDraft} hasStoredApiKey={false} onSave={saveDraft} onCancel={cancelEdit} />
              )}
            </div>
          )}
        </div>
      </section>

      {!modelsOnly && <>
      <section style={{ marginTop: 40 }}>
        <h3 style={{ fontSize: 13, fontWeight: 600, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 14 }}>
          桌面提醒
        </h3>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {([
            ["completionEnabled", "任务完成通知"],
            ["approvalEnabled", "需要审批或回答时通知"],
            ["todoEnabled", "待办提醒与执行结果"],
            ["soundEnabled", "播放提示音"],
            ["notifyWhileForeground", "应用在前台时也显示系统通知"],
          ] as const).map(([key, label]) => (
            <label key={key} style={{ display: "flex", alignItems: "center", gap: 10, color: "var(--text-primary)", fontSize: 14 }}>
              <input
                type="checkbox"
                checked={taskNotifications[key] ?? true}
                onChange={(event) => setField("taskNotifications", { ...taskNotifications, [key]: event.target.checked })}
              />
              {label}
            </label>
          ))}
        </div>
      </section>

      <div style={{ marginTop: 28, display: "flex", gap: 14, alignItems: "center" }}>
        <button onClick={handleSaveGeneral} style={btnPrimaryStyle}>保存</button>
        <span style={{
          padding: "7px 14px",
          borderRadius: "var(--radius-sm)",
          fontSize: 12,
          fontWeight: 500,
          background: isConfigured ? "rgba(52,211,153,0.1)" : "rgba(255,255,255,0.04)",
          color: isConfigured ? "var(--success)" : "var(--text-muted)",
          border: `1px solid ${isConfigured ? "rgba(52,211,153,0.2)" : "var(--border-subtle)"}`,
        }}>
          {isConfigured ? "● 已连接" : "○ 未配置"}
        </span>
      </div>
      </>}

      {notice && (
        <div style={{
          marginTop: 12,
          padding: "10px 12px",
          borderRadius: "var(--radius-sm)",
          border: noticeType === "success" ? "1px solid rgba(52,211,153,0.35)" : "1px solid rgba(244,63,94,0.35)",
          background: noticeType === "success" ? "rgba(52,211,153,0.08)" : "rgba(244,63,94,0.08)",
          color: noticeType === "success" ? "var(--success)" : "var(--danger)",
          fontSize: 13,
        }}>
          {notice}
        </div>
      )}
      <AppActionNotice notice={actionNotice} onDismiss={setActionNotice} />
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
      <select aria-label="提供商" value={value} onChange={event => onChange(event.target.value)} style={inputStyle}>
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
    <div style={formStyle}>
      <Field label="接口地址">
        <input aria-label="接口地址" value={baseUrl} disabled={Boolean(pending)} style={inputStyle}
          onChange={event => { setBaseUrl(event.target.value); setModels(null); setError(""); }} />
      </Field>
      <Field label="API 密钥">
        <input aria-label="API 密钥" type="password" value={apiKey} disabled={Boolean(pending)} style={inputStyle}
          placeholder={hasStoredKey ? "已保存" : undefined}
          onChange={event => { setApiKey(event.target.value); setModels(null); setError(""); }} />
      </Field>
      <div>
        <button type="button" style={btnSmallStyle} disabled={!canFetch || Boolean(pending)} onClick={() => void listModels(input)}>
          {pending === "list" ? "正在拉取…" : saved ? "重新拉取模型" : "拉取模型"}
        </button>
      </div>
      {models && (
        <>
          {models.length > 0 ? (
            <Field label={`选择模型（已选 ${selected.size}）`}>
              <input aria-label="搜索模型" placeholder="搜索模型" value={search} onChange={event => setSearch(event.target.value)} style={inputStyle} />
              <div style={{ maxHeight: 248, overflowY: "auto", marginTop: 8 }}>
                {available?.map(model => (
                  <label key={model.id} style={modelChoiceStyle}>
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
                <label key={id} style={modelChoiceStyle}>
                  <input type="checkbox" checked onChange={() => toggle(id, false)} /> {id}
                </label>
              ))}
            </Field>
          )}
        </>
      )}
      {error && <div role="alert" style={{ color: "var(--danger)", fontSize: 13 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" style={btnPrimaryStyle} disabled={!models || !selected.size || Boolean(missing.length) || Boolean(pending)}
          onClick={() => void save()}>{pending === "save" ? "正在保存…" : "保存模型"}</button>
        <button type="button" style={btnSecondaryStyle} disabled={Boolean(pending)} onClick={onCancel}>取消</button>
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

  return (
    <div style={formStyle}>
      {editProvider && <ProviderSelect value={draft.provider} includeMagpie={false} onChange={provider => setDraft(current => ({
        ...current, provider, modelId: PROVIDER_DEFAULT_MODELS[provider] ?? "", requestTimeoutSeconds: undefined,
      }))} />}
      <Field label="名称">
        <input aria-label="名称" value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder="我的 Claude" style={inputStyle} />
      </Field>
      <Field label="模型 ID">
        <input aria-label="模型 ID" value={draft.modelId} onChange={(e) => set("modelId", e.target.value)} placeholder={PROVIDER_DEFAULT_MODELS[draft.provider]} style={inputStyle} />
      </Field>
      {draft.provider === "aihub" ? (
        <div style={{ padding: "8px 10px", background: "rgba(96,165,250,0.08)", border: "1px solid rgba(96,165,250,0.2)", borderRadius: 8, fontSize: 12, lineHeight: 1.6 }}>
          AI Hub 网页模型来源：模型 ID 填 AI Hub 站点 ID（deepseek / chatgpt / gemini / grok 或自定义站点），无需 API Key。
          运行时由桌面端 AI Hub 把上下文模拟人为发送给该站点并抓取回复；支持通过受控 JSON 协议调用 Agent 工具。需要桌面 App 在线且站点已登录。
        </div>
      ) : (
        <>
          <Field label="API 密钥">
            <input
              type="password"
              value={draft.apiKey}
              onChange={(e) => set("apiKey", e.target.value)}
              placeholder={hasStoredApiKey ? "••••••••••••" : "sk-..."}
              aria-label={hasStoredApiKey ? "API 密钥（已保存）" : "API 密钥"}
              style={inputStyle}
            />
          </Field>
          <Field label="接口地址（可选）">
            <input value={draft.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} placeholder="https://api.anthropic.com" style={inputStyle} />
          </Field>
          {onLoadMagpie && (
            <div>
              <button type="button" style={btnSmallStyle} onClick={onLoadMagpie}>重新拉取 Magpie 模型</button>
            </div>
          )}
        </>
      )}
      <div style={{ display: "flex", gap: 8, marginTop: 2 }}>
        <button onClick={onSave} style={btnPrimaryStyle}>保存</button>
        <button onClick={onCancel} style={btnSecondaryStyle}>取消</button>
      </div>
    </div>
  );
}

// ── Shared helpers ───────────────────────────────────────────────────────────

const formStyle: React.CSSProperties = { padding: "12px 14px 14px", display: "flex", flexDirection: "column", gap: 12 };
const modelChoiceStyle: React.CSSProperties = { display: "flex", alignItems: "baseline", gap: 8, padding: "6px 0", fontSize: 13 };

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label style={{
        display: "block",
        fontSize: 12,
        color: "var(--text-secondary)",
        marginBottom: 6,
        fontWeight: 500,
        textTransform: "uppercase",
        letterSpacing: "0.06em",
      }}>
        {label}
      </label>
      {children}
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "9px 12px",
  borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-default)",
  background: "var(--bg-glass)",
  color: "var(--text-primary)",
  fontSize: 14,
  outline: "none",
  fontFamily: "var(--font-body)",
  backdropFilter: "blur(8px)",
  WebkitBackdropFilter: "blur(8px)",
  boxSizing: "border-box",
};

const btnPrimaryStyle: React.CSSProperties = {
  padding: "11px 28px",
  borderRadius: "var(--radius-sm)",
  border: "1px solid transparent",
  background: "var(--accent)",
  color: "var(--text-inverse)",
  fontSize: 14,
  fontWeight: 600,
  cursor: "pointer",
  fontFamily: "var(--font-body)",
  boxShadow: "0 2px 16px var(--accent-glow)",
  transition: "transform 0.15s var(--ease-out), box-shadow 0.15s var(--ease-out)",
};

const btnSecondaryStyle: React.CSSProperties = {
  padding: "11px 16px",
  borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-default)",
  background: "var(--bg-glass)",
  color: "var(--text-secondary)",
  fontSize: 14,
  fontWeight: 500,
  cursor: "pointer",
  fontFamily: "var(--font-body)",
  whiteSpace: "nowrap",
  transition: "all 0.15s var(--ease-out)",
};

const btnSmallStyle: React.CSSProperties = {
  padding: "6px 14px",
  borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-default)",
  background: "var(--bg-glass)",
  color: "var(--text-secondary)",
  fontSize: 13,
  fontWeight: 500,
  cursor: "pointer",
  fontFamily: "var(--font-body)",
};

const btnXsStyle: React.CSSProperties = {
  padding: "4px 10px",
  borderRadius: 6,
  border: "1px solid var(--border-subtle)",
  background: "transparent",
  color: "var(--text-muted)",
  fontSize: 12,
  cursor: "pointer",
  fontFamily: "var(--font-body)",
};
