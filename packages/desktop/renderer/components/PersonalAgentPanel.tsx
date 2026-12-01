import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ChevronDown, FolderOpen, MessagesSquare, Plus, RotateCw, X } from "lucide-react";
import type { MonitoredSession } from "../../../core/src/domain/supervision/types";
import { isAgentType } from "../../../core/src/domain/agent/agent-type";
import { blobToDataUrl, cropSquareImage } from "../../../shared/src/browser/browser-image-normalization";
import { PERSONAL_AGENT_AVATAR_EDGE, PERSONAL_AGENT_AVATAR_MAX_LENGTH, type PersonalAgentBot, type PersonalAgentJob, type PersonalAgentOverview, type PersonalAgentProfile, type PersonalAgentSettingsOptions } from "../../../shared/src/contracts/personal-agent";
import { profileIsConfigured, useSettingsStore } from "../stores/settingsStore";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import SessionLoading from "./SessionLoading";

export type PersonalAgentPanelView =
  | { kind: "settings"; botId?: string }
  | { kind: "conversations"; botId: string }
  | { kind: "receipts"; sessionId: string };

const emptyProfile: PersonalAgentProfile = { name: "", instructions: "", memory: "", projectIds: [], skills: [] };
const avatarTypes = ["image/png", "image/jpeg", "image/webp"];
const statusLabels: Record<PersonalAgentJob["status"], string> = {
  pending: "核对投递", queued: "排队中", running: "执行中", waiting_for_human: "等待你确认",
  completed: "执行已结束", failed: "失败", cancelled: "已取消", needs_review: "待核对",
};

export default function PersonalAgentPanel({ view, settingsOptions, onClose, onOpenSession, onSaveBot }: {
  view: PersonalAgentPanelView;
  settingsOptions?: PersonalAgentSettingsOptions;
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
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        if (view.kind !== "settings" || view.botId) {
          const input = view.kind === "receipts" ? { sessionId: view.sessionId } : { botId: view.botId };
          const data = await window.agentApi.getPersonalAgent({ ...input, signal });
          if (signal.aborted) return;
          setOverview(data);
          if (view.kind === "settings") setDraft({ ...data.profile,
            projectIds: data.profile.projectIds.filter(id => data.projects.some(project => project.id === id)),
            skills: data.profile.skills.filter(name => data.skills.includes(name)),
          });
        }
      } catch (error) {
        if (!signal.aborted) setNotice({ message: error instanceof Error ? error.message : "无法加载 Bot", error: true });
      } finally {
        loading = false;
      }
    }
    void load();
    const interval = view.kind === "receipts" ? setInterval(() => void load(), 4000) : undefined;
    return () => { controller.abort(); clearInterval(interval); };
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
          modelProfileId: profile.modelProfileId };
        setOverview({ ...overview, bot, profile });
        setDraft(profile);
        onSaveBot?.(bot, false);
        setNotice({ message: "设置已保存" });
      }
    });
  }

  function openJob(job: PersonalAgentJob) {
    if (!job.sessionId) return;
    const agentType = job.sessionId.split(":")[1];
    if (!isAgentType(agentType)) return;
    const project = overview?.projects.find(item => item.id === job.projectId);
    onOpenSession({ id: job.sessionId, title: job.task, cwd: project?.path ?? "", projectId: job.projectId, agentType });
  }

  const settings = view.kind === "settings" ? (view.botId ? overview : settingsOptions) : undefined;
  const creating = view.kind === "settings" && !view.botId;
  const title = view.kind === "settings" ? (creating ? "新建 Bot" : "编辑 Bot")
    : view.kind === "receipts" ? "任务回执" : overview?.bot.name ?? "Bot 会话";
  const ready = view.kind === "settings" ? Boolean(settings && draft) : Boolean(overview);

  return <dialog ref={dialog} className="personal-agent-panel" data-page={view.kind} data-task-page-overlay="" aria-labelledby={titleId}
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
      {view.kind === "receipts" && <button type="button" className="ui-icon-button" onClick={() => { setNotice(undefined); setRefresh(value => value + 1); }} title="刷新回执" aria-label="刷新回执">
        <RotateCw size={15} aria-hidden="true" />
      </button>}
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
      {view.kind === "settings" && settings && draft && <PersonalAgentSettings options={settings} draft={draft} setDraft={setDraft}
        busy={busy} formId={formId} onSave={save} onSelectAvatar={selectAvatar} />}
      {view.kind === "receipts" && overview && <div className="personal-agent-jobs">
        {!overview.jobs.length && <p className="personal-agent-empty">这条会话还没有任务回执。</p>}
        {overview.jobs.map(job => <article key={job.id}>
          <div className="personal-agent-job-meta">
            <span>{overview.projects.find(project => project.id === job.projectId)?.name ?? job.projectId}</span>
            <span data-status={job.status}>{statusLabels[job.status]}</span>
          </div>
          <p className="personal-agent-task">{job.task}</p>
          {job.result && <p className="personal-agent-result">{job.result}</p>}
          {job.sessionId && <button className="ui-quiet-button" type="button" onClick={() => openJob(job)}>
            <ArrowUpRight size={14} aria-hidden="true" />打开执行会话
          </button>}
        </article>)}
      </div>}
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

