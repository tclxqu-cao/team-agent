// One instance per external account. The application owns the mapping from external IDs to this directory.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { channelEventSchema } from "../dist/index.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const id = z.string().trim().min(1).max(300);
const directory = z.array(z.object({ id, name:id, kind:z.enum(["person","group","service"]) })).min(1);
const delivery = z.object({
  deliveryId:id, destination:id, text:z.string().min(1).max(32000), replyTo:id.optional(), threadId:id.optional(),
});
const receipt = z.object({deliveryId:id,status:z.enum(["failed","delivered"]),remoteId:id.optional()});

export function createAdapter({ filename, destinations, pluginToken, sourceToken, name="HTTP 渠道" }) {
  if (![pluginToken,sourceToken].every(k => typeof k === "string" && k.length>=24) || pluginToken===sourceToken)
    throw new Error("请配置两个不同的随机访问令牌，每个至少 24 位");
  const items = directory.parse(destinations);
  const ids = new Set(items.map(item=>item.id));
  if (ids.size!==items.length) throw new Error("目录中的目标 ID 不能重复");
  const db = new DatabaseSync(filename);
  db.exec(`
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,
      destination TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(destination,id));
    CREATE INDEX IF NOT EXISTS event_cursor ON events(destination,seq);
    CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'accepted',remoteId TEXT);
    CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(status);
  `);
  const get = key => db.prepare("SELECT status,remoteId FROM deliveries WHERE id=?").get(key);
  const sources = new Set();
  const plugins = new Map();
  const sendFrame = (socket, frame) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 4000000) return socket.terminate();
    socket.send(JSON.stringify(frame));
  };
  function page(destination, after) {
    if (!ids.has(destination)) throw new Error("unknown destination");
    const cursor = after === undefined
      ? db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE destination=?").get(destination).seq
      : z.coerce.number().int().nonnegative().parse(after);
    const rows = db.prepare("SELECT seq,data FROM events WHERE destination=? AND seq>? ORDER BY seq LIMIT 12").all(destination,cursor);
    return { events: rows.map(row=>JSON.parse(row.data)), cursor: String(rows.at(-1)?.seq ?? cursor) };
  }
  // At most one unacknowledged page per subscription. Re-read SQLite on ACK to close the catch-up/live race.
  function pump(socket, subscription, stream, initial = false) {
    if (stream.awaiting) return;
    const result = page(stream.destination, stream.cursor);
    if (!initial && !result.events.length) return;
    stream.awaiting = result.cursor;
    sendFrame(socket,{type:"events",id:subscription,page:result});
  }
  function pluginCall(op, body) {
    switch (op) {
      case "manifest": return {version:1,name,receive:"all",send:true,receipts:true,echoIds:true};
      case "directory": {
        const match = items.filter(i=>i.name.includes(body.query||"")||i.id===body.query);
        const start = z.coerce.number().int().nonnegative().parse(body.cursor??0);
        return {items:match.slice(start,start+50),next:start+50<match.length?String(start+50):undefined};
      }
      case "events": return page(body.destination,body.cursor);
      case "messages": {
        const value=delivery.parse(body);
        if (!ids.has(value.destination)) throw new Error("unknown destination");
        const added=db.prepare("INSERT OR IGNORE INTO deliveries(id,payload) VALUES(?,?)")
          .run(value.deliveryId,JSON.stringify(value));
        if (added.changes) for (const socket of sources) sendFrame(socket,{type:"delivery",delivery:value});
        return pluginCall("receipts",value);
      }
      case "receipts": {
        const result=get(id.parse(body.deliveryId));
        if (!result) throw new Error("unknown delivery");
        return {status:result.status,remoteId:result.remoteId??undefined};
      }
      default: throw new Error("unknown operation");
    }
  }
  function sourceCall(op, body) {
    if (op === "outbox") {
      const rows=db.prepare("SELECT payload FROM deliveries WHERE status='accepted' ORDER BY rowid LIMIT 20").all();
      return {items:rows.map(row=>JSON.parse(row.payload))};
    }
    if (op === "receipts") {
      const r=receipt.parse(body);
      db.prepare("UPDATE deliveries SET status=?,remoteId=? WHERE id=? AND status='accepted'")
        .run(r.status,r.remoteId??null,r.deliveryId);
      const result=pluginCall("receipts",r);
      for (const socket of plugins.keys()) sendFrame(socket,{type:"receipt",deliveryId:r.deliveryId,receipt:result});
      return result;
    }
    if (op === "events") {
      const event=channelEventSchema.parse(body);
      if (!ids.has(event.destination)) throw new Error("unknown destination");
      const added=db.prepare("INSERT OR IGNORE INTO events(destination,id,data) VALUES(?,?,?)")
        .run(event.destination,event.id,JSON.stringify(event));
      if (added.changes) for (const [socket,streams] of plugins) {
        for (const [key,stream] of streams) if (stream.destination===event.destination) pump(socket,key,stream);
      }
      return {ok:true};
    }
    throw new Error("unknown operation");
  }
  const authorized = (req, source) => req.headers.authorization === "Bearer "+(source ? sourceToken : pluginToken);
  const server = createServer(async(req,res)=>{
    const send = (status,data) => {
      res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});
      res.end(JSON.stringify(data));
    };
    const path = req.url;
    const source = path.startsWith("/source/");
    if (!authorized(req,source)) return send(401,{error:"unauthorized"});
    if (req.method==="GET" && path==="/v1/manifest") return send(200,pluginCall("manifest"));
    if (req.method==="GET" && path==="/source/outbox") return send(200,sourceCall("outbox"));
    if (req.method!=="POST") return send(405,{error:"method"});
    if (!/^\/(?:v1\/(directory|messages|events|receipts)|source\/(events|receipts))$/.test(path)) return send(404,{error:"unknown operation"});
    try {
      let size=0;
      const chunks=[];
      for await (const part of req) {
        if ((size+=part.length)>256000) return send(413,{error:"too large"});
        chunks.push(part);
      }
      const body=JSON.parse(Buffer.concat(chunks).toString());
      return send(200,(source ? sourceCall : pluginCall)(path.split("/").at(-1),body));
    } catch { return send(400,{error:"invalid request"}); }
  });

  const wss = new WebSocketServer({noServer:true, maxPayload:256000, perMessageDeflate:false});
  server.on("upgrade", (req,socket,head) => {
    const source = req.url === "/source/ws";
    if ((!source && req.url !== "/v1/ws") || !authorized(req,source)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const streams = new Map();
      ws.on("error", () => ws.terminate());
      ws.once("close", () => { plugins.delete(ws); sources.delete(ws); });
      if (source) {
        sources.add(ws);
        // An external sender must deduplicate on deliveryId across reconnects.
        for (const row of db.prepare("SELECT payload FROM deliveries WHERE status='accepted' ORDER BY rowid").iterate())
          sendFrame(ws,{type:"delivery", delivery:JSON.parse(row.payload)});
      } else plugins.set(ws,streams);
      ws.on("message", (raw, binary) => {
        let key;
        try {
          if (binary) throw new Error("text expected");
          const frame=JSON.parse(raw.toString());
          key=id.parse(frame.id);
          if (frame.type==="request") {
            const result=(source ? sourceCall : pluginCall)(frame.op,frame.body);
            sendFrame(ws,{type:"response",id:key,result});
          } else if (!source && frame.type==="subscribe") {
            if (streams.has(key) || streams.size>=500) throw new Error("invalid subscription");
            const stream = {destination:id.parse(frame.destination),cursor:frame.cursor};
            pump(ws,key,stream,true);
            streams.set(key,stream);
          } else if (!source && frame.type==="ack") {
            const stream=streams.get(key);
            if (!stream?.awaiting || stream.awaiting!==frame.cursor) throw new Error("invalid ack");
            stream.cursor=frame.cursor;
            stream.awaiting=undefined;
            pump(ws,key,stream);
          } else if (!source && frame.type==="unsubscribe") {
            streams.delete(key);
          } else throw new Error("invalid frame");
        } catch {
          if (!key) return ws.close(1008,"invalid frame");
          sendFrame(ws,{type:"error",id:key});
        }
      });
    });
  });
  // http.Server.closeAllConnections() excludes upgraded sockets.
  const stop = server.close.bind(server);
  server.close = callback => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    return stop(callback);
  };
  server.on("close",()=>db.close());
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const {CHANNEL_DB, CHANNEL_DIRECTORY, CHANNEL_TOKEN, SOURCE_TOKEN, CHANNEL_NAME, PORT}=process.env;
  const server=createAdapter({filename:CHANNEL_DB||"channel.sqlite",destinations:JSON.parse(CHANNEL_DIRECTORY||"[]"),
    pluginToken:CHANNEL_TOKEN,sourceToken:SOURCE_TOKEN,name:CHANNEL_NAME});
  server.listen(Number(PORT||4198),"127.0.0.1",()=>{
    const host="127.0.0.1:"+server.address().port;
    console.log("HTTP http://"+host+"  WebSocket ws://"+host+"/v1/ws  业务系统 ws://"+host+"/source/ws");
  });
}
