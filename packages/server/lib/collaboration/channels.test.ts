import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,it,expect } from "vitest";
import { ChannelBridge, SQLiteChannelRepository, type InputMessage } from "@agent/collaboration";
import { ChannelRegistry } from "@agent/channels";
import { getDatabase } from "@agent/core";
import type { ChannelEvent, Delivery } from "@agent/channel-protocol";

describe("HTTP v1 channels",() => {
  it("routes by account and room, persists cursor, separates mentions, replies and echoes",async () => {
    const dir = mkdtempSync(join(tmpdir(),"ar-bridge-"));
    const db = getDatabase(dir).db;
    const sent: {token:string;data:Delivery}[] = [], seen: {message:InputMessage;targets:string[]}[] = [];
    const events: Record<string,ChannelEvent[]> = {A:[],B:[]};
    const server = createServer(async (req,res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const token = req.headers.authorization!.slice(7);
      const data = req.url === "/v1/manifest" ? {version:1,name:token,receive:"all",send:true,echoIds:true,qr:true}
        : req.url === "/v1/directory" ? {items:[{name:"测试群",kind:"group",id:"same"}]}
        : req.url === "/v1/auth/qr" ? {ticket:"t",status:body.ticket?"connected":"waiting"}
        : req.url === "/v1/events" ? {cursor:String(events[token].length),events:events[token].slice(Number(body.cursor||0))}
        : (sent.push({token,data:body}),{status:"delivered",remoteId:"e"+sent.length});
      res.end(JSON.stringify(data));
    });
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const endpoint = "http://127.0.0.1:"+address.port;
    const registry = new ChannelRegistry();
    const make = () => new ChannelBridge(new SQLiteChannelRepository(db), {
      members:()=>[{id:"dev",name:"开发"}], receive:(_room,message,targets=[]) => {seen.push({message,targets})},
    },registry.open.bind(registry));
    const event = (id:string):ChannelEvent => ({id,author:{id:"staff",name:"客服"},destination:"same",
      text:"@开发 查一下",at:new Date().toISOString(),threadId:"thread"});
    const bridge = make();
    try {
      const links = [];
      for (const token of ["A","B"]) {
        const result = await bridge.command({op:"connect",endpoint,name:token,token,qr:true}) as {id:string};
        await bridge.command({op:"authorize",connection:result.id});
        const dir = await bridge.command({op:"directory",connection:result.id});
        expect(dir).toMatchObject({items:[{id:"same"}]});
        links.push({connection:result.id,destination:"same",name:"群",direction:"sync",trusted:["staff"],mentionsOnly:token==="B"});
      }
      events.A.push(event("history"));
      const room = "discussion";
      const bound = await bridge.command({op:"bind",room,links}) as { links:{id:string;updated?:number}[] };
      await expect.poll(async () => ((await bridge.command({op:"list",room})) as typeof bound).links.every(l => !!l.updated)).toBe(true);
      expect(seen[0].targets).toEqual([]);
      events.A.push(event("one"),event("one"));
      events.B.push(event("skip"));
      await bridge.tick(); await bridge.tick();
      expect(seen).toHaveLength(2);
      expect(seen[1].targets).toEqual(["dev"]);
      expect(sent.map(x => x.token)).toEqual(["B"]);
      events.B.push({...event("echo"),mentionsSelf:true,deliveryId:sent[0].data.deliveryId});
      await make().tick();
      expect(seen).toHaveLength(2);
      const original = seen[1].message;
      const delivery = {op:"deliver",room,links:[original.source.bindingId],text:"收到",reply:original.id,messageId:"local-1"};
      await bridge.command(delivery);
      await expect.poll(()=>sent.length).toBe(2);
      expect(sent[1]).toMatchObject({token:"A",data:{replyTo:"one",threadId:"thread",destination:"same"}});
      await bridge.command(delivery);
      await bridge.tick();
      expect(sent).toHaveLength(2);
      await expect(bridge.command({...delivery,links:["invalid"]})).rejects.toThrow();
      expect(JSON.stringify(await bridge.command({op:"list",room}))).not.toContain('"token":');
    } finally {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      db.close(); rmSync(dir,{recursive:true,force:true});
    }
  });
});
