import type { AgentEvent, SessionGoal } from "@agent/core";
import type { CollaborationDiscussionState, TaskReport } from "@agent/collaboration";

export const requestId = (room: string, seq: number) => "request:" + room + ":" + seq;
type Status = TaskReport["status"];

// A queue item belongs to a single source message. Never infer its result from
// the current session status (a different request may already be active).
export function queueReport(seq: number, item?: Pick<SessionGoal, "status"> | null): TaskReport | undefined {
  if (!item || item.status === "queued") return;
  return { seq, status: item.status === "active" ? "running" : item.status };
}

export function nativeReport(seq:number, snapshot: {
  item: Pick<SessionGoal,"status"> | null;
  runStatus: string | null;
  events: Array<{event:AgentEvent}>;
}, published:(text:string,nativeId?:string)=>string | undefined): TaskReport | undefined {
  let status: Status | undefined = queueReport(seq,snapshot.item)?.status;
  let resultId: string | undefined;
  let answerId: string | undefined;
  let steps: Pick<TaskReport,"done"|"total"> = {};
  const questions = new Set<string>();
  for (const { event } of snapshot.events) {
    if (event.type === "text_chunk" && event.messagePhase !== "commentary" && !event.isAsyncNotice)
      answerId = event.nativeMessageId;
    if (event.type === "tool_call") answerId = undefined;
    if (event.type === "todo_update" && event.todos.length && event.todos.length <= 10000) {
      steps = { done:event.todos.filter(t=>t.status === "completed").length, total:event.todos.length };
    }
    if (event.type === "ask_user") questions.add(event.questionId);
    if (event.type === "approval_resolved") questions.delete(event.questionId);
    if (event.type === "done" || event.type === "error" || event.type === "turn_aborted") {
      status = event.result?.status ?? (event.type === "done" ? "completed" :
        event.type === "turn_aborted" ? "cancelled" : "failed");
      if (event.type === "done") resultId = published(event.finalText,answerId ?? event.nativeMessageId);
    }
  }
  if (!status) return;
  if (status === "running") {
    if (snapshot.runStatus !== "active") return;
    if (questions.size) status = "input";
  }
  return { seq,status,...steps,...(resultId && status === "completed" ? { resultId } : {}) };
}

export function discussionReport(seq:number, room:string, state: CollaborationDiscussionState,
  published:(id:string)=>string): TaskReport | undefined {
  const id = requestId(room,seq);
  const source = state.messages.find(m=>m.id === id)?.source;
  if (source?.kind !== "shared" || !source.authorized) return;
  const task = state.tasks.find(t=>t.originMessageId === id);
  if (!task) {
    const plan = source.sharedPlan;
    if (!plan || plan.status === "queued") return;
    return {seq,status:plan.status,...(plan.resultId ? {resultId:published(plan.resultId)} : {})};
  }
  if (task.status === "queued") return;
  const messages = state.messages.filter(m=>m.taskId === task.id);
  if (task.status === "running" && messages.some(m=>m.question && !m.question.resolved)) return {seq,status:"input"};
  const answer = messages.find(m=>m.kind === "member" && !m.source && m.content === task.result);
  return {seq,status:task.status,...(answer && task.status === "completed" ? {resultId:published(answer.id)} : {})};
}
