import { createHash } from "node:crypto";
import { z } from "zod";
import type { Authorization, Capabilities, ChannelProvider, Delivery, Destination, EventPage, Receipt } from "@agent/channel-protocol";
import { HubClient, HubError, credentials } from "./client";
import { channelEventSchema } from "../v1";

const id = z.string().min(1).max(300);
const device = z.object({
  id, guid: id, channel: id, label: z.string(), can_send: z.boolean(), self_id: id.optional(),
  permissions: z.array(z.string()), active: z.boolean(),
});
type Device = z.infer<typeof device>;
const devices = z.object({ items: z.array(device) });
const conversations = z.object({ items: z.array(z.object({
  conversation_id: id, title: z.string(), chat_type: z.string(),
})).nullish() });
const directory = z.object({ conversations: z.array(z.object({
  id, name: z.string().optional(), kind: z.string().optional(),
})).nullish() });
const position = z.number().int().nonnegative().safe();
const messages = z.object({
  page: z.object({ next_after: position.nullish(), high_watermark: position }),
  items: z.array(z.object({
    id: position, guid: id, conversation_id: id, sender: z.string(), sender_name: z.string().optional(),
    origin: z.string(), text: z.string(), received_at: position, message_time: position.optional(),
    content: z.object({ text: z.string().optional(), mention_ids: z.array(z.string()).optional(),
      silent: z.boolean().optional(), summary: z.string().optional() }).nullish(),
  })).max(100),
});
const operation = z.object({ operation: z.object({
  id, guid: id, conversation_id: id, idempotency_key: z.string().optional(), status: z.string(),
}) });
const challenge = z.object({
  ticket: id, code: z.string().regex(/^\d{6}$/), qr: z.string().max(500000).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/),
});
const approval = z.object({
  status: z.enum(["waiting", "confirming", "connected", "expired"]), credentials: credentials.nullish(),
});
const address = (d: Device) => "/devices/" + segment(d.guid);
const fingerprint = (d: Device, mode: string, conversation: string) => createHash("sha256")
  .update(JSON.stringify([d.id, d.guid, d.channel, mode, conversation])).digest("base64url");
function segment(value: string) {
  if (!value || value === "." || value === ".." || /[\x00-\x1f/\\]/.test(value)) throw new Error("无效的 Message Hub 标识");
  return encodeURIComponent(value);
}
function remoteReceipt(op: z.infer<typeof operation>["operation"]): Receipt {
  const status = op.status;
  return { remoteId: op.id, status: status === "delivered" || status === "failed" || status === "accepted" ? status : "unknown" };
}

export class MessageHubProvider implements ChannelProvider {
  private readonly client: HubClient;
  private loading?: Promise<Device[]>;
  constructor(endpoint: string, private readonly token: string) {
    this.client = new HubClient(endpoint, token);
  }

  private async available() {
    // Coalesce simultaneous reads for multiple groups without keeping stale binding IDs across ticks.
    if (!this.loading) {
      this.loading = this.client.call("/devices", devices).then(({ items }) => items.filter(d =>
        d.active && d.permissions.includes("messages:read") && d.permissions.includes("conversations:read")))
        .finally(() => { this.loading = undefined; });
    }
    return this.loading;
  }

  async capabilities(): Promise<Capabilities> {
    const base = { version: 1 as const, name: "Message Hub", qr: true, receipts: true, members: true };
    if (!this.token) return { ...base, receive: "none", send: false, echoIds: false };
    const session = await this.client.login();
    if (!["devices:read","conversations:read","messages:read"].every(p => session.permissions.includes(p)))
      throw new Error("请授予 Message Hub 应用设备、会话和消息读取权限");
    const rows = await this.available();
    if (!rows.length) throw new Error("Message Hub 没有已授权且可读取会话与消息的设备");
    return { ...base, receive: "all", send: session.permissions.includes("messages:send") && rows.some(d => d.can_send),
      accountLabel: rows.length === 1 ? (rows[0].label.trim() || rows[0].guid).slice(0, 150) : rows.length + " 台设备",
      supportsMentions: rows.some(d => !!d.self_id), echoIds: rows.every(d => !!d.self_id) };
  }

  async cancelAuthorization(ticket: string) {
    const result = await this.client.pair("/auth/pair/status", approval, { ticket, cancel: true });
    if (result.status !== "expired") throw new Error("授权正在确认，完成后可在 Message Hub 应用列表中撤销");
  }

  async authorize(ticket?: string): Promise<Authorization> {
    if (!ticket) {
      const start = await this.client.pair("/auth/pair", challenge, {});
      return { ticket: start.ticket, status: "waiting", qr: start.qr, verificationCode: start.code };
    }
    const result = await this.client.pair("/auth/pair/status", approval, { ticket });
    if (result.status === "connected" && !result.credentials) throw new Error("未收到 Message Hub 授权凭据，请重新扫码");
    return { ticket, status: result.status, token: result.status === "connected" ? JSON.stringify(result.credentials) : undefined };
  }

