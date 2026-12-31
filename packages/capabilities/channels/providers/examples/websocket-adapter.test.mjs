import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { WebSocketServer } from "ws";
import { WebSocketProvider } from "../dist/index.js";

test("WSS verifies TLS, authenticates, and ACKs only committed pages", {timeout:15000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "ar-plugin-tls-"));
  const original = getCACertificates();
  t.after(() => {
    setDefaultCACertificates(original);
    rmSync(dir, {recursive:true,force:true});
  });
  writeFileSync(join(dir, "req.cnf"), [
    "[req]", "distinguished_name=dn", "x509_extensions=ext", "prompt=no",
    "[dn]", "CN=localhost", "[ext]", "subjectAltName=IP:127.0.0.1",
  ].join("\n"));
  execFileSync("openssl", ["req","-config","req.cnf","-x509","-newkey","rsa:2048","-nodes",
    "-days","1","-keyout","local.key","-out","local.pem"], {cwd:dir,stdio:"pipe"});
  const cert = readFileSync(join(dir, "local.pem"), "utf8");
  const server = createServer({cert,key:readFileSync(join(dir,"local.key"))});
  const wss = new WebSocketServer({server, path:"/v1/ws"});
  const frames = [];
  const token = crypto.randomUUID();
  wss.on("connection",(ws,req)=>{
    assert.equal(req.headers.authorization,"Bearer "+token);
    assert.equal(req.url,"/v1/ws");
    ws.on("message",raw=>{
      const frame=JSON.parse(raw);
      frames.push(frame);
      if (frame.type==="request") {
        ws.send(JSON.stringify({type:"response",id:frame.id,
          result:{version:1,name:"WSS",receive:"all",send:true,echoIds:true}}));
      } else if (frame.type==="subscribe") {
        const event={id:"1",destination:"a",text:"test",author:{id:"u",name:"U"},at:new Date().toISOString()};
        ws.send(JSON.stringify({type:"events",id:frame.id,page:{cursor:"1",events:[event]}}));
      }
    });
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const url="wss://127.0.0.1:"+server.address().port+"/v1/ws";
  t.after(async()=>{
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise(resolve=>server.close(resolve));
  });
  // Ensure self-signed certificates fail until explicitly trusted in this isolated test process.
  const untrusted = new WebSocketProvider(url,token);
  await assert.rejects(untrusted.capabilities());
  untrusted.close();
  setDefaultCACertificates([cert]);
  const plugin = new WebSocketProvider(url,token);
  t.after(()=>plugin.close());
  assert.equal((await plugin.capabilities()).name,"WSS");
  const options = {destination:"a",disconnected(){}};
  let attempts=0;
  await assert.rejects(plugin.subscribe({...options,destination:"different",commit(){attempts++;}}).ready);
  assert.equal(attempts,0);
  await assert.rejects(plugin.subscribe({...options,commit(){attempts++;throw new Error("storage failed");}}).ready);
  const committed=plugin.subscribe({...options,commit(){attempts++;}});
  await committed.ready;
  committed.close();
  // Issue another RPC on the same socket as a barrier for pending frames.
  await plugin.capabilities();
  assert.equal(attempts,2);
  const subscriptions=frames.filter(f=>f.type==="subscribe");
  assert.equal(subscriptions.length,3);
  assert.deepEqual(frames.filter(f=>f.type==="ack"),[{type:"ack",cursor:"1",id:subscriptions[2].id}]);
  assert.equal(frames.filter(f=>f.type==="unsubscribe").length,3);
  assert.equal(JSON.stringify(frames).includes(token),false);
});
