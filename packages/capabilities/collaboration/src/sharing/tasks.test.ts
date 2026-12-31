import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { SQLiteSharedRoomRepository } from "../infrastructure/SQLiteSharedRoomRepository";
import { SharedRooms } from "./service";
import type { SharedTask } from "./tasks";

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const owner = {id:"o",name:"分享者"}, member = {id:"m",name:"成员"}, other = {id:"v",name:"另外一人"};
const host = {userId:owner.id,node:"node",name:owner.name};
const agents = [{id:"a",name:"开发"}];
function setup() {
  const db = new Database(":memory:");
  dbs.push(db);
  const service = new SharedRooms(new SQLiteSharedRoomRepository(db));
  const run = (body:object) => service.host(host,{ op:"sync",source:"x",agents,...body })!;
  const {room,token} = run({op:"publish"});
  const sync = (body:object) => run({room,trackAfter:0,...body});
  const write = (user:typeof owner,body:object) => service.write(token,user,body);
  const all = () => service.tasks(token,member.id,0).tasks!;
  const events = (seq:number) => service.tasks(token,owner.id,0,seq).events!.reverse();
  const edit = (user:typeof owner, t:SharedTask, change:object) =>
    write(user,{op:"task",seq:t.seq,version:t.version,change});
  write(member,{op:"join"});write(other,{op:"join"});
  return { db,service,room,token,sync,write,all,events,edit };
}
const job = {op:"send",id:"j",text:"@开发 检查",target:"a:a"};
it("persists one history for an agent request, gates dispatch and rejects stale or unrelated receipts",()=>{
  const {service,room,token,sync,write,all,events,edit} = setup();
  write(member,job);write(member,job);
  expect(all()).toHaveLength(1);
  const t=all()[0], seq=t.seq;
  expect(t).toMatchObject({status:"waiting",author:member.name,executor:"开发"});
  expect(service.read(token).taskVersion).toBeUndefined();
  expect(()=>service.tasks(token,undefined,0)).toThrow();
  expect(()=>service.tasks(token,"someone",0,seq)).toThrow();
  expect(()=>write(member,{op:"decide",seq,allow:true})).toThrow();
  expect(()=>edit(member,t,{action:"finish",note:"fake"})).toThrow();
  const ack=[{seq,status:"queued"}], reports=[{seq,status:"completed"}];
  expect(sync({ack,reports}).tracking).toEqual([]);
  expect(all()[0].status).toBe("waiting");
  write(owner,{op:"decide",seq,allow:true});
  expect(sync({}).jobs[0].seq).toBe(seq);
  expect(sync({ack}).tracking).toEqual([seq]);
  sync({ack});
  const progress = [{seq,status:"running",done:1,total:3}];
  sync({reports:progress});sync({reports:progress});
  expect(all()[0]).toMatchObject({done:1,total:3,status:"running",decision:"approved"});
  expect(service.host({...host,node:"other"},{op:"sync",source:"x",room,reports})).toBeNull();
  sync({reports:[{seq,status:"input"}]});
  sync({messages:[{id:"result",author:"开发",text:"请确认\n```task-choice\n方案 A\n方案 B\n```"}],
    reports:[{seq,status:"completed",resultId:"result"}]});
  const choice=all()[0];
  expect(choice).toMatchObject({status:"choice",options:["方案 A","方案 B"],resultSeq:expect.any(Number)});
  expect(()=>edit(other,choice,{action:"choose",index:1})).toThrow();
  edit(owner,choice,{action:"choose",index:1});
  expect(()=>edit(member,choice,{action:"choose",index:0})).toThrow("已更新");
  expect(sync({reports:progress}).tracking).toEqual([]);
  expect(all()[0]).toMatchObject({status:"completed",selected:1,decision:"approved"});
  expect(events(seq).map(e=>e.status)).toEqual(["waiting","approved","queued","running","input","choice","completed"]);
});
it("records explicit decisions separately from the initial approval of an owner's own request",()=>{
  const {write,all} = setup();
  write(owner,job);
  expect(all()[0].decision).toBeUndefined();
  write(member,{...job,id:"other"});
  const seq=all().at(-1)!.seq;
  write(owner,{op:"decide",seq,allow:false});
  expect(all().at(-1)).toMatchObject({seq,status:"rejected",decision:"rejected"});
});
it("uses explicit member assignments, keeps plain mentions passive and isolates tasks by room",()=>{
  const {service,token,write,all,edit,events,db,room} = setup();
  write(member,{op:"send",text:"hello",target:"m:v",id:"a"});
  expect(all()).toEqual([]);
  const reply=service.read(token).messages[0].seq;
  const send={op:"send",id:"manual",text:"请检查",target:"m:v",task:{title:"核对"},reply};
  write(member,send);write(member,send);
  const task=all()[0];
  expect(task).toMatchObject({status:"pending",reply,author:member.name});
  const change={action:"progress",note:"第一步",done:1,total:2};
  expect(()=>edit(member,task,change)).toThrow();
  expect(()=>edit(other,task,{...change,done:3})).toThrow();
  edit(other,task,change);
  edit(other,all()[0],{action:"finish",note:"已完成两项检查"});
  expect(all()[0]).toMatchObject({status:"completed",done:2,result:"已完成两项检查"});
  expect(events(task.seq)).toHaveLength(3);
  const fresh = new SharedRooms(new SQLiteSharedRoomRepository(db));
  expect(fresh.tasks(room,owner.id,task.version).tasks).toEqual(all());
  const second = fresh.host(host,{op:"publish",source:"different"})!;
  expect(()=>fresh.tasks(second.room,owner.id,0,task.seq)).toThrow("不存在");
  expect(()=>fresh.write(second.room,owner,{...send,target:"m:o"})).toThrow("引用");
  expect(fresh.tasks(second.room,owner.id,0).tasks).toEqual([]);
  const snap = fresh.host(host,{op:"publish",source:"snap",snapshot:true})!;
  expect(()=>fresh.tasks(snap.token,owner.id,0)).toThrow();
  expect(()=>fresh.write(snap.token,owner,send)).toThrow("快照");
});
it("removal closes outstanding requests and disallows stale reads",()=>{
  const {service,token,write,events,sync,all} = setup();
  write(member,job);
  const seq=all()[0].seq;
  write(owner,{op:"decide",seq,allow:true});
  write(owner,{op:"remove",userId:member.id});
  expect(sync({}).jobs).toEqual([]);
  expect(events(seq).at(-1)?.status).toBe("rejected");
  expect(()=>service.tasks(token,member.id,0)).toThrow("移出");
});
it("imports old agent requests once without redispatching or fabricating past events",()=>{
  const {db,token,write,sync,all} = setup();
  write(owner,job);
  const seq=all()[0].seq;
  sync({ack:[{seq,status:"queued"}]});
  db.exec("DROP TABLE shared_task_events; DROP TABLE shared_tasks");
  for(let i=0;i<2;i++){
    const service = new SharedRooms(new SQLiteSharedRoomRepository(db));
    expect(service.tasks(token,owner.id,0).tasks).toMatchObject([{seq,status:"queued"}]);
    expect(service.tasks(token,owner.id,0,seq).events).toHaveLength(1);
    expect(sync({}).jobs).toEqual([]);
  }
});

