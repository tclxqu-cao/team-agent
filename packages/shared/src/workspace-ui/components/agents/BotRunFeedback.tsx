import type { ReactNode } from "react";
import { Check, ChevronDown, LoaderCircle } from "lucide-react";
import type { SessionQueryIndexEntry } from "../../../contracts/agent-api";
import type { sessionExecutionActivity } from "../../lib/session-execution/session-execution-trace";
import type { ChatMessage } from "../../stores/agentStore";
import { CompactionDetails } from "../chat/CompactionBanner";

export function BotThinking({ avatar, activity, waitingForUser, sendState }: {
  avatar: ReactNode;
  activity: ReturnType<typeof sessionExecutionActivity>;
  waitingForUser: boolean;
  sendState?: ChatMessage["sendState"];
}) {
  if (activity.kind === "none" || waitingForUser || sendState === "failed" || sendState === "unconfirmed") return null;
  return <div className="personal-agent-thinking" role="status">
    {avatar}
    <LoaderCircle className="personal-agent-thinking-spinner" size={18} strokeWidth={2.5} aria-hidden="true" />
    <span>思考中</span>
  </div>;
}

export function BotCompactions({ count, summaries, entries, onSelect }: {
  count: number;
  summaries?: ChatMessage[];
  entries?: SessionQueryIndexEntry[];
  onSelect?: (entry: SessionQueryIndexEntry) => void;
}) {
  if (!count) return null;
  const label = <>
    <Check size={15} strokeWidth={3} aria-hidden="true" />
    上下文已压缩
    {count > 1 && <span>{count} 次</span>}
  </>;
  if (!summaries?.length) return <div className="personal-agent-compaction">{label}</div>;
  return <details className="personal-agent-compactions">
    <summary className="personal-agent-compaction">{label}<ChevronDown size={14} aria-hidden="true" /></summary>
    {summaries.map(message => <CompactionDetails key={message.id} summary={message.content}
      sourceOrdinals={message.sourceOrdinals} entries={entries} onSelect={onSelect} />)}
  </details>;
}
