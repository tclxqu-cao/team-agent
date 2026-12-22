/// <reference lib="esnext.array" />
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NativeRuntimeBrokerClient } from "./native-runtime-broker.js";
import { onBrokerLine } from "./protocol.js";
import { resolveNativeRuntimeSocketPath } from "./socket-server.js";

it.each(["same", "next"])("resubscribes after a real socket EOF with the %s run retained", async retained => {
  const directory = await mkdtemp(join(tmpdir(), "broker-gap-"));
  const subscriptions: unknown[] = [];
  let starts = 0;
  const server = createServer(socket => onBrokerLine(socket, line => {
    const { method, id, params } = JSON.parse(line);
    const send = (object: unknown) => socket.write(JSON.stringify(object) + "\n");
    if (method === "startRun") starts++;
    const runId = subscriptions.length ? retained : "same";
    send({ id, ok: true, result: { runId } });
    if (method !== "subscribe") return;
    subscriptions.push(params);
    send({ type: "event", event: { runId, sequence: 1, event: { type: "text_chunk", text: "prefix" } } });
    if (subscriptions.length > 1) send({ type: "event", event: { runId, sequence: 2, event: { type: "done", finalText: "result" } } });
    socket.end();
  }));
  server.listen(resolveNativeRuntimeSocketPath(directory));
  await once(server, "listening");
  try {
    const client = new NativeRuntimeBrokerClient({ directory });
    const source = client.run("session", "once");
    if (retained === "same") {
      const events = await Array.fromAsync(source);
      expect(events.map(event => event.type)).toEqual(["run_admitted", "text_chunk", "done"]);
    } else {
      const events = await Array.fromAsync(source);
      expect(events.map(event => event.type)).toEqual(["run_admitted", "text_chunk", "error"]);
    }
    expect(subscriptions).toEqual([0, 1].map(afterSequence => ({ sessionId: "session", afterRunId: "same", afterSequence })));
    expect(starts).toBe(1);
  } finally { server.close(); await rm(directory, { recursive: true, force: true }); }
});
