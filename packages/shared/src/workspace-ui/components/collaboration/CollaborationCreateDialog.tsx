import { channel, type ChannelLink } from "../../../contracts/channels";
import { ChannelPicker } from "./ChannelPicker";
import { useEffect, useId, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { ChevronDown, ChevronRight, Crown, FolderOpen, MessagesSquare, Plus, SlidersHorizontal, Users, X } from "lucide-react";
import {
  COLLABORATION_AGENTS,
  type CollaborationGroup,
  type CollaborationMember,
  type MonitoredSession,
} from "@agent/core/browser";
import type { RuntimeHealth, RuntimeModelInfo } from "../../../contracts/agent-api";
import { useDialogDismiss } from "../../../motion/presence";
import { isWebShell } from "../../web/webLayout";
import { readDesktopWorkspaceScope } from "../../lib/connection/desktop-workspace";
import HostProjectPicker from "../workspaces/HostProjectPicker";
import SettingsFormFrame from "../settings/layout/SettingsFormFrame";
import { useSettingsViewport } from "../settings/layout/useSettingsViewport";
import { AGENT_NAMES, collaborationRequest } from "./client";
import MonitoredSessionPicker from "./supervision/MonitoredSessionPicker";
import "./collaboration.css";
import "./collaboration-settings.css";

type GroupSection = "basic" | "members" | "sessions";

function CollaborationSelect({ children, ...props }: ComponentProps<"select">) {
  return (
    <span className="collab-select">
      <select {...props}>{children}</select>
      <ChevronDown size={16} aria-hidden="true" />
    </span>
  );
}

function newMember(index: number): CollaborationMember {
  return {
    id: crypto.randomUUID(),
    name: index === 0 ? "群主" : `成员 ${index}`,
    agentType: "codex",
    role: "",
  };
}
function MemberEditor({
  member,
  index,
  owner,
  supervisor,
  health,
  onChange,
  onRemove,
}: {
  member: CollaborationMember;
  index: number;
  owner: boolean;
  supervisor?: boolean;
  health: RuntimeHealth[];
  onChange: (m: CollaborationMember) => void;
  onRemove?: () => void;
}) {
  const [models, setModels] = useState<RuntimeModelInfo[]>([]);
  const [profiles, setProfiles] = useState<
    Array<{ id: string; name: string; modelId: string }>
  >([]);
  useEffect(() => {
    let live = true;
    setModels([]);
    setProfiles([]);
    if (member.agentType === "customer-agent") {
      void window.agentApi
        .getSettings()
        .then((settings) => {
          if (live)
            setProfiles(
              settings.profiles.map(({ id, name, modelId }) => ({
                id,
                name,
                modelId,
              })),
            );
        })
        .catch(() => undefined);
      return () => {
        live = false;
      };
    }
    void window.agentApi
      .listAgentModels(member.agentType)
      .then((result) => {
        if (live) setModels(result.models);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [member.agentType]);
  return (
    <fieldset
      className={`collab-member-editor${owner ? " is-owner" : ""}`}
      data-member-id={member.id}
    >
      <legend>
        {owner ? <Crown size={14} /> : <Users size={14} />}
        {owner ? "群主" : `成员 ${index}`}
        {supervisor ? " · 监工" : ""}
        {owner && <span className="collab-member-badge">主理</span>}
      </legend>
      {onRemove && (
        <button
          type="button"
          className="ui-icon-button collab-remove"
          aria-label={`移除${member.name}`}
          onClick={onRemove}
        >
          <X size={16} />
        </button>
      )}
      <div className="collab-editor-fields">
        <label className="settings-field">
          名称
          <input
            value={member.name}
            maxLength={100}
            onChange={(e) => onChange({ ...member, name: e.target.value })}
          />
        </label>
        <label className="settings-field">
          Agent
          <CollaborationSelect
            value={member.agentType}
            onChange={(e) =>
              onChange({
                ...member,
                agentType: e.target.value as CollaborationMember["agentType"],
                model: undefined,
                profileId: undefined,
              })
            }
          >
            {COLLABORATION_AGENTS.map((type) => (
              <option
                key={type}
                value={type}
                disabled={
                  health.find((h) => h.agentType === type)?.available === false
                }
              >
                {AGENT_NAMES[type]}
                {health.find((h) => h.agentType === type)?.available === false
                  ? " · 不可用"
                  : ""}
              </option>
            ))}
          </CollaborationSelect>
        </label>
        <label className="settings-field">
          模型
          {member.agentType === "customer-agent" ? (
            <CollaborationSelect
              value={member.profileId || ""}
              onChange={(e) => {
                const profile = profiles.find(
                  (profile) => profile.id === e.target.value,
                );
                onChange({
                  ...member,
                  profileId: profile?.id,
                  model: profile ? { id: profile.modelId } : undefined,
                });
              }}
            >
              <option value="">沿用默认模型</option>
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {profile.modelId}
                </option>
              ))}
            </CollaborationSelect>
          ) : (
            <CollaborationSelect
              value={
                member.model
                  ? `${member.model.providerID || ""}|${member.model.id}`
                  : ""
              }
              onChange={(e) => {
                const selected = models.find(
                  (m) => `${m.providerID || ""}|${m.id}` === e.target.value,
                );
                onChange({
                  ...member,
                  model: selected
                    ? {
                        id: selected.id,
                        ...(selected.providerID
                          ? { providerID: selected.providerID }
                          : {}),
                      }
                    : undefined,
                });
              }}
            >
              <option value="">沿用默认模型</option>
              {models.map((m) => (
                <option
                  key={`${m.providerID}|${m.id}`}
                  value={`${m.providerID || ""}|${m.id}`}
                >
                  {m.displayName || m.id}
                  {m.providerDisplayName ? ` · ${m.providerDisplayName}` : ""}
                </option>
              ))}
            </CollaborationSelect>
          )}
        </label>
      </div>
      <details className="collab-role-options" open={supervisor || undefined}>
        <summary>
          <span>定位与职责</span>
          <ChevronDown size={14} />
        </summary>
        <textarea
          aria-label={`${owner ? "群主" : `成员 ${index}`}的定位与职责（选填）`}
          rows={2}
          maxLength={8000}
          value={member.role}
          placeholder={
            supervisor
              ? "重点看什么：异常暂停、任务交接和交付。允许怎么处理：原任务内自动恢复、继续、协调交接；业务取舍或无法恢复时提醒我决策。"
              : owner
              ? "负责拆解目标、分配任务、验收和汇总成果"
              : "例如：负责实现接口；留空由群主自动分配"
          }
          onChange={(e) => onChange({ ...member, role: e.target.value })}
        />
        {supervisor && <p className="collab-muted">在职责中写明关注内容、判断标准、允许的恢复与交接，以及何时提醒你或等待决策。</p>}
      </details>
    </fieldset>
  );
}

export default function CollaborationCreateDialog({
  cwd,
  initialGroup,
  health,
  onClose,
  onCreated,
}: {
  cwd?: string;
  initialGroup?: CollaborationGroup;
  health: RuntimeHealth[];
  onClose: () => void;
  onCreated: (group: CollaborationGroup) => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const mobile = useSettingsViewport(dialog);
  const dismiss = useDialogDismiss(dialog, onClose);
  const [links, setLinks] = useState<ChannelLink[]>([]);
  const [name, setName] = useState(initialGroup?.name || "");
  const [directory, setDirectory] = useState(initialGroup?.cwd || cwd || "");
  const [members, setMembers] = useState(() =>
    initialGroup
      ? structuredClone(initialGroup.members)
      : [newMember(0), newMember(1)],
  );
  const [ownerId, setOwnerId] = useState(
    initialGroup?.ownerId ?? "",
  );
  const [parallel, setParallel] = useState(initialGroup?.maxParallel || 3);
  const [targets, setTargets] = useState<MonitoredSession[]>(() => structuredClone(initialGroup?.monitoring?.targets ?? []));
  const [supervisorId, setSupervisorId] = useState(initialGroup ? initialGroup.monitoring?.supervisorId ?? "" : members[0].id);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [tab, setTab] = useState<GroupSection>("basic");
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [directoryChosen, setDirectoryChosen] = useState(!!initialGroup?.cwd);
  const [choosingDirectory, setChoosingDirectory] = useState(false);
  const chooseDirectory = async () => {
    setError("");
    if (isWebShell() || readDesktopWorkspaceScope(window.location.search)) {
      setDirectoryPickerOpen(true);
      return;
    }
    setChoosingDirectory(true);
    try {
      const selected = await window.agentApi.openFileDialog();
      if (selected) {
        setDirectory(selected);
        setDirectoryChosen(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法选择工作目录");
    } finally {
      setChoosingDirectory(false);
    }
  };
  useEffect(() => {
    const element = dialog.current;
    element?.showModal?.();
    return () => { if (element?.open) element.close?.(); };
  }, []);

  const selectSection = (section: GroupSection) => {
    setTab(section);
    dialog.current?.querySelector(".app-settings__content")?.scrollTo(0, 0);
  };
  const close = () => {
    if (!busy && !directoryPickerOpen && !choosingDirectory) dismiss();
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || directoryPickerOpen || choosingDirectory || !directory.trim()) return;
    if (members.some(member => !member.name.trim())) {
      if (!mobile) selectSection("members");
      setError("请填写每个成员的名称");
      return;
    }
    const unavailable = members.find(member => health.find(item => item.agentType === member.agentType)?.available === false);
    if (unavailable && !initialGroup) {
      if (!mobile) selectSection("members");
      setError(`${unavailable.name} 选择的 Agent 当前不可用`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const group = await collaborationRequest<CollaborationGroup>({
        ...(initialGroup
          ? { action: "updateGroup" as const, groupId: initialGroup.id }
          : { action: "createGroup" as const }),
        group: {
          name: name.trim() || "协作群",
          // Workspaces belong to different runtimes; their IDs are not shared.
          cwd: directory.trim(),
          ownerId,
          members,
          maxParallel: Math.max(1, Math.min(parallel, members.length)),
          ...(targets.length ? { monitoring: { targets, ...(supervisorId ? { supervisorId } : {}) } } : {}),
        },
      });
      if (!initialGroup && links.length) {
        const room = await collaborationRequest<{id:string}>({ action: "createDiscussion", groupId: group.id });
        try { await channel({ op: "bind", room: room.id, links }); }
        catch (e) { window.alert("群聊已创建，请在讨论内重新关联渠道。" + String(e)); }
      }
      onCreated(group);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const title = initialGroup ? "修改协作群" : "新建群聊";
  const sectionTitles = { basic: "基本设置", members: "成员与职责", sessions: "关联原始会话" };
  const sections = [
    { id: "basic", label: sectionTitles.basic, icon: SlidersHorizontal },
    { id: "members", label: <>{sectionTitles.members} <span className="collab-create-count">{members.length}</span></>, icon: Users },
    { id: "sessions", label: <>{sectionTitles.sessions} <span className="collab-create-count">{targets.length}</span></>, icon: MessagesSquare },
  ] as const;

  return (
    <dialog ref={dialog} className={`app-settings bot-settings collaboration-settings${mobile ? "" : " app-settings--workspace"}`}
      aria-labelledby={titleId}
      open={typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal ? true : undefined}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
      }}>
      <SettingsFormFrame titleId={titleId} title={title} mobile={mobile} sections={sections} active={tab}
        categoriesLabel="协作群设置分类" closeLabel="关闭群设置" busyLabel="正在保存…" ready busy={busy}
        saveLabel={initialGroup ? "保存修改" : "创建并打开群"} saveDisabled={choosingDirectory || !directory.trim()}
        preserveSections noValidate onSelect={selectSection} onDismiss={close} onSave={save}
        notice={error ? { message: error, error: true } : undefined}
        profile={<h2 id={titleId}><Users size={18} aria-hidden="true" />{title}</h2>}>
          {!mobile && <h2 className="app-settings__pane-title">{sectionTitles[tab]}</h2>}
          <section className="settings-group collab-tab-panel" hidden={!mobile && tab !== "basic"}>
            {mobile && <h3><Users size={19} aria-hidden="true" />{sectionTitles.basic}</h3>}
            <div className="bot-settings__fields collab-group-fields">
              <label className="settings-field">
                <span>群名称</span>
                <input
                  autoFocus={!mobile}
                  value={name}
                  maxLength={100}
                  placeholder="例如：产品开发小组"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <div className="settings-field">
                <span>工作目录</span>
                <button
                  type="button"
                  className="collab-directory-picker"
                  aria-label="选择工作目录"
                  aria-haspopup="dialog"
                  aria-expanded={directoryPickerOpen}
                  title={directory || "选择工作目录"}
                  disabled={busy || choosingDirectory}
                  onClick={() => void chooseDirectory()}
                >
                  <FolderOpen size={16} aria-hidden="true" />
                  <span className={directory ? undefined : "collab-muted"}>
                    {choosingDirectory ? "正在选择…" : directory || "选择工作目录"}
                  </span>
                  <Plus size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
            {!initialGroup && <details><summary>接入外部群和联系人 · {links.length}</summary>
              <ChannelPicker links={links} change={setLinks}/>
            </details>}
            <div className="collab-section-title">
              <strong>成员概览</strong>
              <span className="collab-muted">
                {members.length} 位成员 · 最多同时工作 {Math.min(parallel, members.length)} 人
              </span>
            </div>
            <ul className="collab-create-roster" aria-label="成员概览">
              {members.map((member, index) => {
                const owner = member.id === ownerId;
                return (
                  <li key={member.id}>
                    <button type="button" onClick={() => {
                      if (!mobile) selectSection("members");
                      else dialog.current?.querySelector(`[data-member-id="${CSS.escape(member.id)}"]`)
                        ?.scrollIntoView({ block: "start", inline: "nearest" });
                    }}>
                      <span className="collab-member-icon" aria-hidden="true">
                        {owner ? <Crown size={13} /> : <Users size={13} />}
                      </span>
                      <strong>{member.name || (owner ? "群主" : `成员 ${index}`)}</strong>
                      {owner && <span className="collab-member-badge">主理</span>}
                      <small>{AGENT_NAMES[member.agentType]}</small>
                      {mobile ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
          <section className="settings-group collab-tab-panel" hidden={!mobile && tab !== "members"}>
            {mobile && <h3><Users size={19} aria-hidden="true" />{sectionTitles.members}</h3>}
            <div className="bot-settings__fields collab-group-fields collab-group-fields--limits">
              <label className="settings-field">
                群主（可选）
                <CollaborationSelect
                  value={ownerId}
                  onChange={(e) => setOwnerId(e.target.value)}
                >
                  <option value="">不设群主 · 仅 @ 时执行</option>
                  {members.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.name}
                    </option>
                  ))}
                </CollaborationSelect>
              </label>
              <label className="settings-field">
                最多同时工作
                <CollaborationSelect
                  disabled={!members.length}
                  value={Math.min(parallel, members.length)}
                  onChange={(e) => setParallel(Number(e.target.value))}
                >
                  {members.map((_, i) => (
                    <option key={i + 1} value={i + 1}>
                      {i + 1} 人
                    </option>
                  ))}
                </CollaborationSelect>
              </label>
            </div>
            {members.map((member, index) => (
              <MemberEditor
                key={member.id}
                member={member}
                index={index}
                owner={member.id === ownerId}
                supervisor={targets.length > 0 && member.id === supervisorId}
                health={health}
                onChange={(next) =>
                  setMembers((current) =>
                    current.map((m) => (m.id === next.id ? next : m)),
                  )
                }
                onRemove={
                  member.id !== ownerId
                    ? () => {
                        if (member.id === supervisorId) setSupervisorId("");
                        setMembers((current) =>
                          current.filter((m) => m.id !== member.id),
                        )
                      }
                    : undefined
                }
              />
            ))}
            <button
              type="button"
              className="settings-button collab-create-add"
              disabled={members.length >= 20}
              onClick={() =>
                setMembers((current) => [...current, newMember(current.length)])
              }
            >
              <Plus size={16} />
              添加成员
            </button>
          </section>
          <section
            className="settings-group collab-tab-panel collab-tab-panel--sessions"
            hidden={!mobile && tab !== "sessions"}
          >
            <MonitoredSessionPicker value={targets} onChange={setTargets}/>
            {targets.length > 0 && <label className="settings-field collab-supervisor-select">监工
              <CollaborationSelect aria-label="选择监工成员" value={supervisorId} onChange={event => setSupervisorId(event.target.value)}>
                <option value="">仅关联，不启用监工</option>
                {members.map(member => <option value={member.id} key={member.id}>{member.name} · {AGENT_NAMES[member.agentType]}</option>)}
              </CollaborationSelect>
              <small className="collab-muted">复用该成员的 Agent、模型和职责，关闭看板后继续监管。</small>
            </label>}
          </section>
      </SettingsFormFrame>
      <HostProjectPicker
        open={directoryPickerOpen}
        portalTarget={dialog.current}
        initialPath={directoryChosen ? directory : undefined}
        onCancel={() => setDirectoryPickerOpen(false)}
        onConfirm={(path) => {
          setDirectory(path);
          setDirectoryChosen(true);
          setDirectoryPickerOpen(false);
          setError("");
        }}
      />
    </dialog>
  );
}
