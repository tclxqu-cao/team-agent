import { createHash } from "node:crypto";
import { join } from "node:path";
import { readCustomerAgentRunMarker, TodoError, type TodoDetail, type TodoTrigger } from "@agent/core";
import { z } from "zod";
import { DEFAULT_BOT_CONVERSATION_ENGINE, type PersonalAgentProfile } from "@agent/shared/contracts/personal-agent";
import { getServerBaseDir } from "../host/server-data-dir";
import { todoServices } from "../todo/todo-service";
import { anonymousPrincipal } from "../web-auth/anonymous";
import { parseBotToolArguments } from "./bot-tool-arguments";

const taskId = z.string().min(1).max(200);
const requestId = z.string().trim().min(1).max(128);
const title = z.string().trim().min(1).max(120);
const task = z.string().trim().min(1).max(12000);
const timing = {
  at: z.string().datetime({ offset: true }).optional(),
  cron: z.string().trim().min(1).max(100).optional(),
  timeZone: z.string().trim().min(1).max(100).optional(),
};
const existing = { taskId, expectedVersion: z.number().int().positive(), requestId };
const operation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("get"), taskId }).strict(),
  z.object({ action: z.literal("create"), requestId, title, task, ...timing }).strict(),
  z.object({ action: z.literal("update"), ...existing, title: title.optional(), task: task.optional(), ...timing }).strict(),
  z.object({ action: z.enum(["pause", "resume", "delete"]), ...existing }).strict(),
  z.object({ action: z.literal("report"), outcome: z.enum(["succeeded", "failed"]),
    summary: z.string().trim().min(1).max(2000), requestId: requestId.optional() }).strict(),
]);

function trigger(input: { at?: string; cron?: string }): TodoTrigger {
  if (!!input.at === !!input.cron) throw new TodoError("INVALID_ARGUMENT", "请提供一次性时间 at 或五段 cron，二选一");
  return input.at ? { kind: "once", at: Date.parse(input.at) } : { kind: "cron", expression: input.cron! };
}

function receipt({ task, schedule, executions }: TodoDetail) {
  const last = executions[0];
  return {
    taskId: task.id, title: task.title, task: task.description, status: task.status, expectedVersion: task.version,
    sessionId: task.sourceSessionRef, enabled: schedule?.enabled, timeZone: schedule?.timeZone,
    botName: schedule?.target.botName, engine: schedule?.target.agentType,
    ...(schedule?.trigger.kind === "once" ? { at: new Date(schedule.trigger.at).toISOString() } : { cron: schedule?.trigger.expression }),
    nextFireAt: schedule?.nextFireAt ? new Date(schedule.nextFireAt).toISOString() : null,
    lastExecution: last && { status: last.status, result: last.error || last.summary, scheduledAt: last.scheduledAt,
      botName: last.target.botName, engine: last.target.agentType },
  };
}

type BotIdentity = Pick<PersonalAgentProfile, "name" | "conversationEngine">;

export function botExecutionIdentity(profile: BotIdentity) {
  return { botName: profile.name, agentType: profile.conversationEngine ?? DEFAULT_BOT_CONVERSATION_ENGINE };
}

/** Keep pending and paused plans current. Past occurrences retain their execution-time identity. */
export function refreshBotSchedules(botId: string, profile: BotIdentity) {
  const ownerId = anonymousPrincipal().userId;
  todoServices().uow.run(tx => {
    for (const schedule of tx.todo_execution_schedules.list(ownerId)) {
      if (schedule.target.botId !== botId) continue;
      const task = tx.todo_tasks.get(ownerId, schedule.taskId);
      if (!task || task.status === "completed" || task.status === "cancelled") continue;
      tx.todo_execution_schedules.put({ ...schedule, target: { ...schedule.target, ...botExecutionIdentity(profile) } });
    }
  });
}

/** Do not wake a deleted chat, including a main conversation reopened with the same ID. */
export function cancelBotSchedules(botId: string, sessionId?: string) {
  const ownerId = anonymousPrincipal().userId;
  const { uow, todos } = todoServices();
  uow.run(tx => {
    for (const schedule of tx.todo_execution_schedules.list(ownerId)) {
      if (schedule.target.botId !== botId) continue;
      const item = tx.todo_tasks.get(ownerId, schedule.taskId);
      if (!item || item.status === "completed" || item.status === "cancelled" ||
          (sessionId && item.sourceSessionRef !== sessionId)) continue;
      todos.execute({ type: "cancel", taskId: item.id, expectedVersion: item.version },
        { ownerId, botId, requestId: "bot:remove:" + item.id + ":" + item.version });
    }
  });
}

