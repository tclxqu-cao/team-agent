import { randomBytes, randomUUID } from "node:crypto";
import type { Chat, Host, Member, SharedRoomRepository } from "./ports";
import { RoomTasks, taskCommand, taskReport, taskSpec } from "./tasks";
export type { TaskReport, SharedTask, TaskEvent } from "./tasks";
import { z } from "zod";

const key = z.string().min(1).max(512);
const entry = z.object({ id: key, author: key, text: z.string().min(1).max(30000) });
const hostRequest = z.object({
  op: z.enum(["publish","live","sync","revoke","rotate","rotateCode","unlist","status"]),
  source: key,
  live: z.object({ id:key, author:key, text:z.string().max(30000) }).optional(),
  room: key.optional(),
  title: key.optional(),
  snapshot: z.boolean().optional(),
  requireCode: z.boolean().optional(),
  validDays: z.number().int().min(0).max(365).default(0),
  maxJoins: z.number().int().min(0).max(10000).default(0),
  agents: z.array(z.object({ id:key, name:key })).max(20).optional(),
  messages: z.array(entry).max(200).default([]),
  after: z.number().int().nonnegative().default(0),
  trackAfter: z.number().int().safe().nonnegative().optional(),
  reports: z.array(taskReport).max(24).default([]),
  ack: z.array(z.object({ seq:z.number().int().positive(), status:z.enum(["queued","failed"]) })).max(100).default([]),
});
const memberRequest = z.discriminatedUnion("op", [
  taskCommand,
  z.object({ op:z.literal("join"), code:z.string().max(64).optional() }),
  z.object({ op:z.literal("send"), id:key, text:z.string().trim().min(1).max(10000), target:key.optional(), task:taskSpec.optional(), reply:z.number().int().positive().optional() }),
  z.object({ op:z.literal("decide"), seq:z.number().int().positive(), allow:z.boolean() }),
  z.object({ op:z.literal("remove"), userId:key }),
]);
export type SyncResult = {
  room:string; token:string; code:string; locked:boolean; snapshot:boolean;
  tracking?:number[]; incoming:Chat[]; jobs:Chat[]; visible:boolean; expires:number; remaining:number|null;
};
const fail = (status:number, message:string):never => { throw Object.assign(new Error(message), {status}); };
const token = () => randomBytes(24).toString("base64url");
const code = () => randomBytes(8).toString("hex").toUpperCase();