function PersonalAgentSettings({ options, draft, setDraft, busy, formId, onSave, onSelectAvatar }: {
  options: PersonalAgentSettingsOptions;
  draft: PersonalAgentProfile;
  setDraft: (draft: PersonalAgentProfile) => void;
  busy: boolean;
  formId: string;
  onSave: (event: FormEvent) => void;
  onSelectAvatar: (file: File) => Promise<void>;
}) {
  const avatarInput = useRef<HTMLInputElement>(null);
  const profiles = useSettingsStore(state => state.profiles);
  const loadFromSystem = useSettingsStore(state => state.loadFromSystem);
  useEffect(() => { void loadFromSystem(); }, [loadFromSystem]);
  const modelRemoved = draft.modelProfileId && !profiles.some(profile => profile.id === draft.modelProfileId);
  function toggle(field: "projectIds" | "skills", value: string) {
    const selected = draft[field];
    setDraft({ ...draft, [field]: selected.includes(value) ? selected.filter(item => item !== value) : [...selected, value] });
  }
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
    <label className="tool-policy-field">默认对话模型
      <select value={draft.modelProfileId ?? ""} disabled={busy}
        onChange={event => setDraft({ ...draft, modelProfileId: event.currentTarget.value || undefined })}>
        <option value="">跟随全局模型</option>
        {modelRemoved && <option value={draft.modelProfileId} disabled>模型配置已移除</option>}
        {profiles.map(profile => <option key={profile.id} value={profile.id} disabled={!profileIsConfigured(profile)}>
          {profile.name || profile.modelId || "未配置模型"}
        </option>)}
      </select>
    </label>
    <label className="tool-policy-field">工作身份与规则<textarea maxLength={4000} rows={3} value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} /></label>
    <label className="tool-policy-field">长期记忆<textarea maxLength={8000} rows={3} value={draft.memory} onChange={event => setDraft({ ...draft, memory: event.target.value })} /></label>
    <fieldset className="personal-agent-group">
      <legend>可管理的项目</legend>
      {!options.projects.length && <p className="personal-agent-empty">请先在 Customer Agent 中添加项目目录。</p>}
      {options.projects.map(project => <label className="personal-agent-choice sidebar-row" key={project.id} title={project.path}>
        <FolderOpen size={15} aria-hidden="true" />
        <span>{project.name}<small>{project.path}</small></span>
        <input type="checkbox" checked={draft.projectIds.includes(project.id)} onChange={() => toggle("projectIds", project.id)} />
      </label>)}
    </fieldset>
    {options.skills.length > 0 && <details className="personal-agent-group personal-agent-skills">
      <summary className="sidebar-row">可用技能<span>{draft.skills.length} 项已选</span><ChevronDown size={15} aria-hidden="true" /></summary>
      {options.skills.map(name => <label className="personal-agent-choice sidebar-row" key={name}>
        <span>{name}</span>
        <input type="checkbox" checked={draft.skills.includes(name)} onChange={() => toggle("skills", name)} />
      </label>)}
    </details>}
  </form>;
}
