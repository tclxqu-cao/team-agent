import { ShareConversation } from "../collaboration/ShareConversation";
import { channel, type ChannelState } from "../../../contracts/channels";
import { EditChannels } from "./ChannelPicker";
import WorkspaceTabLoading from "../../../console/WorkspaceTabLoading";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Clock3,
  Crown,
  History,
  ImagePlus,
  LoaderCircle,
  Menu,
  Plus,
  Square,
  Users,
  X,
} from "lucide-react";
import { type CollaborationMember, COLLABORATION_CONTENT_READY_TYPE } from "@agent/core/browser";
import type { CollaborationMessage } from "@agent/collaboration/browser";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import { useUIStore } from "../../stores/uiStore";
import CollaborationMessageText from "./discussion/CollaborationMessageText";
import GroupSupervisionSummary from "./supervision/GroupSupervisionSummary";
import SupervisionMessageItem from "./supervision/SupervisionMessageItem";
import { useSupervisionMessages } from "./supervision/useSupervisionMessages";
import { groupTimeline } from "./supervision/supervision-timeline";
import CollaborationImages from "./discussion/CollaborationImages";
import MessageImageLightbox from "../messages/MessageImageLightbox";
import { useCollaborationComposer } from "./discussion/useCollaborationComposer";
import { AGENT_NAMES, DISCUSSION_STATUS, collaborationRequest } from "./client";
import { useCollaborationDiscussion } from "./discussion/useCollaborationDiscussion";
import "./collaboration.css";

function CollaborationAvatar({ member, isUser = false, isOwner = false }: {
  member?: CollaborationMember;
  isUser?: boolean;
  isOwner?: boolean;
}) {
  const label = isUser ? "你" : member
    ? `${member.name} · ${AGENT_NAMES[member.agentType]}${isOwner ? " · 群主" : ""}`
    : "协作动态";
  return <span className={`collab-avatar${isUser ? " collab-avatar--user" : ""}`} role="img" aria-label={label} title={label}>
    {isUser ? "你" : member ? <AgentBrandIcon agentType={member.agentType} size={20} /> : <Users size={18} aria-hidden="true" />}
    {isOwner && <Crown className="collab-avatar-crown" size={13} aria-hidden="true" />}
  </span>;
}

