import { z } from "zod";
import type { Chat, Member, Room } from "./ports";

const seq = z.number().int().positive().safe();
const count = z.number().int().min(0).max(10000);
const note = z.string().trim().min(1).max(2000);
const options = z.array(z.string().trim().min(1).max(160)).min(2).max(6)
  .refine(items => new Set(items).size === items.length);
export const taskSpec = z.object({ title: z.string().trim().min(1).max(120) });
export const taskCommand = z.object({
  op: z.literal("task"), seq, version: seq,
  change: z.discriminatedUnion("action", [
    z.object({ action: z.literal("progress"), note, done: count, total: count.min(1) }),
    z.object({ action: z.literal("finish"), note }),
    z.object({ action: z.literal("offer"), note, options }),
    z.object({ action: z.literal("choose"), index: count }),
    z.object({ action: z.literal("cancel"), note }),
  ]),
});

// Device reports contain counters and a reference to an already published message only.
// Never expose runtime events, tool outputs, private questions or device file paths here.
export const taskReport = z.object({
  seq, status: z.enum(["running","input","completed","failed","cancelled","interrupted"]),
  done: count.optional(), total: count.min(1).optional(), resultId: z.string().min(1).max(512).optional(),
}).refine(r => r.done === undefined ? r.total === undefined : r.total !== undefined && r.done <= r.total);
export type TaskReport = z.infer<typeof taskReport>;
export type SharedTaskStatus = TaskReport["status"] | "pending" | "waiting" | "approved" | "queued" | "rejected" | "choice";
export type SharedTask = {
  seq: number; reply: number; version: number; created: number; updated: number;
  from: string; author: string; target: string; executor: string; title: string;
  status: SharedTaskStatus; done?: number; total?: number; summary: string;
  decision?: "approved" | "rejected";
  result?: string; resultSeq?: number; options?: string[]; selected?: number;
};
export type TaskEvent = {
  id: number; seq: number; actor: string; name: string; status: SharedTaskStatus;
  note: string; created: number;
};
export interface TaskRepository {
  latest(room: string): number;
  changes(room: string, after: number): SharedTask[];
  get(room: string, seq: number): SharedTask | undefined;
  events(room: string, seq: number, before: number): TaskEvent[];
  tracking(room: string, after: number): number[];
  pendingFor(room: string, member: string): SharedTask[];
  published(room: string, mid: string): Pick<Chat,"seq"|"text"> | undefined;
  record(room: string, task: SharedTask, actor: Member): void;
}

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }); };
const device = { id:"", name:"执行设备" };
const dispatchLabels = {
  approved:"已批准本次调用，等待设备接收", rejected:"已拒绝本次调用",
  queued:"已交给 Agent，等待执行回执", failed:"派发失败",
};
const runLabels = {
  running:"开始执行", input:"等待分享者在原会话中处理", completed:"执行完成",
  failed:"执行失败", cancelled:"执行已取消", interrupted:"执行中断",
};

/** Every call that mutates the board runs inside the enclosing room write transaction. */
export class RoomTasks {
  constructor(private readonly store: TaskRepository) {}

  create(room: string, m: Chat, executor: string, title?: string) {
    const status = m.status === "waiting" ? "waiting" : m.status === "approved" ? "approved" : "pending";
    const summary = status === "waiting" ? "发起任务，等待分享者批准" :
      status === "approved" ? "发起任务，等待设备接收" : "发起任务，等待接手";
    this.store.record(room, {
      seq:m.seq, reply:m.reply, version:0, created:m.created, updated:m.created,
      from:m.userId, author:m.author, target:m.target, executor, title:title || m.text.slice(0,120),
      status, summary,
    }, { id:m.userId, name:m.author });
  }

