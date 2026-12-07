import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ChevronDown, Database, Layers, MessagesSquare, Monitor, Plus, RotateCw, UserRound, X } from "lucide-react";
import type { MonitoredSession } from "../../../core/src/domain/supervision/types";
import { isAgentType, NATIVE_AGENT_TYPES } from "../../../core/src/domain/agent/agent-type";
import { blobToDataUrl, cropSquareImage } from "../../../shared/src/browser/browser-image-normalization";
import { DEFAULT_PERSONAL_AGENT_TYPES, PERSONAL_AGENT_AVATAR_EDGE, PERSONAL_AGENT_AVATAR_MAX_LENGTH, type PersonalAgentBot, type PersonalAgentJob, type PersonalAgentOverview, type PersonalAgentProfile } from "../../../shared/src/contracts/personal-agent";
import { AGENT_LABELS } from "../lib/agent-catalog";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import SessionLoading from "./SessionLoading";

export type PersonalAgentPanelView =
  | { kind: "settings"; botId?: string }
  | { kind: "conversations"; botId: string }
  | { kind: "receipts"; sessionId: string; jobId?: string };

const emptyProfile: PersonalAgentProfile = { name: "", instructions: "", memory: "", projectIds: [], skills: [] };
const avatarTypes = ["image/png", "image/jpeg", "image/webp"];
const statusLabels: Record<PersonalAgentJob["status"], string> = {
  pending: "核对投递", queued: "排队中", running: "执行中", waiting_for_human: "等待你确认",
  completed: "执行已结束", failed: "失败", cancelled: "已取消", needs_review: "待核对",
};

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
          if (view.kind === "settings") {
            setDraft(data.profile);
            setDevices(data.devices);
          }
        } else {
          const directory = await window.agentApi.listPersonalAgents({ signal });
          if (!signal.aborted) setDevices(directory.devices);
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

  useEffect(() => {
    const report = (event: MessageEvent) => {
      if (event.source === window.parent && event.origin === window.location.origin
          && event.data?.type === "agentroam:cloud-bot-job-failed" && typeof event.data.message === "string") {
        setNotice({ error: true, message: event.data.message });
      }
    };
    window.addEventListener("message", report);
    return () => window.removeEventListener("message", report);
  }, []);

  function openJob(job: PersonalAgentJob) {
    if (!job.sessionId) return;
    if (job.deviceId && window.parent !== window) {
      window.parent.postMessage({ type: "agentroam:cloud-bot-job", deviceId: job.deviceId, sessionId: job.sessionId }, window.location.origin);
      return;
    }
    const agentType = job.sessionId.split(":")[1];
    if (!isAgentType(agentType)) return;
    const project = overview?.projects.find(item => item.id === job.projectId);
    onOpenSession({ id: job.sessionId, title: job.task, cwd: project?.path ?? "", projectId: job.projectId, agentType });
  }

  const creating = view.kind === "settings" && !view.botId;
  const title = view.kind === "settings" ? (creating ? "新建 Bot" : "编辑 Bot")
    : view.kind === "receipts" ? "任务回执" : overview?.bot.name ?? "Bot 会话";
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
      {view.kind === "settings" && draft && <PersonalAgentSettings draft={draft} setDraft={setDraft} devices={devices}
        busy={busy} formId={formId} onSave={save} onSelectAvatar={selectAvatar} />}
      {view.kind === "receipts" && overview && <div className="personal-agent-jobs">
        {!overview.jobs.length && <p className="personal-agent-empty">这条会话还没有任务回执。</p>}
        {(view.jobId ? [...overview.jobs].sort((left, right) => Number(right.id === view.jobId) - Number(left.id === view.jobId)) : overview.jobs).map(job => <article key={job.id}>
          <div className="personal-agent-job-meta">
            <span>{job.deviceId
              ? overview.devices?.find(device => device.id === job.deviceId)?.name ?? "远程电脑"
              : overview.projects.find(project => project.id === job.projectId)?.name ?? job.projectId}</span>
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
    <details className="personal-agent-setting-group">
      <summary className="personal-agent-setting-row"><Layers size={17} aria-hidden="true" /><span>可调用 Agent</span>
        <small>{selectedAgents.map(type => AGENT_LABELS[type]).join("、") || "未启用"}</small><ChevronDown size={15} aria-hidden="true" />
      </summary>
      {NATIVE_AGENT_TYPES.map(type => <label className="personal-agent-choice sidebar-row" key={type}>
        <span>{AGENT_LABELS[type]}</span>
        <input type="checkbox" disabled={busy} checked={selectedAgents.includes(type)} onChange={event => setDraft({
          ...draft, agentTypes: event.currentTarget.checked ? [...selectedAgents, type] : selectedAgents.filter(value => value !== type),
        })} />
      </label>)}
    </details>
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
