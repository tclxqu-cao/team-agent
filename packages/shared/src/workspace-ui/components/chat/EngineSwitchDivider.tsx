import { isAgentType } from "@agent/core/browser";
import { ArrowRight, CircleAlert } from "lucide-react";
import { AGENT_LABELS } from "../../lib/agents/agent-catalog";
import AgentBrandIcon from "../agents/AgentBrandIcon";

export default function EngineSwitchDivider({ id, content }: { id: string; content: string }) {
  const [from, to] = content.split(" → ");
  const valid = isAgentType(from) && isAgentType(to);
  if (!valid && !id.startsWith("thread-legacy:")) return null;
  const label = valid ? `${AGENT_LABELS[from]} → ${AGENT_LABELS[to]}` : content;
  return (
    <div data-message-id={id} className="chat-engine-switch-divider" role="separator" aria-label={label} title={valid ? undefined : label}>
      {valid ? (
        <>
          <AgentBrandIcon agentType={from} />
          <ArrowRight size={12} aria-hidden="true" />
          <AgentBrandIcon agentType={to} />
        </>
      ) : <CircleAlert size={14} aria-hidden="true" />}
    </div>
  );
}
