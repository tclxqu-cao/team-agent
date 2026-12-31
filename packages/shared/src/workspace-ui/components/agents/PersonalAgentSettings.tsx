import {
  Bot, ChevronDown, ChevronRight, CodeXml, Database, FilePenLine, FileText, Fingerprint, Folder, Info, Layers,
  Monitor, Pencil, ShieldCheck, ShieldQuestion, SlidersHorizontal, Terminal, UserRound, type LucideIcon,
} from "lucide-react";
import { AGENT_TYPES, isAgentType, NATIVE_AGENT_TYPES } from "@agent/core/browser";
import {
  DEFAULT_BOT_LOCAL_TOOLS, DEFAULT_BOT_CONVERSATION_ENGINE, DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION,
  DEFAULT_PERSONAL_AGENT_TYPES, type PersonalAgentOverview, type PersonalAgentProfile,
} from "../../../contracts/personal-agent";
import { AGENT_LABELS } from "../../lib/agents/agent-catalog";
import AgentBrandIcon from "./AgentBrandIcon";
import PersonalAgentAvatar from "./PersonalAgentAvatar";

export const botSections = [
  { id: "basic", label: "基本信息", icon: FileText },
  { id: "execution", label: "能力与权限", icon: ShieldCheck },
  { id: "memory", label: "身份与记忆", icon: Fingerprint },
  { id: "access", label: "高级设置", icon: SlidersHorizontal },
] as const;
export type BotSection = typeof botSections[number]["id"];
const modes = [
  { value: "full-access", label: "完全访问" },
  { value: "request-approval", label: "请求审批" },
] as const;

type ProfileProps = {
  draft: PersonalAgentProfile;
  setDraft: (draft: PersonalAgentProfile) => void;
  busy: boolean;
};

function EnginePicker({ draft, busy, setDraft }: ProfileProps) {
  return <select disabled={busy}
    value={draft.conversationEngine ?? DEFAULT_BOT_CONVERSATION_ENGINE}
    onChange={event => {
      const value = event.currentTarget.value;
      if (isAgentType(value)) setDraft({ ...draft, conversationEngine: value });
    }}>
    {AGENT_TYPES.map(type => <option key={type} value={type}>{AGENT_LABELS[type]}</option>)}
  </select>;
}

function BotProfile({ draft }: { draft: PersonalAgentProfile }) {
  return <div className="bot-settings__profile">
    <span className="bot-settings__avatar">
      <PersonalAgentAvatar src={draft.avatarDataUrl} />
      <Pencil size={14} aria-hidden="true" />
    </span>
    <div>
      <strong>{draft.name || "新建 Bot"}</strong>
      <small>{AGENT_LABELS[draft.conversationEngine ?? DEFAULT_BOT_CONVERSATION_ENGINE]}</small>
    </div>
    <ChevronRight size={18} aria-hidden="true" />
  </div>;
}

function ToggleRow({ icon: Icon, label, detail, checked, disabled, onChange }: {
  icon?: LucideIcon; label: string; detail?: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void;
}) {
  return <label className={detail ? "settings-row settings-tile" : "settings-row"}>
    {Icon && <Icon size={18} aria-hidden="true" />}<span>{label}{detail && <small>{detail}</small>}</span>
    <input type="checkbox" role="switch" className="settings-switch" checked={checked} disabled={disabled}
      onChange={event => onChange(event.currentTarget.checked)} />
  </label>;
}

