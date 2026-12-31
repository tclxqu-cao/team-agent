import { discussionReport, nativeReport, queueReport, requestId } from "./share-progress";
import type { TaskReport } from "@agent/collaboration";
import { LiveReply } from "./share-live";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentEvent, Message } from "@agent/core";
import { cloudModeEnabled, readCloudNodeAccount, requestWorkspaceDevices, resolveCloudNodeDataDir } from "@agent/cloud";
import type { CollaborationService, ShareCursor, ShareSyncRepository, SharedRooms, SyncResult } from "@agent/collaboration";
import { getServerBaseDir } from "../host/server-data-dir";
import { agentHost } from "../../app/api/agent-host";
import { loadEngineThreadHistory } from "../engine-switch/history";
import { assertCustomerEngineThreadRunnable } from "../engine-switch/state";
import { sessionQueueBroker } from "../native-runtime/hosted-ca-runtime";
import { getNativeRuntimeService, isNativeSessionId } from "../native-runtime/native-runtime-service";
import { customerAgentHistoryMessages } from "../sessions/session-history-source";
import { getCustomerGoalCoordinator } from "../sessions/customer-goal-service";
import { expectEcho, shareDelta, shareVersion } from "./share-delta";

const request = z.object({
  op: z.enum(["preview","publish","revoke","rotate","rotateCode","unlist","status"]),
  kind: z.enum(["discussion","session"]), id:z.string().min(1).max(400),
  validDays:z.number().optional(),maxJoins:z.number().optional(),
  snapshot:z.boolean().optional(), requireCode:z.boolean().optional(), digest:z.string().optional(),
});
type Target = Pick<z.infer<typeof request>,"kind"|"id">;
type Remote = { scope:string; origin:string; call:(body:object) => Promise<SyncResult|null> };
const digest = (...data:unknown[]) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const safeText = (s:string) => s
  .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,"[私钥已隐藏]")
  .replace(/\b(Bearer|password|access_token|api[_-]?key|secret|authorization|cookie)\s*["']?[\s:=]+["']?[^\s,;"]+/gi,"$1 [已隐藏]")
  .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]*/g,"[凭据已隐藏]").slice(0,30000);
export function projectSession(messages:Message[]) {
  const seen = new Map<string,number>();
  return messages.flatMap(m => {
    if (!["user","assistant"].includes(m.role) || m.name === "__mailbox__" || m.toolCallId ||
        m.presentation?.agentMessagePhase === "commentary" || !m.content?.trim()) return [];
    const text = safeText(m.content);
    const identity = m.presentation?.nativeMessageId || digest(m.role,text);
    const count = seen.get(identity) ?? 0;
    seen.set(identity,count+1);
    return [{id:digest(identity,count),author:m.role === "assistant" ? "Agent" : "分享者",text}];
  });
}

