import { ShieldCheck } from "lucide-react";
import type { CollaborationGroup } from "@agent/core/browser";

export default function GroupSupervisionSummary({ group, onView }: { group: CollaborationGroup; onView?: () => void }) {
  if (!group.monitoring?.targets.length) return null;
  const supervisor = group.members.find(member => member.id === group.monitoring?.supervisorId);
  return <div className="collab-supervision-summary"><div><ShieldCheck size={14}/><span>{supervisor ? `监工 · ${supervisor.name}` : "已关联"} · {group.monitoring.targets.length} 条原始会话</span></div>{onView && <button type="button" onClick={onView}>查看监工消息</button>}</div>;
}