export function PersonalAgentSettings({ draft, setDraft, busy, onSelectAvatar, isDefaultBot, active, mobile, creating, devices }: ProfileProps & {
  onSelectAvatar: () => void;
  isDefaultBot: boolean;
  active: BotSection;
  mobile: boolean;
  creating: boolean;
  devices?: PersonalAgentOverview["devices"];
}) {
  const selectedAgents = draft.agentTypes ?? DEFAULT_PERSONAL_AGENT_TYPES;
  const engine = draft.conversationEngine ?? DEFAULT_BOT_CONVERSATION_ENGINE;
  const local = draft.localTools ?? DEFAULT_BOT_LOCAL_TOOLS;
  const updateLocal = (patch: Partial<typeof local>) => setDraft({ ...draft, localTools: { ...local, ...patch } });
  const directories = local.directories.map(path => path.trim()).filter(Boolean);
  const delegation = draft.delegationEnabled !== false;
  const ca = engine === "customer-agent";
  const basic = <div className="bot-settings__fields">
    <div className="personal-agent-avatar-setting">
      {!mobile && <PersonalAgentAvatar src={draft.avatarDataUrl} />}
      <button type="button" className="settings-button" disabled={busy} onClick={onSelectAvatar}>
        {draft.avatarDataUrl ? "更换头像" : "上传头像"}
      </button>
      {draft.avatarDataUrl && <button type="button" className="settings-button" disabled={busy}
        onClick={() => setDraft({ ...draft, avatarDataUrl: undefined })}>恢复默认</button>}
    </div>
    <label className="settings-field"><span>名称</span>
      <input required disabled={busy} maxLength={80} placeholder="输入 Bot 名称" value={draft.name}
        onChange={event => setDraft({ ...draft, name: event.target.value })} />
    </label>
    <label className="settings-field"><span>对话引擎</span>
      <EnginePicker draft={draft} busy={busy} setDraft={setDraft} />
    </label>
  </div>;

  const computer = ca && <ToggleRow icon={Monitor} label="操作电脑" detail={mobile ? undefined : "控制桌面应用"} disabled={busy}
    checked={draft.computerEnabled ?? draft.skills.includes("computer-use")}
    onChange={computerEnabled => setDraft({ ...draft, computerEnabled })} />;
  const deviceAccess = devices && <details className="bot-settings__scope">
    <summary className="settings-row">
      <Monitor size={18} aria-hidden="true" /><span>可用电脑</span>
      <small>{devices.filter(device => draft.deviceIds?.includes(device.id)).length} 台已选</small>
      <ChevronRight size={16} aria-hidden="true" />
    </summary>
    {!devices.length && <p className="personal-agent-empty">还没有电脑登录此账号。</p>}
    {devices.map(device => <label className="settings-row" key={device.id}>
      <span>{device.name} · {device.online ? "在线" : "离线"}</span>
      <input type="checkbox" disabled={busy} checked={draft.deviceIds?.includes(device.id) ?? false}
        onChange={event => {
          const selected = draft.deviceIds ?? [];
          setDraft({ ...draft, deviceIds: event.currentTarget.checked ? [...selected, device.id] : selected.filter(id => id !== device.id) });
        }} />
    </label>)}
  </details>;
  const scope = (local.read || local.write) && <details className="bot-settings__scope">
    <summary className="settings-row">
      <Folder size={18} aria-hidden="true" /><span>文件访问范围{!mobile && local.shell && <small>目录限制不适用于 Shell</small>}</span>
      <span className="bot-settings__value">{directories.length ? `${directories.length} 个目录` : "所有目录"}</span>
      <ChevronRight size={16} aria-hidden="true" />
    </summary>
    <label className="settings-field">
      <span>文件工具可访问的目录</span>
      <textarea rows={3} disabled={busy} placeholder="留空允许所有目录，每行填写一个绝对路径或 ~/ 路径"
        value={local.directories.join("\n")} onChange={event => updateLocal({ directories: event.currentTarget.value.split("\n") })} />
    </label>
  </details>;

  const delegate = <>
    <ToggleRow icon={mobile ? Layers : undefined} label={mobile ? "委派任务" : "任务委派"} checked={delegation} disabled={busy}
      onChange={delegationEnabled => setDraft({ ...draft, delegationEnabled })} />
    {delegation && ca && <details className="bot-settings__agents">
      <summary className="settings-row">
        {mobile && <Bot size={18} aria-hidden="true" />}<span>可调用 Agent</span>
        {mobile || !selectedAgents.length
          ? <small>{selectedAgents.map(type => AGENT_LABELS[type]).join("、") || "未启用"}</small>
          : <span className="bot-settings__badges">
              {selectedAgents.slice(0, 2).map(type => <span key={type}>
                {type === "opencode" ? <CodeXml size={18} /> : <AgentBrandIcon agentType={type} size={18} />}
                {AGENT_LABELS[type]}
              </span>)}
              {selectedAgents.length > 2 && <small>+{selectedAgents.length - 2}</small>}
            </span>}
        <ChevronRight size={16} aria-hidden="true" />
      </summary>
      {NATIVE_AGENT_TYPES.map(type => <label className="settings-row" key={type}>
        <span>{AGENT_LABELS[type]}</span>
        <input type="checkbox" disabled={busy} checked={selectedAgents.includes(type)} onChange={event => setDraft({
          ...draft, agentTypes: event.currentTarget.checked ? [...selectedAgents, type] : selectedAgents.filter(value => value !== type),
        })} />
      </label>)}
      <label className="settings-row">
        <SlidersHorizontal size={18} aria-hidden="true" /><span>派发权限</span>
        <select disabled={busy} value={draft.dispatchPermissionMode ?? DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION}
          onChange={event => setDraft({ ...draft, dispatchPermissionMode:
            event.currentTarget.value === "full-access" ? "full-access" : "request-approval" })}>
          {modes.map(mode => <option key={mode.value} value={mode.value}>{mode.label}</option>)}
        </select>
      </label>
    </details>}
  </>;

  const access = <>
    <ToggleRow label="允许其他 Agent 调用此 Bot" disabled={busy} checked={draft.allowAgentDelegation === true}
      onChange={allowAgentDelegation => setDraft({ ...draft, allowAgentDelegation })} />
    <ToggleRow label="允许其他 Agent 管理此 Bot" disabled={busy} checked={draft.allowAgentManagement === true}
      onChange={allowAgentManagement => setDraft({ ...draft, allowAgentManagement })} />
    <p className="bot-settings__help">管理权限允许修改名称和身份规则，也允许删除非默认 Bot。</p>
    {isDefaultBot && <ToggleRow label="允许其他 Agent 创建 Bot" disabled={busy} checked={draft.allowAgentBotCreation === true}
      onChange={allowAgentBotCreation => setDraft({ ...draft, allowAgentBotCreation })} />}
  </>;
  const memory = <div className="bot-settings__fields">
    <label className="settings-field"><span>身份与规则</span>
      <textarea maxLength={4000} rows={5} disabled={busy} value={draft.instructions}
        onChange={event => setDraft({ ...draft, instructions: event.target.value })} />
    </label>
    <ToggleRow icon={Database} label="长期记忆" disabled={busy} checked={draft.memoryEnabled !== false}
      onChange={memoryEnabled => setDraft({ ...draft, memoryEnabled })} />
    {draft.memoryEnabled === false ? <p className="bot-settings__help">关闭后保留已保存的记忆，从下一轮起停止使用。</p>
      : <label className="settings-field"><textarea aria-label="已保存的长期记忆" placeholder="还没有长期记忆，可以在此添加"
          maxLength={8000} rows={5} disabled={busy} value={draft.memory}
          onChange={event => setDraft({ ...draft, memory: event.target.value })} /></label>}
  </div>;

  return <>
    {mobile ? <details className="settings-group" open={creating}>
      <summary><BotProfile draft={draft} /></summary>{basic}
    </details> : active === "basic" && basic}

    {(mobile || active === "execution") && <section className="settings-group">
      {["deepseek-harness", "grok", "agy"].includes(engine)
        ? <p className="bot-settings__help">当前引擎使用自己的权限设置。</p>
        : <>
          <div className="bot-settings__permissions">
            <h3>{mobile && <Terminal size={19} aria-hidden="true" />}本地执行</h3>
            {mobile ? <div className="bot-settings__modes" role="radiogroup" aria-label="执行权限">
              {modes.map(({ value, label }) => <label key={value}>
                <span>{label}</span>
                <input type="radio" name="permission" value={value} checked={local.mode === value}
                  disabled={busy} onChange={() => updateLocal({ mode: value })} />
              </label>)}
            </div> : <label className="bot-settings__mode">
              {local.mode === "full-access" ? <ShieldCheck size={21} /> : <ShieldQuestion size={21} />}
              <select aria-label="执行权限" value={local.mode} disabled={busy} onChange={event =>
                updateLocal({ mode: event.target.value === "full-access" ? "full-access" : "request-approval" })}>
                {modes.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </select>
              <ChevronDown size={16} />
            </label>}
          </div>
          {ca ? <>
            <div className="settings-tiles">
              <ToggleRow icon={Terminal} label={mobile ? "执行 Shell 命令" : "Shell 命令"} detail={mobile ? undefined : "运行本机命令"}
                checked={local.shell} disabled={busy} onChange={shell => updateLocal({ shell })} />
              {!mobile && computer}
              <ToggleRow icon={FileText} label="读取文件" detail={mobile ? undefined : "查看与搜索文件"}
                checked={local.read} disabled={busy} onChange={read => updateLocal({ read })} />
              <ToggleRow icon={mobile ? Pencil : FilePenLine} label="写入文件" detail={mobile ? undefined : "创建与编辑文件"}
                checked={local.write} disabled={busy} onChange={write => updateLocal({ write })} />
            </div>
            {scope}
            {local.shell && (mobile || !scope) && <p className="bot-settings__help"><Info size={15} aria-hidden="true" />
              Shell 不受文件目录限制
            </p>}
          </> : <p className="bot-settings__help">命令和文件工具由当前对话引擎提供。</p>}
        </>}
      {!mobile && <div className="bot-settings__delegation">{delegate}</div>}
    </section>}

    {mobile ? <>
      <section className="settings-group">
        <h3><Layers size={19} aria-hidden="true" />协作与控制</h3>
        {computer}{deviceAccess}{delegate}
        <details>
          <summary className="settings-row"><ShieldCheck size={18} aria-hidden="true" /><span>其他 Agent 的权限</span><ChevronRight size={16} aria-hidden="true" /></summary>
          {access}
        </details>
      </section>
      <details className="settings-group">
        <summary className="settings-row"><UserRound size={18} aria-hidden="true" /><span>身份与记忆</span><ChevronRight size={16} aria-hidden="true" /></summary>
        {memory}
      </details>
    </> : <>
      {active === "memory" && memory}
      {active === "access" && <section className="settings-group"><h3>其他 Agent 的权限</h3>{access}</section>}
    </>}
  </>;
}