  dispatch(room: string, seq: number, status: keyof typeof dispatchLabels, actor: Member = device) {
    const task = this.store.get(room,seq);
    const expected = status === "approved" || status === "rejected" ? "waiting" : "approved";
    if (!task || task.status !== expected) return;
    // Keep the owner's decision visible after dispatch advances the task.
    const decision = status === "approved" || status === "rejected" ? status : task.decision;
    this.store.record(room,{ ...task, status, decision, summary:dispatchLabels[status] },actor);
  }

  remove(room: string, id: string, owner: Member) {
    for (const task of this.store.pendingFor(room,id)) {
      const agent = task.target.startsWith("a:");
      this.store.record(room,{ ...task, status:agent ? "rejected" : "cancelled",
        summary:agent ? "发起人已移出，撤销未派发的请求" : "执行人已移出，取消任务" },owner);
    }
  }

  report(room: string, report: TaskReport): boolean {
    const t = this.store.get(room,report.seq);
    if (!t || !t.target.startsWith("a:") || !["queued","running","input"].includes(t.status)) return false;
    const { status, done, total } = report;
    if (status === t.status && (total === undefined || t.done === done && t.total === total)) return false;
    const next: SharedTask = { ...t, status, summary:runLabels[status] };
    if (total !== undefined) {
      next.done = done;
      next.total = total;
      next.summary = (t.status === status ? "更新进度" : next.summary) + " · " + done + "/" + total + " 步";
    }
    if (status === "completed" && report.resultId) {
      const message = this.store.published(room,report.resultId);
      if (message && message.seq > t.seq) {
        next.resultSeq = message.seq;
        // Only treat a deliberately formatted block in the public final answer as a ballot.
        const block = /(?:^|\n)```task-choice\r?\n([\s\S]*?)\r?\n```(?:\r?\n|$)/.exec(message.text);
        const choices = block && options.safeParse(block[1].split(/\r?\n/));
        if (choices?.success) {
          next.options = choices.data;
          next.status = "choice";
          next.summary = "已提交方案，等待确认";
        }
      }
    }
    this.store.record(room,next,{ id:t.target, name:t.executor });
    return true;
  }

  update(room: Room, user: Member, c: z.infer<typeof taskCommand>) {
    const t = this.store.get(room.id,c.seq);
    if (!t) return fail(404,"任务不存在");
    if (t.version !== c.version) return fail(409,"任务已更新，请查看最新进展");
    const canDecide = user.id === room.owner || user.id === t.from;
    const canExecute = t.target === "m:"+user.id;
    const manual = t.status === "pending" || t.status === "running" && t.target.startsWith("m:");
    const action = c.change;
    const save = (fields: Partial<SharedTask> & Pick<SharedTask,"status"|"summary">) =>
      this.store.record(room.id,{ ...t,...fields },user);
    switch (action.action) {
      case "progress":
        if (!manual || !canExecute) return fail(403,"仅当前执行人可更新进度");
        if (action.done > action.total) return fail(400,"已完成步数超过总步数");
        return save({ status:"running", done:action.done, total:action.total,
          summary:action.note+" · "+action.done+"/"+action.total+" 步" });
      case "finish":
        if (!manual || !canExecute) return fail(403,"仅当前执行人可提交结果");
        return save({ status:"completed", done:t.total, summary:"提交结果 · "+action.note, result:action.note });
      case "offer":
        if (!(manual && canExecute || t.status === "completed" && !t.options && (canDecide || canExecute)))
          return fail(403,"当前不能提交方案");
        return save({ status:"choice", summary:action.note, options:action.options });
      case "choose":
        if (t.status !== "choice" || !canDecide) return fail(403,"请发起人或分享者确认");
        if (!t.options?.[action.index]) return fail(400,"选项无效");
        return save({ status:"completed", selected:action.index, done:t.total, summary:"已选 · "+t.options[action.index] });
      case "cancel":
        if (!canDecide || !manual && t.status !== "choice") return fail(403,"当前不能取消");
        return save({ status:"cancelled", summary:"取消任务 · "+action.note });
    }
  }
}