it("paginates per-room updates and event history without counting a retry as a new task",()=>{
  const {service,token,write,edit,all,db}=setup();
  const send={op:"send",text:"详情",target:"m:v",task:{title:"测试"}};
  for(let i=0;i<101;i++)write(member,{...send,id:String(i)});
  const first=all();
  expect(first).toHaveLength(100);
  const second=service.tasks(token,other.id,first.at(-1)!.version).tasks!;
  expect(second).toHaveLength(1);
  let t=second[0];
  for(let done=1;done<=100;done++){
    edit(other,t,{action:"progress",note:"已处理",done,total:101});
    t=service.tasks(token,owner.id,t.version).tasks![0];
  }
  const history=service.tasks(token,owner.id,0,t.seq).events!;
  expect(history).toHaveLength(100);
  expect(service.tasks(token,owner.id,0,t.seq,history.at(-1)!.id).events).toMatchObject([{status:"pending"}]);
  const before=service.read(token,owner.id).taskVersion;
  db.exec("CREATE TRIGGER test_failure BEFORE INSERT ON shared_task_events BEGIN SELECT RAISE(ABORT,'injected'); END");
  expect(()=>write(member,{...send,id:"rollback"})).toThrow("injected");
  expect(service.read(token,owner.id).taskVersion).toBe(before);
  expect(db.prepare("SELECT count(*) FROM shared_messages WHERE mid='rollback'").pluck().get()).toBe(0);
});
it("publishes human choices to members, preserving the decision in the event log",()=>{
  const {write,all,edit,events}=setup();
  write(member,{op:"send",id:"h",text:"选择",target:"m:v",task:{title:"发布方案"}});
  edit(other,all()[0],{action:"offer",note:"选一个",options:["A","B"]});
  expect(()=>edit(other,all()[0],{action:"choose",index:0})).toThrow();
  edit(member,all()[0],{action:"choose",index:1});
  expect(events(all()[0].seq).map(e=>e.actor)).toEqual([member.id,other.id,member.id]);
  expect(all()[0]).toMatchObject({status:"completed",selected:1});
});
