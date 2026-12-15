import { ChevronRight } from "lucide-react";
import PersonalAgentAvatar from "./PersonalAgentAvatar";
import "../../styles/personal-agent.css";

const statusLabels = { running: "运行中", completed: "已完成", failed: "失败" };

export default function AgentDispatchNotice({
  agentName, avatarId, avatarSrc, status, onOpen,
}: {
  agentName: string;
  avatarId?: string;
  avatarSrc?: string;
  status?: keyof typeof statusLabels;
  onOpen?: () => void;
}) {
  const label = status ? statusLabels[status] : undefined;
  const content = <>
    <PersonalAgentAvatar botId={avatarId ?? agentName} src={avatarSrc} />
    <span>{agentName}</span>
    {label ? <span className="personal-agent-dispatch-status" data-status={status}>{label}</span> : onOpen && "打开执行会话"}
    {onOpen && <ChevronRight size={13} aria-hidden="true" />}
  </>;
  return onOpen
    ? <button type="button" className="personal-agent-dispatch-notice" onClick={onOpen}
        aria-label={`打开执行会话 · ${agentName}${label ? ` · ${label}` : ""}`}>{content}</button>
    : <div className="personal-agent-dispatch-notice">{content}</div>;
}