export class SharingWorker {
  private readonly discussions = new Map<string,{row:ShareCursor;remote:Remote}>();
  discussionReply(id:string,member:string) {
    const source=this.discussions.get(id);
    if (!source) return;
    const state=this.service.repository.getDiscussion(id);
    const group=state && this.service.repository.getGroup(state.groupId);
    if (!group || group.deletedAt) return;
    const author=group.members.find(m=>m.id===member)?.name;
    if (author) return this.reply(source.remote,source.row,author);
  }
  private readonly watching = new Map<string,()=>void>();
  private readonly wake = new Set<string>();
  private readonly busy = new Set<string>();
  private readonly waitingForAnswer = new Map<string,number>();
  private readonly trackAfter = new Map<string,number>();
  constructor(
    private readonly service: CollaborationService,
    private readonly shares: ShareSyncRepository,
    private readonly localRooms: () => { userId: string; rooms: Pick<SharedRooms, "host"> },
  ) {}
  private async remote(): Promise<Remote> {
    const socket = process.env.AGENTROAM_CLOUD_DEVICE_SOCKET;
    const origin = process.env.AGENTROAM_CLOUD_ACCOUNT_URL || "";
    if (socket && process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT) {
      return { scope:"workspace:"+process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT, origin,
        call:body => requestWorkspaceDevices(socket,"/sharing",body,AbortSignal.timeout(10000)) };
    }
    if (cloudModeEnabled()) {
      const { userId, rooms } = this.localRooms();
      return { scope:"workspace:"+userId, origin,
        call:async body => rooms.host({userId,node:"workspace",name:"分享者"},body) };
    }
    const account = await readCloudNodeAccount(resolveCloudNodeDataDir(getServerBaseDir()));
    if (!account) throw new Error("请先在当前电脑登录 AgentRoam 并登记设备");
    return { scope:digest(account.serverUrl,account.accountId,account.nodeId),origin:account.serverUrl,call:async body => {
      const res = await fetch(new URL("/api/cloud-auth/devices/self/sharing",account.serverUrl),{
        method:"POST",headers:{authorization:"Bearer "+account.token,"content-type":"application/json"},
        body:JSON.stringify(body),signal:AbortSignal.timeout(12000),redirect:"error",
      });
      if (!res.ok) throw new Error("分享服务器不可用，请检查版本和设备授权（"+res.status+"）");
      return (await res.json()).result;
    }};
  }
  private async project(t:Target) {
    if (t.kind === "discussion") {
      const d = this.service.discussion(t.id);
      const g = d.groupSnapshot ?? this.service.group(d.groupId);
      const current = this.service.group(d.groupId);
      const agents = g.members.filter(m => current.members.some(active => active.id === m.id)).map(({id,name}) => ({id,name}));
      const excluded = new Set(d.messages.filter(m => m.source?.kind === "channel").map(m => m.id));
      const privateTasks = new Set(d.tasks.filter(t => t.originMessageId && excluded.has(t.originMessageId)).map(t => t.id));
      return { title:safeText(g.name+" · "+d.title).slice(0,200), agents,
        partial:false, messages:d.messages.filter(m => !m.source && !privateTasks.has(m.taskId ?? "") && ["member","owner","user"].includes(m.kind) && m.content.trim())
          .map(m => ({id:digest(m.id),author:agents.find(a => a.id === m.memberId)?.name || "分享者", text:safeText(m.content)})) };
    }
    const query = {view:"core" as const, limit:100};
    const detail = await loadEngineThreadHistory(t.id,query) ?? (isNativeSessionId(t.id) ? await getNativeRuntimeService().get(t.id,query) : null);
    const session = detail ? null : await agentHost.getSessionStore().get(t.id);
    if (!detail && !session) throw new Error("会话不存在");
    const messages = detail?.messages ?? (session ? customerAgentHistoryMessages(session) : []);
    return { partial:!!detail?.history?.hasMore, title:safeText(detail?.title || session?.title || "共享会话").slice(0,200),
      agents:[{id:"original",name:detail?.agentType || "Agent"}], messages:projectSession(messages) };
  }
  private async preview(t:Target) {
    const data = await this.project(t);
    let bytes = 0;
    const messages = [];
    for (const m of data.messages.slice(-100).reverse()) {
      bytes += Buffer.byteLength(JSON.stringify(m));
      if (bytes > 1400000) break;
      messages.unshift(m);
    }
    const partial = data.partial || data.messages.length !== messages.length;
    const agents = partial ? [] : data.agents;
    return { ...data,messages,partial,agents,digest:digest(data.title,messages,agents) };
  }
  async command(raw:unknown) {
    const c = request.parse(raw);
    const source = digest(c.kind,c.id);
    if (c.op === "preview") return this.preview(c);
    const remote = await this.remote();
    const preview = c.op === "publish" ? await this.preview(c) : undefined;
    if (preview && preview.digest !== c.digest) throw new Error("会话有更新，请重新预览后分享");
    const result = await remote.call({op:c.op,source,validDays:c.validDays,maxJoins:c.maxJoins,requireCode:c.requireCode,snapshot:c.snapshot,...preview});
    if (!result) {
      this.shares.removeSource(remote.scope, source);
      return null;
    }
    if (preview) {
      this.shares.register({
        room: result.room, scope: remote.scope, source, kind: c.kind, id: c.id,
        sent: preview.messages.map(shareVersion), snapshot: result.snapshot,
      });
    }
    if (preview && !result.snapshot) this.requestSync(result.room);
    const {token,code,locked,snapshot,room,visible,expires,remaining} = result;
    return {origin:remote.origin,token,code,locked,snapshot,room,visible,expires,remaining};
  }
  private requestSync(room:string) {
    if (this.wake.has(room)) return;
    this.wake.add(room);
    setTimeout(()=>{
      if (!this.busy.has(room) && this.wake.delete(room)) void this.tick(room).catch(()=>{});
    },100).unref();
  }
  private reply(remote:Remote,row:ShareCursor,author:string) {
    const id=randomUUID();
    return new LiveReply(async text=>{
      if (!this.shares.has(row.room)) return;
      await remote.call({op:"live",room:row.room,source:row.source,live:{id,author,text:safeText(text)}});
    },()=>this.requestSync(row.room));
  }
  private watch(remote:Remote,row:ShareCursor) {
    if (row.kind!=="session" || this.watching.has(row.room)) return;
    let stop:(()=>void)|undefined, closed=false, reply:LiveReply|undefined, run:string|undefined;
    const close=()=>{
      if (closed) return;
      closed=true;
      this.watching.delete(row.room);
      stop?.();
      reply?.finish();
    };
    this.watching.set(row.room,close);
    const consume=(event:AgentEvent,runId?:string)=>{
      if (closed) return;
      if (run!==runId) { reply?.finish();reply=undefined;run=runId; }
      if (event.type==="text_chunk") reply??=this.reply(remote,row,"Agent");
      reply?.consume(event);
      if (event.type==="done"||event.type==="turn_aborted"||event.type==="error") {
        if (!reply) this.requestSync(row.room);
        reply=undefined;
      }
    };
    void (async()=>{
      const broker=await sessionQueueBroker(row.id);
      if (closed) return;
      if (broker) {
        const service=getNativeRuntimeService();
        const cursor=await service.snapshot(broker.id,Number.MAX_SAFE_INTEGER);
        if (closed) return;
        stop=await service.subscribe(broker.id,cursor.snapshotRevision,
          update=>consume(update.event,update.runId),{afterRunId:cursor.runId,onDisconnect:close});
      } else {
        stop=agentHost.subscribe(row.id,event=>consume(event),agentHost.getLatestEventId(row.id));
      }
      if (closed) stop();
    })().catch(close);
  }
  async tick(only?:string) {
    const rows = this.shares.active();
    this.discussions.clear();
    for (const [id,since] of this.waitingForAnswer) if (Date.now()-since>60_000) this.waitingForAnswer.delete(id);
    for (const room of this.trackAfter.keys()) if (!rows.some(r=>r.room===room)) this.trackAfter.delete(room);
    for (const [room,stop] of this.watching) if (!rows.some(r=>r.room===room)) stop();
    if (!rows.length) return;
    const remote = await this.remote();
    for (const row of rows) {
      if (row.scope !== remote.scope) { this.watching.get(row.room)?.(); continue; }
      if (row.kind==="discussion") this.discussions.set(row.id,{row,remote});
      if (only && row.room!==only) continue;
      this.watch(remote,row);
      if (this.busy.has(row.room)) { if (only) this.wake.add(row.room); continue; }
      this.busy.add(row.room);
      try { await this.sync(remote,row); }
      catch { /* Retry with the same cursor. Never log session data. */ }
      finally {
        this.busy.delete(row.room);
        if (this.wake.delete(row.room)) this.requestSync(row.room);
      }
    }
  }
  private async progress(row:ShareCursor, tracking:number[], messages:ReturnType<typeof projectSession>):Promise<TaskReport[]> {
    if (!tracking.length) return [];
    if (row.kind === "discussion") {
      const state = this.service.discussion(row.id);
      return tracking.flatMap(seq => discussionReport(seq,row.room,state,id=>digest(id)) ?? []);
    }
    const broker = await sessionQueueBroker(row.id);
    if (!broker) {
      const state = await getCustomerGoalCoordinator().get(row.id,false);
      const items = [state.active,...state.queued,...state.history];
      return tracking.flatMap(seq => queueReport(seq,items.find(item=>item?.sourceMessageId===requestId(row.room,seq))) ?? []);
    }
    const published = (text:string,nativeId?:string) => {
      if (nativeId) {
        const id = digest(nativeId,0);
        if (messages.some(m=>m.author==="Agent" && m.id===id)) return id;
      }
      if (!text) return;
      const clean = safeText(text);
      const matches = messages.filter(m=>m.author==="Agent" && m.text===clean);
      return matches.length===1 ? matches[0].id : undefined;
    };
    const reports: TaskReport[] = [];
    for (const seq of tracking) {
      try {
        const snapshot = await getNativeRuntimeService().messageSnapshot(broker.id,requestId(row.room,seq));
        const report = nativeReport(seq,snapshot,published);
        if (report) reports.push(report);
      } catch { /* Offline or older runtime. No receipt is not a task failure. */ }
    }
    return reports;
  }
  private async sync(remote:Remote,row:ShareCursor) {
    if (row.kind === "discussion") {
      const state = this.service.repository.getDiscussion(row.id);
      if (!state || this.service.repository.getGroup(state.groupId)?.deletedAt) {
        await remote.call({op:"revoke",source:row.source,room:row.room});
        this.shares.remove(row.room);
        return;
      }
    }
    const data = await this.preview(row);
    const { changed, checkpoint } = shareDelta(data.messages, row.sent);
    const body = { op:"sync", room:row.room,source:row.source,agents:data.agents,after:row.cursor };
    const result = await remote.call({...body,messages:changed,trackAfter:this.trackAfter.get(row.room) ?? 0});
    if (!result) { this.shares.remove(row.room); return; }
    if (!this.shares.has(row.room)) return;
    for (const m of result.incoming) {
      if (row.kind === "discussion") this.service.receive(row.id,{
        id:"share:"+row.room+":"+m.seq,kind:"user",content:m.text,createdAt:new Date(m.created).toISOString(),
        source:{kind:"shared",label:"共享讨论",author:m.author,authorId:m.userId},
      });
      row.cursor = m.seq;
    }
    const ack = [];
    for (const job of result.jobs) {
      const member = data.agents.find(a => "a:"+a.id === job.target);
      const id = requestId(row.room,job.seq);
      try {
        if (!member) throw new Error("执行成员已移除");
        if (row.kind === "discussion") {
          this.service.receive(row.id,{id,kind:"user",content:job.text,createdAt:new Date().toISOString(),
            source:{kind:"shared",label:"已授权执行 · "+member.name,author:job.author,authorId:job.userId}},[member.id]);
        } else {
          const broker = await sessionQueueBroker(row.id);
          if (broker?.id !== row.id) assertCustomerEngineThreadRunnable(row.id);
          if (broker) await getNativeRuntimeService().enqueueMessage(broker.id,{sourceMessageId:id,content:job.text},"web");
          else await getCustomerGoalCoordinator().enqueueMessage(row.id,job.text,id);
          expectEcho(checkpoint, job.seq, safeText(job.text));
        }
        ack.push({seq:job.seq,status:"queued"});
      } catch { ack.push({seq:job.seq,status:"failed"}); }
    }
    this.shares.checkpoint(row.room, row.cursor, checkpoint);
    if (ack.length) await remote.call({...body,after:row.cursor,ack});
    const tracking = result.tracking ?? [];
    this.trackAfter.set(row.room,tracking.length===12 ? tracking.at(-1)! : 0);
    const reports = (await this.progress(row,tracking,data.messages)).filter(report=>{
      // A completion can race the public-history commit. Retry that projection
      // briefly, without sharing raw engine text or delaying other receipts.
      const id = requestId(row.room,report.seq);
      const missing = report.resultId ? !data.messages.some(m=>m.id===report.resultId) : row.kind==="session";
      if (report.status==="completed" && missing) {
        const since = this.waitingForAnswer.get(id) ?? Date.now();
        this.waitingForAnswer.set(id,since);
        if (Date.now()-since<8000) return false;
      }
      this.waitingForAnswer.delete(id);
      return true;
    });
    if (reports.length && this.shares.has(row.room)) await remote.call({...body,after:row.cursor,reports});
  }
}
