import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ChevronDown, Database, Layers, MessagesSquare, Monitor, Plus, UserRound, X } from "lucide-react";
import type { MonitoredSession } from "../../../core/src/domain/supervision/types";
import { AGENT_TYPES, isAgentType, NATIVE_AGENT_TYPES } from "../../../core/src/domain/agent/agent-type";
import { blobToDataUrl, cropSquareImage } from "../../../shared/src/browser/browser-image-normalization";
import { DEFAULT_BOT_CONVERSATION_ENGINE, DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION, DEFAULT_PERSONAL_AGENT_TYPES, PERSONAL_AGENT_AVATAR_EDGE, PERSONAL_AGENT_AVATAR_MAX_LENGTH, type PersonalAgentBot, type PersonalAgentOverview, type PersonalAgentProfile } from "../../../shared/src/contracts/personal-agent";
import { AGENT_LABELS } from "../lib/agent-catalog";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import SessionLoading from "./SessionLoading";

export type PersonalAgentPanelView =
  | { kind: "settings"; botId?: string }
  | { kind: "conversations"; botId: string };

const emptyProfile: PersonalAgentProfile = { name: "", instructions: "", memory: "", projectIds: [], skills: [] };
const avatarTypes = ["image/png", "image/jpeg", "image/webp"];
export default function PersonalAgentPanel({ view, mobileHome, onClose, onOpenSession, onSaveBot }: {
  view: PersonalAgentPanelView;
  mobileHome?: boolean;
  onClose: () => void;
  onOpenSession: (session: MonitoredSession, botId?: string) => void;
  onSaveBot?: (bot: PersonalAgentBot, created: boolean) => void;
}) {
  const [overview, setOverview] = useState<PersonalAgentOverview>();
  const [devices, setDevices] = useState<PersonalAgentOverview["devices"]>();
  const [draft, setDraft] = useState<PersonalAgentProfile | undefined>(() =>
    view.kind === "settings" && !view.botId ? emptyProfile : undefined);
  const [notice, setNotice] = useState<{ message: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const alive = useRef(false);
  const pendingAction = useRef(false);
  const titleId = useId();
  const formId = useId();

  useEffect(() => {
    alive.current = true;
    const element = dialog.current;
    element?.showModal?.();
    return () => {
      alive.current = false;
      if (element?.open) element.close?.();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (view.botId) {
      void window.agentApi.getPersonalAgent({ botId: view.botId, signal }).then(data => {
        if (signal.aborted) return;
        setOverview(data);
        if (view.kind === "settings") setDraft(data.profile);
      }).catch(error => {
        if (!signal.aborted) setNotice({ message: error instanceof Error ? error.message : "无法加载 Bot", error: true });
      });
    }
    return () => controller.abort();
  }, [view, refresh]);

  async function act(operation: () => Promise<void>) {
    if (pendingAction.current) return;
    pendingAction.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await operation();
    } catch (error) {
      if (alive.current) setNotice({ message: error instanceof Error ? error.message : "Bot 操作失败", error: true });
    } finally {
      pendingAction.current = false;
      if (alive.current) setBusy(false);
    }
  }

  function openChat(botId: string, sessionId?: string) {
    return act(async () => {
      const session = await window.agentApi.openPersonalAgent(botId, sessionId);
      if (alive.current) onOpenSession(session, botId);
    });
  }

  function newChat(botId: string) {
    return act(async () => {
      const session = await window.agentApi.newPersonalAgentConversation(botId, "新会话");
      if (alive.current) onOpenSession(session, botId);
    });
  }

  function selectAvatar(file: File) {
    return act(async () => {
      if (!avatarTypes.includes(file.type)) throw new Error("请选择 PNG、JPEG 或 WebP 图片");
      if (file.size > 10 * 1024 * 1024) throw new Error("头像原图不能超过 10 MB");
      const avatarDataUrl = await blobToDataUrl(await cropSquareImage(file, PERSONAL_AGENT_AVATAR_EDGE));
      if (avatarDataUrl.length > PERSONAL_AGENT_AVATAR_MAX_LENGTH) throw new Error("头像图片过大，请换一张");
      if (alive.current) setDraft(current => current && ({ ...current, avatarDataUrl }));
    });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || view.kind !== "settings") return;
    await act(async () => {
      if (!view.botId) {
        const { bot } = await window.agentApi.createPersonalAgent(draft);
        if (!alive.current) return;
        onSaveBot?.(bot, true);
      } else if (overview) {
        const { profile } = await window.agentApi.configurePersonalAgent(draft, overview.profile, view.botId);
        if (!alive.current) return;
        const bot = { ...overview.bot, name: profile.name, projectIds: profile.projectIds, avatarDataUrl: profile.avatarDataUrl,
          modelProfileId: profile.modelProfileId, conversationEngine: profile.conversationEngine };
        setOverview({ ...overview, bot, profile });
        setDraft(profile);
        onSaveBot?.(bot, false);
        setNotice({ message: "设置已保存" });
      }
    });
  }

  const creating = view.kind === "settings" && !view.botId;
  const title = view.kind === "settings" ? (creating ? "新建 Bot" : "编辑 Bot")
    : overview?.bot.name ?? "Bot 会话";
  const ready = view.kind === "settings" ? Boolean(draft) : Boolean(overview);

  return <dialog ref={dialog} className="personal-agent-panel" data-mobile-home={mobileHome || undefined} data-page={view.kind} data-task-page-overlay="" aria-labelledby={titleId}
    open={typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal ? true : undefined}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose();
    }}>
    <header className="personal-agent-header">
      <h2 id={titleId}>{title}</h2>
      {view.kind === "conversations" && overview && <button type="button" className="ui-quiet-button" disabled={busy}
        onClick={() => void newChat(overview.bot.id)}><Plus size={15} aria-hidden="true" />新建会话</button>}
      <button type="button" className="ui-icon-button ui-icon-button--close ui-icon-button--danger" autoFocus onClick={onClose} title="关闭" aria-label="关闭 Bot 面板">
        <X size={16} aria-hidden="true" />
      </button>
    </header>
    <div className="personal-agent-body">
      {!ready && !notice && <SessionLoading label="正在打开 Bot" />}
      {view.kind === "conversations" && overview && <ul className="personal-agent-list" aria-label={`${overview.bot.name} 的会话`}>
        {overview.conversations.map(chat => <li key={chat.id} className="personal-agent-list-row sidebar-row">
          <button type="button" className="personal-agent-open" disabled={busy} onClick={() => void openChat(overview.bot.id, chat.id)}>
            <MessagesSquare size={16} aria-hidden="true" />
            <span>{chat.title}{chat.main && <small>主会话</small>}</span>
          </button>
        </li>)}
      </ul>}
      {view.kind === "settings" && draft && <PersonalAgentSettings draft={draft} setDraft={setDraft} devices={devices}
        busy={busy} formId={formId} onSave={save} onSelectAvatar={selectAvatar} />}
    </div>
    {(notice || view.kind === "settings" && draft) && <footer className="personal-agent-footer">
      {notice && <p className="personal-agent-notice" data-error={notice.error} role={notice.error ? "alert" : "status"}>{notice.message}</p>}
      {notice?.error && !creating && <button className="ui-quiet-button" type="button" disabled={busy}
        onClick={() => { setNotice(undefined); setRefresh(value => value + 1); }}>{draft ? "重新加载设置" : "刷新"}</button>}
      {view.kind === "settings" && draft && <button className="personal-agent-save sidebar-new-session-primary" form={formId}
        type="submit" disabled={busy}>{busy ? "保存中…" : creating ? "创建 Bot" : "保存设置"}</button>}
    </footer>}
  </dialog>;
}