type LiveReply = NonNullable<z.infer<typeof hostRequest>["live"]>;
export class SharedRooms {
  private readonly observers = new Map<string, Set<(event?: LiveReply) => void>>();
  // Access is checked again by the gateway immediately before every delivery.
  watch(key:string, user:string | undefined, notify:(event?: LiveReply) => void) {
    const { r } = this.access(key,user);
    if (r.snapshot) return () => {};
    const listeners = this.observers.get(r.id) ?? new Set();
    this.observers.set(r.id, listeners);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) this.observers.delete(r.id);
    };
  }
  private notify(room:string, live?:LiveReply) {
    for (const send of this.observers.get(room) ?? []) {
      try { send(live); } catch { /* A broken reader cannot fail a committed write. */ }
    }
  }
  private readonly board: RoomTasks;
  constructor(private readonly store: SharedRoomRepository) {
    this.board = new RoomTasks(store.tasks);
  }
  private limits(id:string) {
    const value = this.store.limits(id);
    return {visible:!value || !!value.visible && (!value.expires || value.expires>Date.now()),
      expires:value?.expires ?? 0, remaining:value?.capacity ? Math.max(0,value.capacity-value.used) : null};
  }
  host(host:Host, raw:unknown):SyncResult | null {
    const input = hostRequest.safeParse(raw);
    if (!input.success) return fail(400,"分享请求格式错误");
    const c = input.data;
    if (c.op === "live") {
      const r = this.store.current(host.userId,host.node,c.source);
      if (r && !r.snapshot && r.id === c.room && c.live) this.notify(r.id,c.live);
      return null;
    }
    let changed: string | undefined;
    const result = this.store.transaction(() => {
      const current = () => this.store.current(host.userId, host.node, c.source);
      let r = current();
      const creating = !r && c.op === "publish";
      if (!r && c.op === "publish") {
        const id = randomUUID();
        const now = Date.now();
        this.store.create({
          id, owner: host.userId, node: host.node, source: c.source, token: token(), code: code(),
          locked: !!c.requireCode, title: c.title ?? "共享会话", agents: c.snapshot ? [] : c.agents ?? [],
          snapshot: !!c.snapshot, updated: now,
        }, host.name, c.validDays, c.validDays ? now + c.validDays * 86400000 : 0, c.maxJoins);
        r = current();
      }
      if (!r || (c.room && c.room !== r.id)) return null;
      const room = r.id;
      if (c.op !== "status" && (c.op !== "sync" || c.messages.length || c.ack.length ||
          JSON.stringify(r.agents) !== JSON.stringify(c.agents ?? []))) changed = room;
      if (c.op === "revoke") {
        this.store.revoke(room);
        return null;
      }
      if (c.op === "unlist") {
        this.store.unlist(room);
      }
      if (c.op === "rotateCode") {
        this.store.rotateCode(room, code());
        r = current()!;
      }
      if (c.op === "rotate") {
        this.store.rotateLink(room, token(), code(), Date.now());
        r = current()!;
      }
      const sync = c.op === "sync" || c.op === "publish";
      if (sync && (!r.snapshot || creating)) {
        this.store.syncMessages(room, c.messages, r.snapshot ? [] : c.agents ?? [], Date.now());
        for (const a of c.ack) {
          this.store.acknowledge(room, a.seq, a.status);
          this.board.dispatch(room,a.seq,a.status);
        }
        if (c.op === "sync" && c.room === room && !r.snapshot) {
          for (const report of c.reports) if (this.board.report(room,report)) changed = room;
        }
      }
      const incoming = this.store.incoming(room, c.after);
      const jobs = this.store.approvedJobs(room);
      const tracking = c.op === "sync" && !r.snapshot && c.room === room && c.trackAfter !== undefined
        ? this.store.tasks.tracking(room,c.trackAfter) : undefined;
      return { ...this.limits(room),room,tracking,token:r.token,code:r.code,locked:!!r.locked,snapshot:!!r.snapshot,incoming,jobs };
    });
    if (changed) this.notify(changed);
    return result;
  }
  list(user:string) {
    return this.store.list(user);
  }
  resolve(code:string) {
    const r = this.store.byCode(code.trim().toUpperCase());
    return r && this.limits(r.id).visible ? r.token : fail(404,"邀请码无效或已撤销");
  }
  private access(key:string,user?:string) {
    const r = this.store.active(key);
    if (!r || r.token === key && !this.limits(r.id).visible) return fail(404,"分享已失效");
    const row = user && this.store.membership(r.id, user);
    if (row && row.removed) return fail(403,"已被移出群聊");
    if (r.token !== key && !row) return fail(403,"请通过分享链接加入");
    return { r,joined:!!row };
  }
  checkAccess(key:string,user?:string) { this.access(key,user); }
  // Board reads require membership even when anyone with the link can preview messages.
  tasks(key:string, user:string | undefined, after:number, seq?:number, before=Number.MAX_SAFE_INTEGER) {
    const { r,joined } = this.access(key,user);
    if (!joined || r.snapshot) return fail(403,"仅群成员可查看任务");
    if (seq !== undefined) {
      const task = this.store.tasks.get(r.id,seq);
      if (!task) return fail(404,"任务不存在");
      return { task, events:this.store.tasks.events(r.id,seq,before) };
    }
    return { tasks:this.store.tasks.changes(r.id,after) };
  }
  read(key:string,user?:string,after=0) {
    const { r,joined } = this.access(key,user);
    const messages = this.store.timeline(r.id, after);
    const updates = after ? this.store.updates(r.id, after) : [];
    const members = joined ? this.store.members(r.id) : [];
    return { taskVersion:joined && !r.snapshot ? this.store.tasks.latest(r.id) : undefined,
      title:r.title,loggedIn:!!user,joined,admin:user===r.owner,locked:!!r.locked,snapshot:!!r.snapshot,updated:r.updated,
      room:joined ? r.id : undefined,me:joined ? user : undefined,members,agents:joined ? r.agents : [],updates,
      messages:messages.map(({ userId,target,...m }) => ({ ...m,...(joined ? { userId,target } : {}) })) };
  }
  write(key:string,user:Member,raw:unknown) {
    const parsed = memberRequest.safeParse(raw);
    if (!parsed.success) return fail(400,"无效操作");
    const c = parsed.data;
    let room: string;
    this.store.transaction(() => {
      const { r,joined } = this.access(key,user.id);
      room = r.id;
      if (r.snapshot) return fail(403,"快照仅供阅读");
      if (c.op === "join") {
        if (joined) return;
        if (r.locked && c.code?.trim().toUpperCase() !== r.code) return fail(403,"请输入有效的群邀请码");
        if (this.limits(r.id).remaining === 0) return fail(403,"当前分享的加入人数已达上限");
        this.store.join(r.id, user);
        return;
      }
      if (!joined) return fail(403,"请先加入群聊");
      if (c.op === "task") return this.board.update(r,user,c);
      if (c.op === "send") {
        const agent = r.agents.find(a => "a:"+a.id === c.target);
        const member = c.target?.startsWith("m:") && this.store.isMember(r.id, c.target.slice(2));
        if ((c.task || c.target) && !agent && !member) return fail(400,"只能提及本讨论中的成员");
        if (c.reply && !this.store.hasMessage(r.id, c.reply)) return fail(400,"引用的消息不可用");
        const message = {
          id: c.id, userId: user.id, author: user.name, text: c.text, target: c.target ?? "",
          status: agent ? user.id === r.owner ? "approved" : "waiting" : "", reply: c.reply ?? 0, created: Date.now(),
        };
        const seq = this.store.append(r.id, message);
        if (seq && (agent || c.task)) {
          const executor = agent?.name ?? this.store.members(r.id).find(m=>"m:"+m.id===c.target)?.name;
          if (!executor) return fail(400,"执行人不存在");
          this.board.create(r.id,{...message,seq},executor,c.task?.title);
        }
        return;
      }
      if (user.id !== r.owner) return fail(403,"仅限分享者管理");
      if (c.op === "remove") {
        if (c.userId === r.owner) return fail(400,"无法移除分享者");
        this.store.removeMember(r.id, c.userId);
        this.store.rejectPending(r.id, c.userId);
        this.board.remove(r.id,c.userId,user);
      } else {
        const status = c.allow ? "approved" : "rejected";
        this.store.decide(r.id,c.seq,status);
        this.board.dispatch(r.id,c.seq,status,user);
      }
    });
    this.notify(room!);
  }
}
