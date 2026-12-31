import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { ChannelBridge, SQLiteChannelRepository, type InputMessage } from "@agent/collaboration";
import { ChannelRegistry, MessageHubProvider } from "@agent/channels";
import { getDatabase } from "@agent/core";

const credentials = { app_key: "fixture-app", app_secret: "fixture-secret" };
const permissions = ["devices:read", "messages:read", "conversations:read", "messages:send"];

async function fixture() {
  const state = {
    canceled: false, cancellations: 0, offline: false, issue: "waiting", writable: true, verified: true, binding: "first", renew: false, tokens: 0,
    after: 8, sent: [] as { content: string; group_connection_id: string; conversation_id: string }[],
    queries: [] as string[], key: "", receiptError: false, self: "me",
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const path = url.pathname.slice("/api/v1/open".length);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    function respond(data: object, status = 200) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: status === 200, data }));
    }
    if (path === "/auth/pair") return respond({ ticket: "private.ticket", qr: "data:image/png;base64,AAAA", code: "000042" });
    if (path === "/auth/pair/status" && body.ticket === "private.ticket") {
      if (body.cancel) { state.cancellations++; state.canceled = true; }
      return respond({ status: state.canceled ? "expired" : state.issue, credentials: state.issue === "connected" ? credentials : null });
    }
    if (path === "/auth/token" && body.app_secret === credentials.app_secret && body.app_key === credentials.app_key) {
      state.tokens++;
      return respond({ access_token: "temporary", expires_in: 7200, permissions: state.writable ? permissions : permissions.slice(0, 3) });
    }
    if (state.renew || req.headers.authorization !== "Bearer temporary") {
      state.renew = false;
      return respond({}, 401);
    }
    if (path === "/devices" && state.offline) return respond({},503);
    if (path === "/devices") return respond({ items: [state.binding, "other"].map((id, i) => ({
      id, guid: "phone-" + i, channel: "wecom", active: true, label: "企微" + i, can_send: state.writable,
      permissions, self_id: state.self || undefined,
    })) });
    if (path.endsWith("/directory/conversations")) {
      state.queries.push(url.searchParams.get("q") || "");
      return respond({ conversations: [{ id: "42", name: "研发群", kind: "group" }] });
    }
    if (path.endsWith("/conversations")) return respond({ items: [{ conversation_id: "42", title: "旧群名", chat_type: "group" }] });
    const root = "/devices/phone-0/conversations/42";
    if (path === root + "/members") return respond({ conversation_id: "42", complete: false, truncated: false,
      members: [{ id: "u1", name: "小明" }, { id: "u2", name: "小明" }] });
    if (path === root + "/messages") {
      const rows = [8,9,10,11,12].filter(n => n <= state.after && n > Number(url.searchParams.get("after"))).map(id => ({
        id, guid: "phone-0", conversation_id: "42", text: "@开发 帮看", received_at: 1797234839, origin: "",
        sender: id === 11 ? "me" : id === 10 ? "u2" : "u1", sender_name: "小明",
        content: { mention_ids: [id === 9 ? "someone-else" : "me"] },
      }));
      return respond({ page: { high_watermark: state.after, next_after: state.after }, items: rows });
    }
    if (path === root + "/verify-group") return respond({
      verified: state.verified, conversation_id: "42", kind: "group", connection_id: "current",
    });
    const op = (status: string) => ({ operation: { id: "remote", guid: "phone-0", conversation_id: "42", idempotency_key: state.key, status } });
    if (path === "/devices/phone-0/messages") {
      state.sent.push(body);
      state.key = String(req.headers["idempotency-key"]);
      return respond(op("accepted"));
    }
    if (path === "/operations/remote") return state.receiptError ? respond({}, 503) : respond(op("delivered"));
    return respond({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  const endpoint = "http://127.0.0.1:" + address.port;
  const dir = mkdtempSync(join(tmpdir(), "hub-channel-"));
  const db = getDatabase(dir).db, registry = new ChannelRegistry();
  const seen: { message: InputMessage; targets: string[] }[] = [];
  const make = () => new ChannelBridge(new SQLiteChannelRepository(db), {
    members: () => [{ id: "dev", name: "开发" }],
    receive: (_room, message, targets = []) => { seen.push({ message, targets }); },
  }, registry.open.bind(registry));
  return { db, state, seen, make, endpoint, connect: { op: "connect", provider: "message-hub", name: "测试", endpoint, qr: true },
    async close() {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      db.close();
      rmSync(dir, { recursive: true, force: true });
    } };
}

describe("Message Hub V2", () => {
  it.each(["waiting", "expired", "connected"])("handles cancellation while polling (%s) without losing a completed binding", async issue => {
    const f = await fixture(), bridge = f.make();
    try {
      const { id: connection } = await bridge.command(f.connect) as { id: string };
      f.state.issue = issue;
      const poll = bridge.command({ op: "authorize", connection });
      const cancel = () => bridge.command({ op: "disconnect", connection });
      const [status, first, second] = await Promise.all([poll, cancel(), cancel()]);
      expect(status).toMatchObject({ status: issue });
      const accounts = issue === "connected" ? [{ id: connection, waiting: false }] : [];
      for (const result of [first, second, await bridge.command({ op: "list" })]) {
        expect(result).toMatchObject({ accounts });
      }
      expect(f.state.cancellations).toBe(issue === "waiting" ? 1 : 0);
    } finally { bridge.close(); await f.close(); }
  });

  it("does not restart a status check while a cancellation is in progress", async () => {
    const f = await fixture(), bridge = f.make();
    try {
      const { id: connection } = await bridge.command(f.connect) as { id: string };
      const [cancelled, latePoll] = await Promise.all([
        bridge.command({ op: "disconnect", connection }),
        bridge.command({ op: "authorize", connection }),
      ]);
      expect(cancelled).toMatchObject({ accounts: [] });
      expect(latePoll).toMatchObject({ status: "expired" });
      expect(f.state.cancellations).toBe(1);
    } finally { bridge.close(); await f.close(); }
  });

  it("keeps the ticket private, rechecks authorization and delivers only replies to the original group", async () => {
    const f = await fixture();
    const { state, db, seen } = f;
    let bridge = f.make();
    try {
      const start = await bridge.command(f.connect) as { id: string };
      expect(start).toMatchObject({ verificationCode: "000042", status: "waiting" });
      expect(JSON.stringify(start)).not.toContain("private.ticket");
      const connection = start.id, room = "room";
      await expect(bridge.command({ op: "directory", connection })).rejects.toThrow("未连接");
      state.issue = "connected";
      await bridge.command({ op: "authorize", connection });
      const saved = await bridge.command({ op: "list" });
      expect(saved).toMatchObject({ accounts: [{ waiting: false, caps: { send: true, members: true } }] });
      expect(JSON.stringify(saved)).not.toMatch(/fixture-secret|private.ticket|temporary|fixture-app/);
      state.renew = true;
      const page = await bridge.command({ op: "directory", connection, query: "研发" }) as { items: { id: string }[] };
      expect(state.tokens).toBe(2);
      expect(state.queries).toEqual(["研发", "研发"]);
      expect(page.items).toHaveLength(2);
      const destination = page.items[0].id;
      expect(page.items[1].id).not.toBe(destination);
      await expect(bridge.command({ op: "members", connection, destination })).resolves.toMatchObject({
        complete: false, items: [{ id: "u1" }, { id: "u2" }],
      });
      const link = { name: "研发群", connection, destination, direction: "reply", trusted: ["u1"], mentionsOnly: true };
      await bridge.command({ op: "bind", room, links: [link] });
      expect(seen).toHaveLength(0);
      state.after = 12;
      await bridge.tick();
      await bridge.tick();
      expect(seen.map(x => x.targets)).toEqual([[], ["dev"]]);
      const original = seen[1].message;
      const out = { op: "deliver", room, links: [original.source.bindingId], reply: original.id, text: "收到", messageId: "m1" };
      await bridge.command(out);
      expect(state.sent).toEqual([{ content: "收到", conversation_id: "42", group_connection_id: "current" }]);
      expect(state.key).toMatch(/^[a-f0-9]{64}$/);
      bridge.close();
      bridge = f.make();
      for (const error of [true, false]) {
        state.receiptError = error;
        db.prepare("UPDATE channel_outbox SET due=0 WHERE due<?").run(Number.MAX_SAFE_INTEGER);
        await bridge.tick();
      }
      expect(await bridge.command({ op: "list", room })).toMatchObject({ deliveries: [{ state: "delivered" }] });
      state.verified = false;
      await bridge.command({ ...out, messageId: "m2" });
      expect(state.sent).toHaveLength(1);
      state.binding = "rebound";
      await expect(bridge.command({ op: "members", connection, destination })).rejects.toThrow("绑定已变更");
    } finally { bridge.close(); await f.close(); }
  });

  it("can finish checking an already redeemed token after a temporary outage", async () => {
    const f = await fixture(), bridge = f.make();
    try {
      const { id: connection } = await bridge.command(f.connect) as { id: string };
      f.state.issue = "connected";
      f.state.offline = true;
      await expect(bridge.command({ op: "authorize", connection })).rejects.toThrow("503");
      await expect(bridge.command({ op: "directory", connection })).rejects.toThrow("未连接");
      f.state.issue = "expired";
      f.state.offline = false;
      expect(await bridge.command({ op: "authorize", connection })).toMatchObject({ status: "connected" });
    } finally { bridge.close(); await f.close(); }
  });

  it("supports cancellation, expiry and a read-only app without a known account ID", async () => {
    const f = await fixture(), bridge = f.make();
    try {
      const pending = await bridge.command(f.connect) as { id: string };
      await bridge.command({ op: "disconnect", connection: pending.id });
      expect(f.state.canceled).toBe(true);
      f.state.canceled = false;
      f.state.issue = "expired";
      const expired = await bridge.command(f.connect) as { id: string };
      expect(await bridge.command({ op: "authorize", connection: expired.id })).toEqual({ status: "expired" });
      expect(await bridge.command({ op: "list" })).toMatchObject({ accounts: [] });
      f.state.writable = false;
      f.state.self = "";
      const { id: connection } = await bridge.command({ ...f.connect, qr: false, token: JSON.stringify(credentials) }) as { id: string };
      const command = { op: "bind", room: "r" };
      const link = { name: "只读群", connection, destination: "42" };
      await expect(bridge.command({ ...command, links: [{ ...link, direction: "reply" }] })).rejects.toThrow("没有发消息权限");
      await expect(bridge.command({ ...command, links: [{ ...link, direction: "receive", mentionsOnly: true }] })).rejects.toThrow("接入账号 ID");
      expect(() => new MessageHubProvider("http://example.org", "")).toThrow("加密");
      expect(() => new MessageHubProvider(f.endpoint + "/console", "")).toThrow("根地址");
    } finally { bridge.close(); await f.close(); }
  });
});