function PersonalAgentSettings({ draft, setDraft, devices, busy, formId, onSave, onSelectAvatar }: {
  draft: PersonalAgentProfile;
  setDraft: (draft: PersonalAgentProfile) => void;
  devices?: PersonalAgentOverview["devices"];
  busy: boolean;
  formId: string;
  onSave: (event: FormEvent) => void;
  onSelectAvatar: (file: File) => Promise<void>;
}) {
  const avatarInput = useRef<HTMLInputElement>(null);
  const selectedAgents = draft.agentTypes ?? DEFAULT_PERSONAL_AGENT_TYPES;
  return <form id={formId} className="personal-agent-form" onSubmit={onSave}>
    <div className="personal-agent-avatar-setting">
      <PersonalAgentAvatar src={draft.avatarDataUrl} />
      <input ref={avatarInput} type="file" accept={avatarTypes.join(",")} aria-label="Bot 头像图片" hidden
        disabled={busy} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void onSelectAvatar(file);
        }} />
      <button type="button" className="ui-quiet-button" disabled={busy} onClick={() => avatarInput.current?.click()}>
        {draft.avatarDataUrl ? "更换头像" : "上传头像"}
      </button>
      {draft.avatarDataUrl && <button type="button" className="ui-quiet-button" disabled={busy}
        onClick={() => setDraft({ ...draft, avatarDataUrl: undefined })}>恢复默认</button>}
    </div>
    <label className="tool-policy-field">名称<input required maxLength={80} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
    <label className="personal-agent-setting-row">
      <Monitor size={17} aria-hidden="true" /><span>操作电脑</span>
      <input type="checkbox" role="switch" className="personal-agent-switch" disabled={busy}
        checked={draft.computerEnabled ?? draft.skills.includes("computer-use")}
        onChange={event => setDraft({ ...draft, computerEnabled: event.currentTarget.checked })} />
    </label>
    {devices && <details className="personal-agent-setting-group">
      <summary className="personal-agent-setting-row"><Monitor size={17} aria-hidden="true" /><span>可用电脑</span>
        <small>{devices.filter(device => draft.deviceIds?.includes(device.id)).length} 台已选</small><ChevronDown size={15} aria-hidden="true" />
      </summary>
      {!devices.length && <small>还没有电脑登录此账号。</small>}
      {devices.map(device => <label className="personal-agent-choice sidebar-row" key={device.id}>
        <span>{device.name} · {device.online ? "在线" : "离线"}</span>
        <input type="checkbox" disabled={busy} checked={draft.deviceIds?.includes(device.id) ?? false}
          onChange={event => {
            const selected = draft.deviceIds ?? [];
            setDraft({ ...draft, deviceIds: event.currentTarget.checked ? [...selected, device.id] : selected.filter(id => id !== device.id) });
          }} />
      </label>)}
    </details>}
    <label className="personal-agent-setting-row">
      <span>派发权限</span>
      <select disabled={busy} value={draft.dispatchPermissionMode ?? DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION} onChange={event => setDraft({
        ...draft, dispatchPermissionMode: event.currentTarget.value === "full-access" ? "full-access" : "request-approval",
      })}>
        <option value="request-approval">请求审批</option>
        <option value="full-access">完全访问</option>
      </select>
    </label>
    <label className="personal-agent-setting-row">
      <span>对话引擎</span>
      <select disabled={busy} value={draft.conversationEngine ?? DEFAULT_BOT_CONVERSATION_ENGINE} onChange={event => {
        const engine = event.currentTarget.value;
        if (isAgentType(engine)) setDraft({ ...draft, conversationEngine: engine });
      }}>
        {AGENT_TYPES.map(type => <option key={type} value={type}>{AGENT_LABELS[type]}</option>)}
      </select>
    </label>
    <details className="personal-agent-setting-group">
      <summary className="personal-agent-setting-row personal-agent-agent-summary"><Layers size={17} aria-hidden="true" /><span>可调用 Agent</span>
        <small>{selectedAgents.map(type => AGENT_LABELS[type]).join("、") || "未启用"}</small><ChevronDown size={15} aria-hidden="true" />
      </summary>
      {NATIVE_AGENT_TYPES.map(type => <label className="personal-agent-choice sidebar-row" key={type}>
        <span>{AGENT_LABELS[type]}</span>
        <input type="checkbox" disabled={busy} checked={selectedAgents.includes(type)} onChange={event => setDraft({
          ...draft, agentTypes: event.currentTarget.checked ? [...selectedAgents, type] : selectedAgents.filter(value => value !== type),
        })} />
      </label>)}
    </details>
    <label className="personal-agent-setting-row">
      <span>派发权限</span>
      <select disabled={busy} value={draft.dispatchPermissionMode ?? DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION} onChange={event => setDraft({
        ...draft, dispatchPermissionMode: event.currentTarget.value === "full-access" ? "full-access" : "request-approval",
      })}>
        <option value="request-approval">请求审批</option>
        <option value="full-access">完全访问</option>
      </select>
    </label>
    <details className="personal-agent-setting-group">
      <summary className="personal-agent-setting-row"><Database size={17} aria-hidden="true" /><span>长期记忆</span><ChevronDown size={15} aria-hidden="true" /></summary>
      <textarea className="personal-agent-setting-text" aria-label="长期记忆" maxLength={8000} rows={3} disabled={busy}
        value={draft.memory} onChange={event => setDraft({ ...draft, memory: event.target.value })} />
    </details>
    <details className="personal-agent-setting-group">
      <summary className="personal-agent-setting-row"><UserRound size={17} aria-hidden="true" /><span>身份与规则</span><ChevronDown size={15} aria-hidden="true" /></summary>
      <textarea className="personal-agent-setting-text" aria-label="身份与规则" maxLength={4000} rows={3} disabled={busy}
        value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} />
    </details>
  </form>;
}