/** Identity comes from the host or the authenticated live backing thread, never model arguments. */
export function botSchedule(input: unknown, botId: string, sessionId: string, profile: BotIdentity) {
  const op = parseBotToolArguments(operation, input);
  const ownerId = anonymousPrincipal().userId;
  const { db, todos, uow, executions } = todoServices();
  return db.transaction(() => {
    const row = db.prepare("SELECT metadata FROM sessions WHERE id = ?").get(sessionId) as { metadata: string } | undefined;
    if (!row) throw new TodoError("NOT_FOUND", "Bot 会话不存在");
    const metadata = JSON.parse(row.metadata);
    if (metadata.delegatedByPersonalAgentSession) throw new TodoError("FORBIDDEN", "请在 Bot 自己的对话中管理定时任务");
    const runId = readCustomerAgentRunMarker(metadata)?.runId;
    const active = runId && executions.pending().find(e => e.sessionId === sessionId && e.runId === runId && e.target.botId === botId);
    if (op.action === "report") {
      if (!active || !runId) throw new TodoError("FORBIDDEN", "仅当前定时执行可报告结果");
      const report = executions.report(ownerId, active.id, runId, op.requestId ?? active.id, op.outcome, op.summary);
      return { taskId: active.taskId, outcome: report.outcome };
    }
    if (op.action === "list") {
      return uow.run(tx => {
        const schedules = tx.todo_execution_schedules.list(ownerId).filter(s => s.target.botId === botId);
        return { tasks: schedules.flatMap(schedule => {
          const item = tx.todo_tasks.get(ownerId, schedule.taskId);
          if (!item || item.status === "cancelled") return [];
          const { task: _description, ...summary } = receipt({ task: item, schedule, reminders: [], executions: [], links: [] });
          return [summary];
        }) };
      });
    }
    const current = op.action === "create" ? undefined : todos.get(op.taskId, ownerId);
    if (current && current.schedule?.target.botId !== botId) throw new TodoError("NOT_FOUND", "未找到此 Bot 的定时任务");
    if (op.action === "get") return receipt(current!);
    if (active) throw new TodoError("FORBIDDEN", "定时执行不能自行更改计划，请在用户对话中操作");
    const key = createHash("sha256").update(JSON.stringify([botId, sessionId, op.requestId])).digest("hex");
    const context = { ownerId, botId, sourceSessionRef: sessionId, requestId: "bot:" + key };
    if (op.action === "create") {
      const timeZone = op.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      return receipt(todos.execute({
        type: "create", kind: "scheduled", title: op.title, description: op.task, timeZone,
        executionSchedule: { trigger: trigger(op), timeZone, target: {
          ...botExecutionIdentity(profile), botId, cwd: join(getServerBaseDir(), ".agent-data", "personal-agent", botId), permissionMode: "default",
        } },
      }, context));
    }
    const { taskId, expectedVersion } = op;
    if (op.action === "delete") return receipt(todos.execute({ type: "cancel", taskId, expectedVersion }, context));
    if (op.action !== "update") {
      return receipt(todos.execute({ type: "schedule", taskId, expectedVersion, enabled: op.action === "resume" }, context));
    }
    const changedTime = !!(op.at || op.cron || op.timeZone);
    if (!changedTime && !op.title && !op.task) throw new TodoError("INVALID_ARGUMENT", "请提供要修改的内容或时间");
    // Text and time edits share one SQLite transaction. A bad trigger rolls both back.
    let detail = current!;
    if (op.title || op.task) {
      detail = todos.execute({ type: "update", taskId, expectedVersion,
        patch: { title: op.title, description: op.task } }, { ...context, requestId: context.requestId + ":text" });
    }
    if (changedTime) {
      detail = todos.execute({ type: "schedule", taskId,
        expectedVersion: op.title || op.task ? detail.task.version : expectedVersion,
        trigger: op.at || op.cron ? trigger(op) : undefined, timeZone: op.timeZone,
        enabled: !!detail.schedule?.enabled,
      }, context);
    }
    return receipt(detail);
  }).immediate();
}
