import { useDialogDismiss } from "../../../motion/presence";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ChevronDown, Database, Layers, MessagesSquare, Monitor, Plus, UserRound, X } from "lucide-react";
import {
  type MonitoredSession,
  AGENT_TYPES,
  isAgentType,
  NATIVE_AGENT_TYPES,
} from "@agent/core/browser";
import { blobToDataUrl, cropSquareImage } from "../../../browser/browser-image-normalization";
import { DEFAULT_BOT_CONVERSATION_ENGINE, DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION, DEFAULT_PERSONAL_AGENT_TYPES, PERSONAL_AGENT_AVATAR_EDGE, PERSONAL_AGENT_AVATAR_MAX_LENGTH, PERSONAL_AGENT_SESSION_ID, type PersonalAgentBot, type PersonalAgentOverview, type PersonalAgentProfile } from "../../../contracts/personal-agent";
import { AGENT_LABELS } from "../../lib/agents/agent-catalog";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import SessionLoading from "../sessions/SessionLoading";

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
  const [draft, setDraft] = useState<PersonalAgentProfile | undefined>(() =>
    view.kind === "settings" && !view.botId ? emptyProfile : undefined);
  const [notice, setNotice] = useState<{ message: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const dismissDialog = useDialogDismiss(dialog, onClose);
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
    onCancel={event => { event.preventDefault(); dismissDialog(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismissDialog();
    }}>
    <header className="personal-agent-header">
      <h2 id={titleId}>{title}</h2>
      {view.kind === "conversations" && overview && <button type="button" className="ui-quiet-button" disabled={busy}
        onClick={() => void newChat(overview.bot.id)}><Plus size={15} aria-hidden="true" />新建会话</button>}
      <button type="button" className="ui-icon-button ui-icon-button--close ui-icon-button--danger" autoFocus onClick={dismissDialog} title="关闭" aria-label="关闭 Bot 面板">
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
      {view.kind === "settings" && draft && <PersonalAgentSettings draft={draft} setDraft={setDraft}
        isDefaultBot={view.botId === PERSONAL_AGENT_SESSION_ID}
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

function PersonalAgentSettings({ draft, setDraft, busy, formId, onSave, onSelectAvatar, isDefaultBot }: {
  draft: PersonalAgentProfile;
  setDraft: (draft: PersonalAgentProfile) => void;
  busy: boolean;
  formId: string;
  onSave: (event: FormEvent) => void;
  onSelectAvatar: (file: File) => Promise<void>;
  isDefaultBot: boolean;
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
    <details className="personal-agent-setting-group">
      <summary className="personal-agent-setting-row"><span>其他 Agent 的权限</span><ChevronDown size={15} aria-hidden="true" /></summary>
      <label className="personal-agent-setting-row"><span>允许其他 Agent 调用此 Bot</span>
        <input type="checkbox" role="switch" className="personal-agent-switch" disabled={busy}
          checked={draft.allowAgentDelegation === true}
          onChange={event => setDraft({ ...draft, allowAgentDelegation: event.currentTarget.checked })} />
      </label>
      <label className="personal-agent-setting-row"><span>允许其他 Agent 管理此 Bot</span>
        <input type="checkbox" role="switch" className="personal-agent-switch" disabled={busy}
          checked={draft.allowAgentManagement === true}
          onChange={event => setDraft({ ...draft, allowAgentManagement: event.currentTarget.checked })} />
      </label>
      <p className="personal-agent-memory-help">管理权限允许修改名称和身份规则，也允许删除非默认 Bot。</p>
      {isDefaultBot && <label className="personal-agent-setting-row"><span>允许其他 Agent 创建 Bot</span>
        <input type="checkbox" role="switch" className="personal-agent-switch" disabled={busy}
          checked={draft.allowAgentBotCreation === true}
          onChange={event => setDraft({ ...draft, allowAgentBotCreation: event.currentTarget.checked })} />
      </label>}
    </details>
    <label className="personal-agent-setting-row">
      <Monitor size={17} aria-hidden="true" /><span>操作电脑</span>
      <input type="checkbox" role="switch" className="personal-agent-switch" disabled={busy}
        checked={draft.computerEnabled ?? draft.skills.includes("computer-use")}
        onChange={event => setDraft({ ...draft, computerEnabled: event.currentTarget.checked })} />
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
    <div className="personal-agent-setting-group">
      <label className="personal-agent-setting-row">
        <Database size={17} aria-hidden="true" /><span>长期记忆</span>
        <input type="checkbox" role="switch" className="personal-agent-switch" disabled={busy}
          checked={draft.memoryEnabled !== false}
          onChange={event => setDraft({ ...draft, memoryEnabled: event.currentTarget.checked })} />
      </label>
      {draft.memoryEnabled === false
        ? <p className="personal-agent-memory-help">关闭后保留已保存的记忆，从下一轮起停止使用。</p>
        : <textarea className="personal-agent-setting-text" aria-label="已保存的长期记忆" placeholder="还没有长期记忆，可以在此添加"
          maxLength={8000} rows={3} disabled={busy} value={draft.memory}
          onChange={event => setDraft({ ...draft, memory: event.target.value })} />}
    </div>
    <details className="personal-agent-setting-group">
      <summary className="personal-agent-setting-row"><UserRound size={17} aria-hidden="true" /><span>身份与规则</span><ChevronDown size={15} aria-hidden="true" /></summary>
      <textarea className="personal-agent-setting-text" aria-label="身份与规则" maxLength={4000} rows={3} disabled={busy}
        value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} />
    </details>
  </form>;
}