function Question({
  message,
  discussionId,
  onError,
}: {
  message: CollaborationMessage;
  discussionId: string;
  onError: (text: string) => void;
}) {
  const [answer, setAnswer] = useState(""),
    [busy, setBusy] = useState(false);
  if (!message.question || message.question.resolved)
    return (
      <span className="collab-muted">
        <Check size={12} /> 已处理
      </span>
    );
  const submit = async (value: string, index?: number) => {
    setBusy(true);
    try {
      await collaborationRequest({
        action: "answer",
        discussionId,
        questionId: message.question!.id,
        answer: value,
        ...(index === undefined ? {} : { selectedIndices: [index] }),
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="collab-question">
      {message.question.options?.map((option, index) => (
        <button
          key={index}
          disabled={busy}
          onClick={() => {
            void submit(option.label, index);
          }}
          title={option.description}
        >
          {option.label}
        </button>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (answer.trim()) void submit(answer);
        }}
      >
        <input
          aria-label="回答成员问题"
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          placeholder="输入回复"
        />
        <button disabled={busy || !answer.trim()}>回复</button>
      </form>
    </div>
  );
}

export default function CollaborationPage({
  groupId: provided,
  initialDiscussionId,
}: {
  groupId?: string;
  initialDiscussionId?: string;
}) {
  const groupId =
    provided || new URLSearchParams(location.search).get("groupId") || "";
  const {
    group,
    history,
    selected,
    discussion,
    error,
    busy,
    select,
    create,
    act,
    setMode,
    send,
    setError,
    updateRole,
    refreshChannels,
  } = useCollaborationDiscussion(groupId, initialDiscussionId);
  const supervision = useSupervisionMessages(groupId);
  const { draft, setDraft, images, reading, addImages, removeImage, submit: submitDraft } =
    useCollaborationComposer(groupId, selected, setError);
  const [channels, setChannels] = useState<ChannelState>();
  const [editing, setEditing] = useState(false), [sendingOutside, setSendingOutside] = useState(false);
  const [target, setTarget] = useState<{room: string; ids: string[]; reply?: string}>();
  const external = selected && target?.room === selected ? target : undefined;
  useEffect(() => {
    setTarget(undefined); setChannels(undefined); setEditing(false);
    if (!selected) return;
    let live = true;
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      void channel({ op:"list", room:selected }).then(result => {
        if (live && generation === request) setChannels(result);
      }).catch(() => {});
    };
    refreshChannels.current = refresh;
    refresh();
    const t = setInterval(refresh, 4000);
    return () => { live = false; refreshChannels.current = null; clearInterval(t); };
  }, [selected, refreshChannels]);
  const [drawer, setDrawer] = useState(false),
    [detailMember, setDetailMember] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const [mention, setMention] = useState<{
    query: string;
    start: number;
  } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const skin = useUIStore((s) => s.skin);
  useEffect(() => {
    document.documentElement.setAttribute("data-skin", skin);
  }, [skin]);
  const contentReady = !!error || (!!group && (!selected || !!discussion));
  useEffect(() => {
    if (contentReady && window.parent !== window)
      window.parent.postMessage(
        { type: COLLABORATION_CONTENT_READY_TYPE, groupId },
        window.location.origin,
      );
  }, [contentReady, groupId]);
  const end = useRef<HTMLDivElement>(null),
    scroller = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  useEffect(() => {
    if (follow.current) end.current?.scrollIntoView({ block: "end" });
  }, [discussion?.messages.length, supervision.messages.length, selected]);
  useEffect(() => {
    follow.current = true;
  }, [selected]);
  if (!group) {
    return error ? <div className="collab-loading"><p role="alert">{error}</p></div>
      : <WorkspaceTabLoading tab="collaboration" />;
  }
  const owner = group.members.find((m) => m.id === group.ownerId);
  const mode = discussion?.mode ?? "task-graph";
  const isChat = !owner || mode === "chat";
  const mentionMembers = mention
    ? group.members.filter((m) =>
        `${m.name} ${m.id}`.toLowerCase().includes(mention.query.toLowerCase()),
      )
    : [];
  const detectMention = (text: string, caret: number) => {
    const match = /(?:^|\s)@([^\s@]{0,30})$/.exec(text.slice(0, caret));
    setMention(
      match ? { query: match[1], start: caret - match[1].length - 1 } : null,
    );
    setMentionIndex(0);
  };
  const applyMention = (member: CollaborationMember) => {
    const el = textarea.current;
    if (!mention || !el) return;
    const caret = el.selectionStart ?? draft.length;
    const inserted = `@${member.name} `;
    setDraft(draft.slice(0, mention.start) + inserted + draft.slice(caret));
    setMention(null);
    requestAnimationFrame(() => {
      el.focus();
      const pos = mention.start + inserted.length;
      el.setSelectionRange(pos, pos);
    });
  };
  const activeTasks =
    discussion?.tasks.filter((t) => t.status === "running") || [];
  const queuedTasks =
    discussion?.status === "running"
      ? discussion.tasks.filter((t) => t.status === "queued")
      : [];
  const workspaceWaitingTasks = queuedTasks.filter(
    (t) => t.result === "等待工作目录空闲",
  );
  const arranging =
    discussion?.planning ||
    (discussion?.status === "running" &&
      discussion.ownerPending &&
      activeTasks.length === 0);
  const isQueued =
    !arranging && activeTasks.length === 0 && queuedTasks.length > 0;
  const queuedStatus =
    workspaceWaitingTasks.length > 0
      ? `${workspaceWaitingTasks.length} 个任务等待工作目录空闲，空闲后会自动继续。`
      : "任务排队中，等待前置任务完成。";
  const discussionStatus = isQueued
    ? workspaceWaitingTasks.length > 0
      ? "等待工作目录空闲"
      : "任务排队中"
    : discussion
      ? DISCUSSION_STATUS[discussion.status]
      : "准备好了";
  const timeline = groupTimeline(discussion?.messages ?? [], supervision.messages);
  const switchDiscussion = (id: string) => {
    select(id);
    setDrawer(false);
    setMention(null);
    follow.current = true;
  };
  const newDiscussion = async () => {
    try {
      if (await create()) { setDrawer(false); setMention(null); textarea.current?.focus(); }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const submit = async () => {
    if (busy || reading || sendingOutside) return;
    if (external?.ids.length) {
      if (images.length) { setError("此渠道仅支持文字，请移除图片"); return; }
      setSendingOutside(true);
      try {
        if (await submitDraft(async (text, messageId) => {
          setChannels(await channel({ op:"deliver", room:external.room, links:external.ids, reply:external.reply, text, messageId }));
          return true;
        })) { setTarget(undefined); setMention(null); follow.current = true; }
      } catch (e) { setError(String(e)); } finally { setSendingOutside(false); }
      return;
    }
    if (await submitDraft(send)) {
      setMention(null);
      follow.current = true;
    }
  };
  return (
    <div className="collab-page">
      <MessageImageLightbox image={previewImage ? { src: previewImage, alt: "群聊图片" } : null} onClose={() => setPreviewImage(null)}/>
      {drawer && (
        <button
          className="collab-drawer-mask"
          aria-label="关闭成员栏"
          onClick={() => setDrawer(false)}
        />
      )}
      <aside className={`collab-sidebar${drawer ? " is-open" : ""}`}>
        <header className="collab-sidebar-heading">
          <div className="collab-group-icon">
            <Users size={22} />
          </div>
          <div>
            <span className="collab-eyebrow">
              协作群 · {group.members.length} 人
            </span>
            <h2>{group.name}</h2>
          </div>
          <button
            className="collab-mobile-close"
            aria-label="收起群成员"
            onClick={() => setDrawer(false)}
          >
            <X size={18} />
          </button>
        </header>
        <div className="collab-roster" aria-label="群成员">
          <span className="collab-section-label">群成员</span>
          {(owner ? [owner, ...group.members.filter((m) => m.id !== owner.id)] : group.members).map(
            (member) => {
              const task = activeTasks.find((t) => t.memberId === member.id),
                planning = member.id === owner?.id && discussion?.planning;
              const queued = queuedTasks.find((t) => t.memberId === member.id);
              const questions = discussion?.messages.some(
                (m) =>
                  m.memberId === member.id &&
                  m.question &&
                  !m.question.resolved,
              );
              const status = questions
                ? "等待你回复"
                : planning
                  ? "正在安排"
                  : task
                    ? "正在执行"
                    : queued
                      ? queued.result === "等待工作目录空闲"
                        ? "等待目录空闲"
                        : "排队中"
                      : "空闲";
              return (
                <div
                  key={member.id}
                  className={`collab-roster-member${planning || task ? " is-working" : ""}`}
                >
                  <button
                    onClick={() =>
                      setDetailMember((current) =>
                        current === member.id ? null : member.id,
                      )
                    }
                    aria-expanded={detailMember === member.id}
                  >
                    <CollaborationAvatar member={member} isOwner={member.id === owner?.id} />
                    <span className="collab-member-name">
                      <strong>
                        {member.name}
                      </strong>
                      <small>{AGENT_NAMES[member.agentType]}</small>
                    </span>
                    <span className="collab-member-status">{status}</span>
                  </button>
                  <p className={detailMember === member.id ? "is-expanded" : undefined}>
                    {member.role ||
                      discussion?.roles[member.id] ||
                      (owner ? "等待群主分配定位" : "可通过 @ 指派任务")}
                  </p>
                  {detailMember === member.id && (
                    <div className="collab-member-detail">
                      <small>{member.model?.id || "默认模型"}</small>
                      <form
                        className="collab-role-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const role = new FormData(e.currentTarget).get(
                            "role",
                          );
                          void updateRole(member.id, String(role || "")).catch(
                            (err) => setError(err.message),
                          );
                        }}
                      >
                        <label>
                          定位与职责
                          <textarea
                            key={member.role}
                            name="role"
                            defaultValue={member.role}
                            rows={3}
                            maxLength={8000}
                            placeholder="留空由群主分配"
                          />
                        </label>
                        <button type="submit">保存职责</button>
                      </form>
                      {discussion?.tasks
                        .filter((t) => t.memberId === member.id)
                        .map((t) => (
                          <div key={t.id}>
                            {t.title}
                            <span>
                              {t.status === "completed"
                                ? "已完成"
                                : t.status === "running"
                                  ? "执行中"
                                  : t.status === "queued"
                                    ? "等待依赖或空闲"
                                    : t.status === "failed"
                                      ? "失败"
                                      : t.status === "cancelled"
                                        ? "已取消"
                                        : "已中断"}
                            </span>
                            {t.result && (
                              <details>
                                <summary>查看结果</summary>
                                <CollaborationMessageText
                                  text={t.result}
                                  cwd={t.cwd || group.cwd}
                                />
                              </details>
                            )}
                          </div>
                        ))}
                      {discussion?.messages
                        .filter(
                          (m) =>
                            m.memberId === member.id && m.kind === "progress",
                        )
                        .slice(-20)
                        .map((m) => (
                          <small key={m.id}>{m.content}</small>
                        ))}
                    </div>
                  )}
                </div>
              );
            },
          )}
        </div>
        <section className="collab-history" aria-label="群聊记录">
          <header>
            <span className="collab-section-label">
              <History size={13} />
              群聊记录
            </span>
            <button
              disabled={busy}
              aria-label="新建群讨论"
              title="新讨论"
              onClick={() => {
                void newDiscussion();
              }}
            >
              <Plus size={17} />
            </button>
          </header>
          <div className="collab-history-list">
            {history.length ? (
              history.map((item) => (
                <button
                  key={item.id}
                  className={selected === item.id ? "is-selected" : ""}
                  aria-current={selected === item.id ? "page" : undefined}
                  onClick={() => {
                    switchDiscussion(item.id);
                  }}
                >
                  <strong>{item.title}</strong>
                  <span>
                    <time>
                      {new Date(item.updatedAt).toLocaleDateString("zh-CN", {
                        month: "short",
                        day: "numeric",
                      })}
                    </time>
                    <small>{DISCUSSION_STATUS[item.status]}</small>
                  </span>
                </button>
              ))
            ) : (
              <p className="collab-muted">{group.monitoring?.targets.length ? "监工动态持续保存在群内，普通讨论会列在这里。" : "发送第一条任务，记录会保存在这里。"}</p>
            )}
          </div>
        </section>
        <footer className="collab-sidebar-footer" title={group.cwd}>
          <GroupSupervisionSummary group={group} onView={supervision.messages.length ? () => {
            follow.current = false;
            const items = scroller.current?.querySelectorAll("[data-supervision-message]");
            if (items?.length) items[items.length - 1].scrollIntoView({ block: "nearest" });
          } : undefined} />
          {group.cwd}
        </footer>
      </aside>
      <main className="collab-conversation">
        <header className="collab-conversation-heading">
          <button
            className="collab-mobile-menu"
            aria-label="展开群成员和群聊记录"
            onClick={() => setDrawer(true)}
          >
            <Menu size={20} />
          </button>
          <div className="collab-discussion-title">
            <h1>{discussion?.title || (group.monitoring?.targets.length ? "监工动态" : "开始一起做事")}</h1>
            <span
              className="collab-discussion-status"
              data-status={isQueued ? "queued" : discussion?.status || "idle"}
              role="status"
              aria-label={discussionStatus}
              title={discussionStatus}
            />
          </div>
          <div className="collab-heading-actions">
            {selected && typeof window !== "undefined" && <ShareConversation key={selected} kind="discussion" id={selected} api={window.agentApi}/>}
            <button className="ar-action" title="为本讨论配置渠道" onClick={async () => {
              try {
                if (!selected && !await create()) return;
                setEditing(true);
              } catch (e) { setError(String(e)); }
            }}>渠道</button>
            {editing && selected && channels && <EditChannels room={selected} value={channels.links}
              done={result => { if (result) setChannels(result); setEditing(false); }}/>}
            {owner && discussion && (
              <div
                className="collab-mode-toggle"
                role="group"
                aria-label="讨论模式"
              >
                <button
                  aria-pressed={!isChat}
                  disabled={busy || !isChat}
                  title="每条消息交给群主安排；@成员 仍直接指派"
                  onClick={() => {
                    void setMode("task-graph");
                  }}
                >
                  编排
                </button>
                <button
                  aria-pressed={isChat}
                  disabled={busy || isChat}
                  title="@成员直接指派 · @群主安排分工 · 无 @ 静默"
                  onClick={() => {
                    void setMode("chat");
                  }}
                >
                  @直聊
                </button>
              </div>
            )}
            {discussion &&
              ["running", "waiting"].includes(discussion.status) && (
                <button
                  className="collab-heading-stop"
                  disabled={busy}
                  onClick={() => {
                    void act("stop");
                  }}
                >
                  <span className="collab-heading-action-content">
                    <Square size={12} fill="currentColor" strokeWidth={0} />
                    停止
                  </span>
                </button>
              )}
            {discussion &&
              ["waiting", "interrupted", "stopped"].includes(
                discussion.status,
              ) && (
                <button
                  className="collab-heading-resume"
                  disabled={busy}
                  onClick={() => {
                    void act("resume");
                  }}
                >
                  <span className="collab-heading-action-content">继续协作</span>
                </button>
              )}
            <button
              className="collab-heading-new"
              disabled={busy}
              onClick={() => {
                void newDiscussion();
              }}
            >
              <span className="collab-heading-action-content">
                <Plus size={14} />
                新讨论
              </span>
            </button>
          </div>
        </header>
        <div
          ref={scroller}
          className="collab-messages"
          onScroll={() => {
            const el = scroller.current;
            if (el)
              follow.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          }}
        >
          {supervision.error && <p className="collab-error" role="alert">{supervision.error}</p>}
          {supervision.hasOlder && <button className="collab-supervision-load" disabled={supervision.loadingOlder} onClick={async () => {
            follow.current = false;
            const element = scroller.current, height = element?.scrollHeight ?? 0;
            await supervision.loadOlder();
            requestAnimationFrame(() => { if (element) element.scrollTop += element.scrollHeight - height; });
          }}>{supervision.loadingOlder ? "正在加载…" : "查看更早的监工消息"}</button>}
          {supervision.loading && !timeline.length && <p className="collab-muted" role="status">正在加载群内消息…</p>}
          {!timeline.length && !supervision.loading && (
            <div className="collab-empty">
              <span className="collab-empty-icon">
                <Users size={34} />
              </span>
              <h2>把目标交给这个群。</h2>
              <p>
                {isChat ? (
                  <>
                    {owner ? "在群里 @ 成员直接做事，或 @群主 让它拆解安排。" : "可以自由发言，需要协助时再 @ 执行成员。"}
                    <br />
                    没有 @ 的消息不会触发回应。
                  </>
                ) : (
                  <>
                    {owner ? `${owner.name}会安排分工，成员会在这里汇报进展。` : "自由讨论，普通消息不会启动 Agent。"}
                    <br />
                    {owner ? `@成员可直接指派，未指定时由${owner.name}安排。` : "需要协助时可 @ 指定的执行成员。"}
                  </>
                )}
              </p>
              <div className="collab-empty-members">
                {group.members.map((m) => (
                  <span key={m.id}>
                    <AgentBrandIcon agentType={m.agentType} size={17} />
                    {m.name}
                  </span>
                ))}
              </div>
            </div>
          )}
          {timeline.map((entry) => {
            if (entry.kind === "supervision") return <SupervisionMessageItem key={`supervision:${entry.message.id}`} message={entry.message} group={group}/>;
            const message = entry.message;
            const member = group.members.find((m) => m.id === message.memberId);
            const incoming = message.source && message.source.kind !== "outbound";
            const deliveries = channels?.deliveries.filter(d => d.message === message.id) ?? [];
            const task = message.taskId ? discussion?.tasks.find(t => t.id === message.taskId) : null;
            const source = task?.originMessageId && task.status === "completed"
              ? discussion?.messages.find(m => m.id === task.originMessageId) : undefined;
            return (
              <article
                key={`discussion:${message.id}`}
                className={`collab-message collab-message--${incoming ? "member" : message.kind}`}
              >
                <CollaborationAvatar
                  member={member}
                  isUser={message.kind === "user" && !incoming}
                  isOwner={message.kind !== "user" && member?.id === owner?.id}
                />
                <div className="collab-message-body">
                  {message.source && <div className="ar-route">
                    <b title={message.source.authorId}>{message.source.author}</b>
                    {message.source.kind === "channel" && <small>ID {message.source.authorId}</small>}
                    {message.source.kind === "outbound" && " → "}{message.source.label}{message.source.mentioned && " · @我"}
                    {selected && channels?.links.some(l => l.id === message.source?.bindingId && l.direction !== "receive") &&
                      <button onClick={() => {
                        setTarget({room:selected, ids:[message.source!.bindingId!], reply:message.id}); textarea.current?.focus();
                      }}>回复原群</button>}
                    {deliveries.map(d => <span key={d.id}>
                      {(incoming || deliveries.length > 1) && channels?.links.find(l => l.id === d.link)?.name} · {({ pending:"待发送", delivered:"已送达", accepted:"已受理", failed:"失败", unknown:"待核实" } as Record<string,string>)[d.state]}
                      {["failed","unknown"].includes(d.state) && <button onClick={() => void channel({op:"retry",room:selected,deliveryId:d.id})
                        .then(setChannels).catch(e => setError(e.message))}>重试</button>}
                    </span>)}
                  </div>}
                  {message.kind === "member" && selected && source?.source?.kind === "channel" &&
                    channels?.links.some(l => l.id === source.source?.bindingId && l.direction !== "receive") &&
                    <div className="ar-route"><button onClick={() => {
                      if (draft.trim() && !confirm("用此结果替换当前草稿？")) return;
                      setDraft(message.content); setTarget({room:selected,ids:[source.source!.bindingId!],reply:source.id});
                      textarea.current?.focus();
                    }}>编辑后回复到 {source.source.label}</button></div>}
                  <CollaborationImages images={message.images ?? []} onPreview={setPreviewImage}/>
                  {incoming ? <div style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{message.content}</div> :
                  <CollaborationMessageText
                    text={message.content}
                    cwd={
                      discussion?.tasks.find((task) => task.id === message.taskId)
                        ?.cwd || group.cwd
                    }
                  />}
                  {message.kind === "question" && selected && (
                    <Question
                      message={message}
                      discussionId={selected}
                      onError={setError}
                    />
                  )}
                </div>
                <time dateTime={message.createdAt}>
                  {new Date(message.createdAt).toLocaleTimeString("zh-CN", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </time>
              </article>
            );
          })}
          {(arranging || activeTasks.length > 0 || isQueued) && (
            <div
              className={`collab-live-status${isQueued ? " is-queued" : ""}`}
              role="status"
            >
              {isQueued ? (
                <Clock3 size={14} aria-hidden="true" />
              ) : (
                <LoaderCircle size={14} className="collab-spin" aria-hidden="true" />
              )}
              <span>
                {arranging
                  ? `${owner?.name ?? "群主"}正在安排下一步`
                  : isQueued
                    ? queuedStatus
                    : activeTasks
                        .map(
                          (t) =>
                            `${group.members.find((m) => m.id === t.memberId)?.name}：${t.title}`,
                        )
                        .join(" · ")}
              </span>
            </div>
          )}
          <div ref={end} />
        </div>
        <div className="collab-composer-area">
          {error && (
            <p className="collab-error" role="alert">
              {error}
            </p>
          )}
          {selected && channels?.links.some(l => l.direction !== "receive") && <div className="ar-route">
            <b>{external?.ids.length ? (external.reply ? "引用回复到" : "发到") : "当前群聊"}</b>
            {channels.links.filter(l => l.direction !== "receive").map(l => <label key={l.id}>
              <input type="checkbox" checked={!!external?.ids.includes(l.id!)} onChange={e => {
                const ids = (external?.ids ?? []).filter(id => id !== l.id);
                if (e.target.checked) ids.push(l.id!);
                setTarget({ room:selected, ids, reply:e.target.checked || external?.ids[0] !== l.id ? external?.reply : undefined });
              }}/>{channels.accounts.find(a => a.id === l.connection)?.name} · {l.name}</label>)}
            {external?.ids.length ? <button onClick={() => setTarget(undefined)}>仅群内</button> : null}
          </div>}
          <div className="collab-composer">
            <CollaborationImages images={images} onPreview={setPreviewImage} onRemove={removeImage}/>
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden aria-label="选择群聊图片"
              onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void addImages(files); }}/>
            {mention && mentionMembers.length > 0 && (
              <ul
                className="collab-mention-list"
                role="listbox"
                aria-label="选择要提及的成员"
              >
                {mentionMembers.map((m, i) => (
                  <li key={m.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={i === mentionIndex}
                      className={i === mentionIndex ? "is-active" : ""}
                      title={
                        m.id === owner?.id
                          ? "提及群主：触发一轮安排"
                          : `指派给 ${m.name}`
                      }
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMention(m);
                      }}
                    >
                      <AgentBrandIcon agentType={m.agentType} size={15} />
                      <span>{m.name}</span>
                      <small>
                        {m.id === owner?.id
                          ? "群主 · 安排分工"
                          : AGENT_NAMES[m.agentType]}
                      </small>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <textarea
              ref={textarea}
              aria-label="发送群消息"
              value={draft}
              placeholder={
                !owner ? "发送群消息…" : isChat ? "@成员 或 @群主，说说要做什么…" : "告诉群主，你想完成什么…"
              }
              rows={3}
              onPaste={event => {
                const files = Array.from(event.clipboardData.items).filter(item => item.type.startsWith("image/")).flatMap(item => {
                  const file = item.getAsFile(); return file ? [file] : [];
                });
                if (files.length) { event.preventDefault(); void addImages(files); }
              }}
              onChange={(e) => {
                setDraft(e.target.value);
                detectMention(
                  e.target.value,
                  e.target.selectionStart ?? e.target.value.length,
                );
              }}
              onBlur={() => setMention(null)}
              onKeyDown={(e) => {
                const picked = mentionMembers[mentionIndex];
                if (mention && mentionMembers.length > 0 && picked) {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIndex((i) =>
                      e.key === "ArrowDown"
                        ? (i + 1) % mentionMembers.length
                        : (i - 1 + mentionMembers.length) %
                            mentionMembers.length,
                    );
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    applyMention(picked);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setMention(null);
                    return;
                  }
                }
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <footer>
              <button type="button" className="collab-add-image" aria-label="添加群聊图片" title="添加图片" disabled={busy || reading} onClick={() => fileInput.current?.click()}><ImagePlus size={18}/></button>
              <span>
                {reading ? "正在处理图片…" : external?.ids.length ? "将发送到已勾选的外部目标" : !owner ? "自由讨论 · 仅 @ 指定 Agent 时执行" : draft.includes("@")
                  ? "@成员 直接指派，不打扰群主；@群主 触发一轮安排"
                  : isChat
                    ? "chat 模式：@成员 直接指派 · @群主 安排分工 · 无 @ 不会回应"
                    : discussion?.status === "running"
                      ? "补充要求会交给群主继续安排"
                      : "由群主安排分工与并行"}
              </span>
              <button
                aria-label="发送群消息"
                className="collab-primary"
                disabled={
                  busy || sendingOutside || reading || (!draft.trim() && !images.length) || discussion?.status === "stopping"
                }
                onClick={() => {
                  void submit();
                }}
              >
                <ArrowUp size={20} />
              </button>
            </footer>
          </div>
          <small className="collab-composer-hint">
            Enter 发送 · Shift+Enter 换行 · 群聊记录自动保存
          </small>
        </div>
      </main>
    </div>
  );
}
