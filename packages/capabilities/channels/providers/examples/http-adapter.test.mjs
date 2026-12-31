import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createAdapter } from "./http-adapter.mjs";
import { HttpProvider } from "../dist/index.js";
test("software → plugin → AgentRoam → reply → acknowledgement",async()=>{
  const pluginToken=randomUUID(),sourceToken=randomUUID();
  const server=createAdapter({filename:":memory:",destinations:[{id:"ops",kind:"group",name:"支持群"}],pluginToken,sourceToken});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const url="http://127.0.0.1:"+server.address().port;
    const source=async(path,body)=>fetch(url+"/source/"+path,{headers:{authorization:"Bearer "+sourceToken},
      method:body?"POST":"GET",body:JSON.stringify(body)}).then(res=>res.json());
    const c=new HttpProvider(url,pluginToken);
    assert.equal((await fetch(url+"/source/outbox",{headers:{authorization:"Bearer "+pluginToken}})).status,401);
    assert.equal((await c.capabilities()).receipts,true);
    assert.equal((await c.directory("支持")).items[0].id,"ops");
    const start=await c.read("ops");
    const msg={destination:"ops",id:"e1",text:"请求",at:new Date().toISOString(),author:{id:"u1",name:"用户"}};
    await source("events",msg);await source("events",msg);
    assert.deepEqual((await c.read("ops",start.cursor)).events,[msg]);
    const reply={destination:"ops",deliveryId:randomUUID(),text:"回复",replyTo:"e1"};
    assert.equal((await c.send(reply)).status,"accepted");
    await c.send(reply);
    assert.deepEqual((await source("outbox")).items,[reply]);
    await source("receipts",{deliveryId:reply.deliveryId,status:"delivered",remoteId:"e2"});
    assert.equal((await c.receipt(reply.deliveryId)).status,"delivered");
    assert.deepEqual((await source("outbox")).items,[]);
  } finally { server.close();server.closeAllConnections(); }
});
