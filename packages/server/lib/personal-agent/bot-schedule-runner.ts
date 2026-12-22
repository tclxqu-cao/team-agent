import { randomUUID } from "node:crypto";
import { type RunTerminalEvent, type TodoExecution } from "@agent/core";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { todoServices } from "../todo/todo-service";
import { anonymousPrincipal } from "../web-auth/anonymous";
import { personalAgentBotForSession, readPersonalAgentProfile } from "./personal-agent-store";
import { botExecutionIdentity } from "./bot-schedules";

/** Reconcile the exact hosted run. A later user turn in the same chat is unrelated. */
function settleBotRun(e: TodoExecution) {
  const { db, executions } = todoServices();
  const row = db.prepare(`
    SELECT data FROM events WHERE session_id = ? AND type IN ('done','turn_aborted','error')
      AND json_extract(data, '$.result.runId') = ? ORDER BY id DESC LIMIT 1
  `).get(e.sessionId, e.runId) as { data: string } | undefined;
  const event: RunTerminalEvent | undefined = row && JSON.parse(row.data);
  const result = event?.result;
  executions.settle(e.ownerId, e.id, result?.status ?? "interrupted",
    !result ? "Bot 运行中断，未自动重发，请核对原对话" :
    event?.type === "error" ? event.message : result.status !== "completed" ? result.reason : undefined);
}

export async function dispatchBotSchedule(pending: TodoExecution) {
  const { agentHost } = await import("../../app/api/agent-host");
  const { db, uow, executions } = todoServices();
  // Claim before starting any model work. A restarted gateway must never replay a bound occurrence.
  const start = uow.run(tx => {
    const e = tx.todo_executions.get(pending.ownerId, pending.id);
    if (!e || !["queued", "running", "waiting_for_human"].includes(e.status)) return;
    const task = tx.todo_tasks.get(e.ownerId, e.taskId);
    const sessionId = task?.sourceSessionRef;
    const botId = e.target.botId;
    if (!task || task.activeExecutionId !== e.id || task.controlRevision !== e.controlRevision ||
        task.status === "completed" || task.status === "cancelled") {
      if (e.runId && e.sessionId && agentHost.activeRunId(e.sessionId) === e.runId) agentHost.abort(e.sessionId);
      executions.settle(e.ownerId, e.id, "cancelled");
      return;
    }
    if (e.ownerId !== anonymousPrincipal().userId || !botId || !isPersonalAgentSessionId(sessionId) ||
        personalAgentBotForSession(sessionId) !== botId || (e.sessionId && e.sessionId !== sessionId)) {
      throw new Error("定时任务所属 Bot 与对话不匹配");
    }
    const activeId = agentHost.activeRunId(sessionId);
    if (e.runId) {
      if (activeId !== e.runId) {
        settleBotRun(e);
        return;
      }
      const status = agentHost.pendingQuestionIds(sessionId).size ? "waiting_for_human" : "running";
      if (status !== e.status) tx.todo_executions.put({ ...e, status });
      return;
    }
    if (Date.now() - e.scheduledAt > 300000) throw new Error("Bot 对话繁忙或服务不可用，已超过五分钟执行期限");
    if (activeId) return;
    const session = db.prepare("SELECT metadata FROM sessions WHERE id = ?").get(sessionId) as { metadata: string } | undefined;
    if (!session || JSON.parse(session.metadata).delegatedByPersonalAgentSession) throw new Error("定时任务的 Bot 对话已不可用");
    const profile = readPersonalAgentProfile(botId);
    const runId = randomUUID();
    tx.todo_executions.put({ ...e, target: { ...e.target, ...botExecutionIdentity(profile) } });
    executions.bind(e.ownerId, e.id, sessionId, runId);
    return { sessionId, runId, profileId: profile.modelProfileId, input: "定时执行 · " + task.title + "\n\n" + task.description };
  });
  if (!start) return;
  const turn = agentHost.startRun(start.input, start.sessionId, undefined,
    { profileId: start.profileId, scheduledBot: true }, { runId: start.runId, onSettled: () => {} });
  // The worker reconciles the persisted terminal event even if the UI is closed.
  void turn.completion.catch(() => { /* Failed setup is settled on the next tick. */ });
}
