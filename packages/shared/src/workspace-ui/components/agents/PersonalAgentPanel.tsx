import { useDialogDismiss } from "../../../motion/presence";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { MessagesSquare, Pencil, Plus, X } from "lucide-react";
import type { MonitoredSession } from "@agent/core/browser";
import { blobToDataUrl, cropSquareImage } from "../../../browser/browser-image-normalization";
import {
  PERSONAL_AGENT_AVATAR_EDGE, PERSONAL_AGENT_AVATAR_MAX_LENGTH, PERSONAL_AGENT_SESSION_ID,
  type PersonalAgentBot, type PersonalAgentOverview, type PersonalAgentProfile,
} from "../../../contracts/personal-agent";
import { botSections, EnginePicker, PersonalAgentSettings, type BotSection } from "./PersonalAgentSettings";
import BotSettingsFrame from "./BotSettingsFrame";
import AppActionNotice, { type AppActionNoticeValue } from "../notifications/AppActionNotice";
import { useSettingsViewport } from "../settings/useSettingsViewport";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import SessionLoading from "../sessions/SessionLoading";

export type PersonalAgentPanelView =
  | { kind: "settings"; botId?: string }
  | { kind: "conversations"; botId: string };

const emptyProfile: PersonalAgentProfile = { name: "", instructions: "", memory: "", projectIds: [], skills: [] };
const avatarTypes = ["image/png", "image/jpeg", "image/webp"];
export default function PersonalAgentPanel({ view, mobileHome, availableDevices, onClose, onOpenSession, onSaveBot }: {
  view: PersonalAgentPanelView;
  mobileHome?: boolean;
  availableDevices?: PersonalAgentOverview["devices"];
  onClose: () => void;
  onOpenSession: (session: MonitoredSession, botId?: string) => void;
  onSaveBot?: (bot: PersonalAgentBot, created: boolean) => void;
}) {
  const [overview, setOverview] = useState<PersonalAgentOverview>();
  const [draft, setDraft] = useState<PersonalAgentProfile | undefined>(() =>
    view.kind === "settings" && !view.botId ? emptyProfile : undefined);
  const [notice, setNotice] = useState<{ message: string; error?: boolean }>();
  const [saveNotice, setSaveNotice] = useState<AppActionNoticeValue | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const dismissDialog = useDialogDismiss(dialog, onClose);
  const alive = useRef(false);
  const pendingAction = useRef(false);
  const titleId = useId();
  const avatarInput = useRef<HTMLInputElement>(null);
  const mobile = useSettingsViewport(dialog, view.kind === "settings");
  const [active, setActive] = useState<BotSection>(view.botId ? "execution" : "basic");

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
    setSaveNotice(null);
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
    if (!draft.name.trim()) {
      setActive("basic");
      setNotice({ message: "请填写 Bot 名称", error: true });
      return;
    }
    await act(async () => {
      const local = draft.localTools;
      const profileToSave = local ? { ...draft, localTools: {
        ...local, directories: local.directories.map(path => path.trim()).filter(Boolean),
      } } : draft;
      if (!view.botId) {
        const { bot } = await window.agentApi.createPersonalAgent(profileToSave);
        if (!alive.current) return;
        onSaveBot?.(bot, true);
      } else if (overview) {
        const { profile } = await window.agentApi.configurePersonalAgent(profileToSave, overview.profile, view.botId);
        if (!alive.current) return;
        const bot = { ...overview.bot, name: profile.name, projectIds: profile.projectIds, avatarDataUrl: profile.avatarDataUrl,
          modelProfileId: profile.modelProfileId, conversationEngine: profile.conversationEngine };
        setOverview({ ...overview, bot, profile });
        setDraft(profile);
        onSaveBot?.(bot, false);
        if (mobile) setSaveNotice({ type: "success", message: "保存成功" });
        else setNotice({ message: "设置已保存" });
      }
    });
  }

  const creating = view.kind === "settings" && !view.botId;
  const editing = view.kind === "settings";
  const updateDraft = (value: PersonalAgentProfile) => {
    setDraft(value);
    setNotice(undefined);
    setSaveNotice(null);
  };
  const reload = () => { setNotice(undefined); setRefresh(value => value + 1); };

  return <dialog ref={dialog} className={editing ? "app-settings bot-settings" : "personal-agent-panel"}
    data-mobile-home={mobileHome || undefined} data-page={view.kind} data-task-page-overlay="" aria-labelledby={titleId}
    open={typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal ? true : undefined}
    onCancel={event => { event.preventDefault(); if (!busy) dismissDialog(); }}
    onClick={event => {
      if (busy || event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismissDialog();
    }}>
    {editing ? <>
      <input ref={avatarInput} type="file" accept={avatarTypes.join(",")} aria-label="Bot 头像图片" hidden
        disabled={busy} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void selectAvatar(file);
        }} />
      <BotSettingsFrame titleId={titleId} title={creating ? "新建 Bot" : mobile ? "编辑 Bot" : "Bot 设置"}
        mobile={mobile} sections={botSections} active={active} onSelect={setActive} onSave={save}
        ready={Boolean(draft)} busy={busy} creating={creating} notice={notice} onRetry={reload} onDismiss={dismissDialog}
        profile={draft && <>
          <button className="bot-settings__avatar" type="button" aria-label={draft.avatarDataUrl ? "更换头像" : "上传头像"}
            disabled={busy} onClick={() => avatarInput.current?.click()}>
            <PersonalAgentAvatar src={draft.avatarDataUrl} /><Pencil size={14} aria-hidden="true" />
          </button>
          <h1 id={titleId} title={draft.name}>{draft.name || "新建 Bot"}</h1>
          <EnginePicker draft={draft} busy={busy} setDraft={updateDraft} />
        </>}>
        {draft && <PersonalAgentSettings draft={draft} setDraft={updateDraft}
          isDefaultBot={view.botId === PERSONAL_AGENT_SESSION_ID} busy={busy} onSelectAvatar={() => avatarInput.current?.click()}
          active={active} mobile={mobile} creating={creating} devices={overview?.devices ?? availableDevices} />}
      </BotSettingsFrame>
      {mobile && <AppActionNotice notice={saveNotice} onDismiss={setSaveNotice} inline />}
    </> : <>
      <header className="personal-agent-header">
        <h2 id={titleId}>{overview?.bot.name ?? "Bot 会话"}</h2>
        {overview && <button type="button" className="ui-quiet-button" disabled={busy}
          onClick={() => void newChat(overview.bot.id)}><Plus size={15} aria-hidden="true" />新建会话</button>}
        <button type="button" className="ui-icon-button ui-icon-button--close ui-icon-button--danger" autoFocus onClick={dismissDialog} title="关闭" aria-label="关闭 Bot 面板">
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="personal-agent-body">
        {!overview && !notice && <SessionLoading label="正在打开 Bot" />}
        {overview && <ul className="personal-agent-list" aria-label={`${overview.bot.name} 的会话`}>
          {overview.conversations.map(chat => <li key={chat.id} className="personal-agent-list-row sidebar-row">
            <button type="button" className="personal-agent-open" disabled={busy} onClick={() => void openChat(overview.bot.id, chat.id)}>
              <MessagesSquare size={16} aria-hidden="true" />
              <span>{chat.title}{chat.main && <small>主会话</small>}</span>
            </button>
          </li>)}
        </ul>}
      </div>
      {notice && <footer className="personal-agent-footer">
        <p className="personal-agent-notice" data-error={notice.error} role={notice.error ? "alert" : "status"}>{notice.message}</p>
        {notice.error && <button className="ui-quiet-button" type="button" disabled={busy} onClick={reload}>刷新</button>}
      </footer>}
    </>}
  </dialog>;
}
