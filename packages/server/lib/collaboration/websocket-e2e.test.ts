import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { CollaborationDiscussionState, CollaborationExecution } from "@agent/collaboration";
import type { ChannelEvent, Delivery } from "@agent/channel-protocol";
import { WebSocketProvider } from "@agent/channels";
import { createAdapter } from "../../../capabilities/channels/providers/examples/http-adapter.mjs";

const runtime = vi.hoisted(() => ({ calls: [] as CollaborationExecution[] }));
vi.mock("./runtime", () => ({
  ServerCollaborationRuntime: class {
    async prepareWorkspace(group: { cwd: string }) { return {cwd:group.cwd,isolated:false}; }
    async createSession() { return randomUUID(); }
    async execute(input: CollaborationExecution) { runtime.calls.push(input); return {text:"已核验"}; }
    async abort() {}
  },
}));

const root = mkdtempSync(join(tmpdir(),"ar-socket-e2e-"));
const cwd = join(root,"project");
mkdirSync(cwd);
vi.stubEnv("AGENT_DATA_DIR",root);
vi.stubEnv("AGENT_WEB_ROOTS",root);
const route = await import("../../app/api/collaboration/route");
const { channelBridge } = await import("./service");
const servers: Server[] = [];
const sockets: WebSocket[] = [];
let base: string;
async function listen(server: Server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  return "127.0.0.1:"+address.port;
}
beforeAll(async () => {
  // Send real HTTP requests to the production Next route handler, isolated from any running gateway.
  const address = await listen(createServer(async (req,res) => {
    if (req.method === "GET") {
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      const result = await route.GET(new Request(base+req.url,{signal:controller.signal}));
      res.writeHead(result.status, Object.fromEntries(result.headers));
      if (result.body) {
        const stream = Readable.fromWeb(result.body);
        res.on("close", () => stream.destroy());
        stream.pipe(res);
      } else res.end();
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const response = await route.POST(new Request(base+req.url,{method:"POST",body:Buffer.concat(parts)}));
    res.writeHead(response.status,{"content-type":"application/json"}).end(await response.text());
  }));
  base = "http://"+address;
});
afterAll(async () => {
  channelBridge().close();
  for (const socket of sockets) socket.terminate();
  await Promise.all(servers.map(server=>new Promise<void>(resolve=>{
    server.close(()=>resolve()); server.closeAllConnections();
  })));
  vi.unstubAllEnvs();
  rmSync(root,{recursive:true,force:true});
});

async function api(body:object) {
  const response=await fetch(base+"/api/collaboration",{method:"POST",body:JSON.stringify(body)});
  const result=await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
const channel=(input:object)=>api({action:"channel",input});
const until = (fn:()=>void|Promise<void>) => vi.waitFor(fn,{timeout:8500,interval:30});
const inbound=(id:string,extra:Partial<ChannelEvent>={}):ChannelEvent=>({
  id,destination:"same",author:{id:"staff",name:"小林"},text:"核对订单",at:new Date().toISOString(),...extra,
});

async function adapter(name:string) {
  const pluginToken=randomUUID(), sourceToken=randomUUID();
  const server=createAdapter({filename:join(root,name+".sqlite"),name,pluginToken,sourceToken,
    destinations:[{id:"same",name:name+"群",kind:"group"},{id:"other",name:"其他群",kind:"group"}]});
  const sessions=new Set<Socket>();
  let httpRequests=0;
  server.on("request",()=>httpRequests++);
  server.on("upgrade",(req,socket)=>{
    if (req.url!=="/v1/ws" || req.headers.authorization!=="Bearer "+pluginToken) return;
    sessions.add(socket);
    socket.once("close",()=>sessions.delete(socket));
  });
  const host=await listen(server);
  const endpoint="ws://"+host+"/v1/ws";
  const source=new WebSocket("ws://"+host+"/source/ws",{headers:{Authorization:"Bearer "+sourceToken}});
  sockets.push(source);
  const deliveries:Delivery[]=[];
  const requests=new Map<string,(value:unknown)=>void>();
  source.on("message",raw=>{
    const frame=JSON.parse(raw.toString());
    if(frame.type==="delivery") deliveries.push(frame.delivery);
    else { requests.get(frame.id)?.(frame); requests.delete(frame.id); }
  });
  await once(source,"open");
  async function rpc(op:string,body:unknown) {
    const id=randomUUID();
    const received=new Promise(resolve=>requests.set(id,resolve));
    source.send(JSON.stringify({type:"request",id,op,body}));
    expect(await received).toMatchObject({type:"response"});
  }
  const {id}=await channel({op:"connect",provider:"websocket",endpoint,token:pluginToken,name});
  return { id, sessions, deliveries, endpoint, pluginToken, sourceToken, requests:()=>httpRequests,
    event:(event:ChannelEvent)=>rpc("events",event), receipt:(deliveryId:string)=>rpc("receipts",{deliveryId,status:"delivered",remoteId:"r-"+deliveryId}),
  };
}

it("routes two external WebSocket systems through the discussion, including ACKs, offline replay, @ authorization and unlink",async()=>{
  const a=await adapter("客服"), b=await adapter("研发");
  await expect(channel({op:"connect",endpoint:a.endpoint,token:a.sourceToken,name:"错误凭据"})).rejects.toThrow();
  expect(()=>new WebSocketProvider("ws://example.org/v1/ws","")).toThrow("加密");
  expect((await channel({op:"directory",connection:a.id,query:"客服"})).items).toEqual([{id:"same",name:"客服群",kind:"group"}]);
  const group=await api({action:"createGroup",group:{name:"协作群",cwd,ownerId:"",members:[{id:"dev",name:"开发",agentType:"codex",role:""}],maxParallel:1}});
  const room=(await api({action:"createDiscussion",groupId:group.id})).id;
  const read=():Promise<CollaborationDiscussionState>=>api({action:"discussion",discussionId:room});
  const list=()=>channel({op:"list",room});
  const links=[{connection:a.id,name:"客服群",destination:"same",direction:"sync",trusted:["staff"]},
    {connection:b.id,name:"研发群",destination:"same",direction:"sync",mentionsOnly:true},
    {connection:a.id,name:"其他群",destination:"other",direction:"reply"}];
  await a.event(inbound("before"));
  const bound=await channel({op:"bind",room,links});
  expect(bound.links.every(l=>l.updated && !l.error)).toBe(true);
  for(const t of [a,b]) {
    expect(t.sessions.size).toBe(1);
    expect(JSON.stringify(bound)).not.toContain(t.pluginToken);
  }
  expect((await read()).messages).toHaveLength(0);
  const feed = base+"/api/collaboration?discussionId=";
  expect((await fetch(feed+"missing")).status).toBe(404);
  const changes = await fetch(feed+room);
  expect(changes.headers.get("content-type")).toContain("text/event-stream");
  const reader = changes.body!.getReader();
  // A transport chunk can contain multiple SSE frames or only part of one.
  const decoder = new TextDecoder();
  let buffered = "";
  const nextChange = async () => {
    while (!buffered.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Discussion event stream ended unexpectedly");
      buffered += decoder.decode(value, { stream: true });
    }
    const end = buffered.indexOf("\n\n") + 2;
    const frame = buffered.slice(0, end);
    buffered = buffered.slice(end);
    return frame;
  };
  expect(await nextChange()).toBe(": connected\n\n");
  await b.event(inbound("muted"));
  const started=performance.now();
  await a.event(inbound("source",{threadId:"order"}));
  await until(()=>expect(b.deliveries).toHaveLength(1));
  const elapsed=performance.now()-started;
  expect(await nextChange()).toBe("data: changed\n\n");
  const first=(await read()).messages[0];
  expect(first.source).toMatchObject({author:"小林",label:"客服 · 客服群",remoteId:"source"});
  expect(b.deliveries[0]).toMatchObject({destination:"same",text:"[客服 · 客服群] 小林：核对订单"});
  expect(a.deliveries).toHaveLength(0);
  await b.receipt(b.deliveries[0].deliveryId);
  expect(await nextChange()).toBe("data: changed\n\n");
  await reader.cancel();
  await until(async()=>expect((await list()).deliveries[0].state).toBe("delivered"));
  await b.event(inbound("echo",{deliveryId:b.deliveries[0].deliveryId,mentionsSelf:true}));
  await a.event(inbound("source"));
  const reply={op:"deliver",room,messageId:randomUUID(),reply:first.id,links:[first.source!.bindingId],text:"正在排查"};
  await channel(reply);
  await channel(reply);
  expect(a.deliveries).toHaveLength(1);
  expect(a.deliveries[0]).toMatchObject({text:"正在排查",replyTo:"source",threadId:"order",destination:"same"});
  await a.receipt(a.deliveries[0].deliveryId);
  await until(async()=>expect((await list()).deliveries.every(d=>d.state==="delivered")).toBe(true));
  expect((await read()).messages).toHaveLength(2);

  await b.event(inbound("source",{mentionsSelf:true,text:"请补充信息"}));
  await until(()=>expect(a.deliveries).toHaveLength(2));
  expect(a.deliveries[1].text).toContain("请补充信息");
  await a.event(inbound("not-trusted",{author:{name:"访客",id:"guest"},targets:["dev"]}));
  await a.event(inbound("history",{history:true,targets:["dev"]}));
  await a.event(inbound("bot",{author:{id:"staff",name:"机器人",bot:true},targets:["dev"]}));
  await a.event(inbound("command",{targets:["dev"],text:"@开发 检查状态"}));
  await until(async()=>expect((await read()).tasks[0]?.status).toBe("completed"));
  expect(runtime.calls.map(c=>c.member.id)).toEqual(["dev"]);

  // Drop the physical connection. No manual bridge tick or HTTP event fetch is allowed.
  for(const socket of a.sessions) socket.destroy();
  await until(async()=>expect((await list()).accounts.find(x=>x.id===a.id).connected).toBe(false));
  const dropped=performance.now();
  await channel({...reply,messageId:randomUUID(),text:"离线排队"});
  expect((await list()).deliveries[0].state).toBe("pending");
  for(let i=0;i<26;i++) await a.event(inbound("gap-"+i,{destination:"other"}));
  await until(async()=>expect((await read()).messages.filter(m=>m.source?.remoteId?.startsWith("gap-"))).toHaveLength(26));
  const recovered=performance.now()-dropped;
  await until(()=>expect(a.deliveries.filter(d=>d.text==="离线排队")).toHaveLength(1));
  expect(a.sessions.size).toBe(1);
  expect((await read()).messages.filter(m=>m.source?.remoteId==="command")).toHaveLength(1);
  expect(runtime.calls).toHaveLength(1);
  await channel({op:"bind",room,links:[{...links[0],direction:"reply",trusted:[]}]});
  await a.event(inbound("unbound",{destination:"other"}));
  await a.event(inbound("revoked",{targets:["dev"]}));
  await until(async()=>expect((await read()).messages.at(-1)?.source?.remoteId).toBe("revoked"));
  expect((await read()).messages.some(m=>m.source?.remoteId==="unbound")).toBe(false);
  expect((await read()).tasks).toHaveLength(1);
  await until(()=>expect(b.sessions.size).toBe(0));
  const originalSocket = [...a.sessions][0];
  await channel({op:"bind",room,links:[links[0],{...links[2],destination:"missing"}]});
  expect((await list()).links.find(l=>l.destination==="missing").error).toBeTruthy();
  await a.event(inbound("still-alive"));
  await until(async()=>expect((await read()).messages.at(-1)?.source?.remoteId).toBe("still-alive"));
  expect(a.sessions.has(originalSocket)).toBe(true);
  expect(a.requests()+b.requests()).toBe(0);
  await api({action:"deleteGroup",groupId:group.id});
  await until(()=>expect(a.sessions.size).toBe(0));
  await channel({op:"disconnect",connection:a.id});
  await channel({op:"disconnect",connection:b.id});
  await until(()=>expect(a.sessions.size+b.sessions.size).toBe(0));
  console.info("WS E2E", {pushToPeerMs:Math.round(elapsed), reconnectAndReplay26Ms:Math.round(recovered), pluginHttpRequests:0});
},30000);

it("checks an ambiguous send by delivery ID after a disconnect without sending twice", async () => {
  const server = createServer();
  const wss = new WebSocketServer({server});
  const host = await listen(server);
  const endpoint = "ws://"+host+"/v1/ws";
  const sent:string[] = [], checked:string[] = [];
  let impersonator:WebSocket|undefined;
  wss.on("connection",(socket,req)=>{
    sockets.push(socket);
    if (req.headers.authorization==="Bearer second") impersonator=socket;
    socket.on("message",raw=>{
      const frame=JSON.parse(raw.toString());
      const response=(result:unknown)=>socket.send(JSON.stringify({type:"response",id:frame.id,result}));
      if (frame.op==="manifest") return response({version:1,name:"测试渠道",send:true,receive:"none",echoIds:true,receipts:true});
      if (frame.op==="messages") {
        sent.push(frame.body.deliveryId);
        // The remote system has delivered the message but we lose the response.
        socket.terminate();
      }
      if (frame.op==="receipts") {
        checked.push(frame.body.deliveryId);
        response({status:"delivered",remoteId:"remote-1"});
      }
    });
  });
  const {id:connection}=await channel({op:"connect",name:"发送端",endpoint,token:"first"});
  const other=await channel({op:"connect",name:"另一个账号",endpoint,token:"second"});
  const group=await api({action:"createGroup",group:{name:"回执测试",cwd,ownerId:"",members:[{id:"dev",name:"开发",agentType:"codex",role:""}],maxParallel:1}});
  const room=(await api({action:"createDiscussion",groupId:group.id})).id;
  const bound=await channel({op:"bind",room,links:[{connection,destination:"d",name:"回执",direction:"send"}]});
  const reply=await channel({op:"deliver",room,messageId:randomUUID(),links:[bound.links[0].id],text:"确认送达"});
  const delivery=reply.deliveries[0];
  expect(delivery.state).toBe("unknown");
  impersonator!.send(JSON.stringify({type:"receipt",deliveryId:delivery.id,receipt:{status:"failed"}}));
  await vi.waitFor(async()=>expect((await channel({op:"list",room})).deliveries[0].state).toBe("delivered"),
    {timeout:18000,interval:250});
  expect(sent).toEqual([delivery.id]);
  expect(checked).toEqual(sent);
  await channel({op:"disconnect",connection});
  await channel({op:"disconnect",connection:other.id});
  await new Promise<void>(resolve=>wss.close(()=>resolve()));
},25000);