  private async list(d: Device, query: string) {
    const path = address(d);
    const entries = new Map<string, Destination>();
    const add = (kind: string | undefined, conversation: string, title?: string) => {
      if (kind !== "group" && kind !== "direct" || conversation === "__moments__") return;
      const mode = kind === "group" ? "g" : "p";
      const key = fingerprint(d, mode, conversation) + ":" + mode + ":" + conversation;
      title = title?.trim();
      if (key.length > 300 || !title && entries.has(conversation)) return;
      entries.set(conversation, { id: key, canSend: d.can_send, kind: kind === "group" ? "group" : "person",
        name: ((d.label || d.guid) + " · " + (title || conversation)).slice(0,300) });
    };
    const stored = await this.client.call(path + "/conversations", conversations);
    for (const row of stored.items ?? []) add(row.chat_type, row.conversation_id, row.title);
    try {
      const native = await this.client.call(path + "/directory/conversations" + (query ? "?q=" + encodeURIComponent(query) : ""), directory);
      for (const row of native.conversations ?? []) add(row.kind, row.id, row.name);
    } catch (e) {
      // Offline devices and archive-only drivers can still expose their authorized history.
      if (!(e instanceof HubError) || e.status === 401 || e.status === 403 || (!entries.size && e.status !== 409)) throw e;
    }
    return Array.from(entries.values());
  }

  async directory(query: string, cursor?: string) {
    const start = Number(cursor ?? "0");
    if (!Number.isSafeInteger(start) || start < 0) throw new Error("无效的会话分页位置");
    if (Array.from(query.trim()).length > 120) throw new Error("Message Hub 搜索词不能超过 120 个字符");
    const all = await Promise.all((await this.available()).map(d => this.list(d, query.trim())));
    const q = query.trim().toLowerCase();
    const matches = all.flat().filter(item => item.name.toLowerCase().includes(q) || item.id.slice(46).includes(q));
    return { items: matches.slice(start, start + 50), next: matches.length > start + 50 ? String(start + 50) : undefined };
  }

  private async target(destination: string) {
    const parts = /^([\w-]{43}):([gp]):(.+)$/.exec(destination);
    if (!parts) throw new Error("无效的 Message Hub 会话");
    const d = (await this.available()).find(row => fingerprint(row, parts[2], parts[3]) === parts[1]);
    if (!d) throw new Error("设备授权或绑定已变更，请重新选择会话");
    return { d, group: parts[2] === "g", conversation: parts[3],
      path: address(d) + "/conversations/" + segment(parts[3]) };
  }

  async members(destination: string) {
    const { path, conversation, group } = await this.target(destination);
    if (!group) throw new Error("请选择群聊");
    const result = await this.client.call(path + "/members", z.object({
      conversation_id: z.literal(conversation), complete: z.boolean(), truncated: z.boolean(),
      members: z.array(z.object({ id, name: z.string().optional() })).nullish(),
    }));
    return { items: (result.members ?? []).map(m => ({ id: m.id, name: m.name || m.id })),
      complete: result.complete && !result.truncated };
  }

  async read(destination: string, cursor?: string): Promise<EventPage> {
    const { d, conversation, path } = await this.target(destination);
    if (cursor !== undefined && !/^\d+$/.test(cursor)) throw new Error("无效的消息游标");
    const suffix = cursor === undefined ? "?limit=1" : "?limit=100&after=" + cursor;
    const page = await this.client.call(path + "/messages" + suffix, messages);
    if (cursor === undefined) return { events: [], cursor: String(page.page.high_watermark) };
    const next = page.page.next_after ?? Number(cursor);
    if (next < Number(cursor)) throw new Error("Message Hub 消息游标回退");
    const events = page.items.flatMap(row => {
      if (row.guid !== d.guid || row.conversation_id !== conversation || row.id > next) throw new Error("消息与设备或会话不匹配");
      const text = (row.content?.text || row.text || row.content?.summary || "").trim();
      if (row.id <= Number(cursor) || !text || !row.sender || row.content?.silent) return [];
      const time = row.message_time || row.received_at;
      return [channelEventSchema.parse({
        id: "message:" + row.id, destination, text: text.slice(0,30000),
        author: { id: row.sender, name: (row.sender_name?.trim() || row.sender).slice(0, 300) },
        at: new Date(time < 1e12 ? time * 1000 : time).toISOString(),
        self: row.origin === "outbound" || row.sender === "self" || row.sender === d.self_id,
        mentionsSelf: !!d.self_id && row.content?.mention_ids?.includes(d.self_id) === true,
      })];
    });
    return { events, cursor: String(next) };
  }

  async send(delivery: Delivery): Promise<Receipt> {
    const { d, group, conversation, path } = await this.target(delivery.destination);
    if (!d.can_send || !(await this.client.login()).permissions.includes("messages:send")) return { status: "failed" };
    if (Buffer.byteLength(delivery.text) > 10000) return { status: "failed" };
    let connection: string | undefined;
    if (group) {
      const proof = await this.client.call(path + "/verify-group", z.object({
        verified: z.boolean(), conversation_id: id, kind: z.string(), connection_id: id.optional(),
      }), {});
      if (!proof.verified || proof.conversation_id !== conversation || proof.kind !== "group" || !proof.connection_id)
        return { status: "failed" };
      connection = proof.connection_id;
    }
    const { operation: op } = await this.client.call(address(d) + "/messages", operation, {
      conversation_id: conversation, content: delivery.text, group_connection_id: connection,
    }, delivery.deliveryId);
    if (op.guid !== d.guid || op.conversation_id !== conversation || op.idempotency_key && op.idempotency_key !== delivery.deliveryId)
      return { status: "unknown" };
    return remoteReceipt(op);
  }

  async receipt(deliveryId: string, remoteId?: string): Promise<Receipt> {
    if (!remoteId) return { status: "unknown" };
    const { operation: op } = await this.client.call("/operations/" + segment(remoteId), operation);
    if (op.id !== remoteId || op.idempotency_key !== deliveryId) return { status: "unknown" };
    return remoteReceipt(op);
  }
}
