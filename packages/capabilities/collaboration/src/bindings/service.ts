import { createHash, randomUUID } from "node:crypto";
import type { ChannelRepository, Connection, Link, Outbox } from "./ports";
import { z } from "zod";
import type { ChannelProvider, Delivery, EventPage, Subscription } from "@agent/channel-protocol";
import { binding, id, incoming, validateBinding } from "./domain";

export interface InputMessage {
  id: string; kind: "user"; content: string; createdAt: string;
  source: { kind: "channel" | "outbound" | "shared"; label: string; author: string; authorId: string;
    bindingId?: string; remoteId?: string; threadId?: string; mentioned?: boolean };
}
export interface ConversationPort {
  members(room: string): { id: string; name: string }[];
  receive(room: string, message: InputMessage, targets?: string[], coordinate?: boolean): void;
}
const hash = (...ids: string[]) => createHash("sha256").update(JSON.stringify(ids)).digest("hex");
const command = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list"), room: id.optional() }),
  z.object({ op: z.literal("connect"), provider: id.optional(), name: id,
    endpoint: z.string().url().max(2048), token: z.string().max(8000).default(""), qr: z.boolean().default(false) }),
  z.object({ op: z.literal("authorize"), connection: id }),
  z.object({ op: z.literal("disconnect"), connection: id }),
  z.object({ op: z.literal("members"), connection: id, destination: id }),
  z.object({ op: z.literal("directory"), connection: id, query: z.string().max(200).default(""), cursor: id.optional() }),
  z.object({ op: z.literal("bind"), room: id, links: z.array(binding).max(50) }),
  z.object({ op: z.literal("deliver"), room: id, messageId: id, text: z.string().trim().min(1).max(30000),
    links: z.array(id).min(1).max(50), reply: id.optional() }),
  z.object({ op: z.literal("retry"), room: id, deliveryId: id }),
]);

export class ChannelBridge {
  private readonly authorizations = new Map<string, {
    op: "authorize" | "disconnect";
    result: ReturnType<ChannelBridge["execute"]>;
  }>();
  private readonly pending = new Set<string>();
  private readonly clients = new Map<string, ChannelProvider>();
  private readonly streams = new Map<string, { account: string; subscription: Subscription }>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private closed = false;
  constructor(private readonly store: ChannelRepository, private readonly host: ConversationPort,
    private readonly open: (name: string, endpoint: string, token: string) => ChannelProvider) {}
  private account(id: string, waiting = false) {
    const account = this.store.accounts().find(a => a.id === id);
    if (!account || (!waiting && account.ticket)) throw new Error("渠道未连接");
    return account;
  }
  private adopt(key: string, client: ChannelProvider) {
    this.clients.set(key, client);
    client.onReceipt?.((deliveryId, receipt) => {
      if (this.clients.get(key) !== client || !this.store.open) return;
      // A provider can only confirm deliveries created for its own account.
      if (receipt.status === "accepted" || receipt.status === "unknown") return;
      const row = this.store.confirmReceipt(key, deliveryId, receipt.status, receipt.remoteId);
      if (row) this.changed(row.room);
    });
    return client;
  }
  private provider(key: string) {
    if (this.closed) throw new Error("渠道服务已关闭");
    const cached = this.clients.get(key);
    if (cached) return cached;
    const c = this.account(key);
    return this.adopt(key, this.open(c.provider, c.endpoint, c.token));
  }
  private release(key: string) {
    for (const [id, stream] of this.streams) {
      if (stream.account !== key) continue;
      this.streams.delete(id);
      stream.subscription.close();
    }
    this.clients.get(key)?.close?.();
    this.clients.delete(key);
  }
  observe(room: string, listener: () => void) {
    this.host.members(room);
    const listeners = this.listeners.get(room) ?? new Set<() => void>();
    this.listeners.set(room, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(room);
    };
  }
  private changed(room: string) {
    for (const listener of this.listeners.get(room) ?? []) {
      try { listener(); } catch { /* A closed UI must not interrupt an ACK. */ }
    }
  }
  removeRooms(rooms: string[]) {
    const removed = new Set(rooms);
    const links = this.store.links().filter(link => removed.has(link.room));
    this.store.transaction(() => {
      for (const link of links) this.store.removeLink(link.id);
    });
    this.releaseUnused(links);
    for (const room of removed) this.changed(room);
  }
  private releaseUnused(previous: Link[]) {
    const remaining = this.store.links();
    this.reconcile(remaining);
    for (const account of new Set(previous.map(l => l.connection))) {
      if (!remaining.some(l => l.connection === account)) this.release(account);
    }
  }
  close() {
    this.closed = true;
    this.listeners.clear();
    for (const key of this.clients.keys()) this.release(key);
  }
  private reconcile(links: Link[]) {
    const active = new Set(links.filter(link => link.direction !== "send").map(link => link.id));
    for (const [id, stream] of this.streams) {
      if (active.has(id)) continue;
      this.streams.delete(id);
      stream.subscription.close();
    }
  }
  private enqueue(link: Link, message: string, text: string, replyTo?: string, threadId?: string) {
    const deliveryId = hash(link.id, message);
    const payload: Delivery = { deliveryId, destination: link.destination, text, replyTo, threadId };
    this.store.enqueue(link, message, payload);
  }
  private list(room?: string) {
    return {
      accounts: this.store.accounts().map(({ id, name, provider, caps, ticket }) => ({
        id, name, provider, caps, waiting: !!ticket,
        connected: this.clients.get(id)?.connected?.(),
      })),
      links: room ? this.store.links(room) : [],
      deliveries: room ? this.store.deliveries(room) : [],
    };
  }
  async command(raw: unknown) {
    const c = command.parse(raw);
    if (c.op !== "authorize" && c.op !== "disconnect") return this.execute(c);

    // A poll can redeem a single-use credential. Finish it before cancelling the
    // ticket, and never turn a pending cancellation into an unlink of a live account.
    const current = this.authorizations.get(c.connection);
    if (current?.op === c.op) return current.result;
    if (current?.op === "disconnect") {
      await current.result;
      const account = this.store.accounts().find(a => a.id === c.connection);
      return { status: account ? "connected" as const : "expired" as const };
    }
    const result = current ? this.cancelAfterPoll(c.connection, current.result) : this.execute(c);
    this.authorizations.set(c.connection, { op: c.op, result });
    try {
      return await result;
    } finally {
      if (this.authorizations.get(c.connection)?.result === result) this.authorizations.delete(c.connection);
    }
  }
  private async cancelAfterPoll(connection: string, poll: Promise<unknown>) {
    // A failed status request does not prevent cancelling a still-pending ticket.
    await poll.catch(() => undefined);
    const account = this.store.accounts().find(a => a.id === connection);
    if (!account?.ticket) return this.list();
    return this.execute({ op: "disconnect", connection });
  }
  private async execute(c: z.infer<typeof command>) {
    if ("room" in c && c.room) this.host.members(c.room);
    switch (c.op) {
      case "list": return this.list(c.room);
      case "connect":
      case "authorize": {
        const a = c.op === "connect" ? {
          ...c, id: randomUUID(), ticket: undefined,
          provider: c.provider ?? (/^wss?:/i.test(c.endpoint) ? "websocket" : "http"),
        } : this.account(c.connection, true);
        if (c.op === "authorize" && !a.ticket) throw new Error("授权已完成");
        let client = this.open(a.provider, a.endpoint, a.token);
        try {
          let caps = await client.capabilities();
          const scan = c.op === "connect" ? c.qr : !!a.ticket && !("validating" in a && a.validating);
          if (scan && !caps.qr) throw new Error("该插件未提供扫码授权");
          const auth = scan ? await client.authorize(a.ticket) : undefined;
          const status = auth?.status ?? "connected";
          if (status === "connected" && auth?.token && auth.token !== a.token) {
            // The authenticated identity can have fewer permissions than the public manifest.
            // Single-use credentials cannot be fetched again after a transient validation error.
            // Keep the account blocked by its ticket until authenticated capabilities are known.
            if (c.op === "authorize" && a.ticket && this.account(a.id, true).ticket === a.ticket) {
              this.store.saveAccount({ ...a, caps, token: auth.token, validating: true });
            }
            client.close?.();
            client = this.open(a.provider, a.endpoint, auth.token);
            caps = await client.capabilities();
          }
          if (status === "connected" && !caps.send && caps.receive === "none") throw new Error("请扫码授权或填写应用凭据");
          if (c.op === "authorize" && this.account(a.id, true).ticket !== a.ticket)
            throw new Error("授权状态已更新");
          this.release(a.id);
          if (status === "expired") {
            this.store.deleteAccount(a.id);
            return { status };
          }
          const saved: Connection = { id: a.id, provider: a.provider, endpoint: a.endpoint, name: a.name,
            caps, token: auth?.token ?? a.token, ticket: status === "connected" ? undefined : auth?.ticket };
          this.store.saveAccount(saved);
          if (!saved.ticket) this.adopt(a.id, client);
          return { id: a.id, status, qr: auth?.qr, verificationCode: auth?.verificationCode };
        } finally {
          if (this.clients.get(a.id) !== client) client.close?.();
        }
      }
      case "disconnect": {
        const a = this.store.accounts().find(row => row.id === c.connection);
        if (a?.ticket && !a.validating) {
          const client = this.open(a.provider, a.endpoint, a.token);
          try { await client.cancelAuthorization?.(a.ticket); }
          finally { client.close?.(); }
          if (this.account(a.id, true).ticket !== a.ticket) throw new Error("授权状态已更新");
        }
        this.release(c.connection);
        this.store.transaction(() => {
          this.store.deleteAccount(c.connection);
          for (const link of this.store.links()) if (link.connection === c.connection) this.store.removeLink(link.id);
        });
        return this.list();
      }
      case "members": {
        const provider = this.provider(c.connection);
        if (!provider.members) throw new Error("该渠道不支持读取成员");
        return provider.members(c.destination);
      }
      case "directory": return this.provider(c.connection).directory(c.query, c.cursor);
      case "bind": {
        const existing = this.store.links(c.room);
        this.store.transaction(() => {
          const keep = new Set<string>();
          const destinations = new Set<string>();
          for (const input of c.links) {
            validateBinding(input, this.account(input.connection).caps);
            const key = hash(input.connection,input.destination);
            if (destinations.has(key)) throw new Error("不能重复关联同一来源");
            destinations.add(key);
            const old = existing.find(l => l.connection === input.connection && l.destination === input.destination);
            const id = old?.id ?? randomUUID();
            keep.add(id);
            this.store.put({ ...old, ...input, id, room: c.room });
          }
          for (const old of existing) if (!keep.has(old.id)) this.store.removeLink(old.id);
        });
        this.releaseUnused(existing);
        break;
      }
      case "deliver": {
        const links = c.links.map(id => this.store.links(c.room).find(l => l.id === id));
        const reply = c.reply ? this.store.inbox(c.reply) : undefined;
        if (c.reply && (!reply || !links.some(l => l?.id === reply.link))) throw new Error("原群已解绑或回复目标已改变");
        const message = "out:" + hash(c.room, c.messageId);
        this.store.transaction(() => {
          const labels = links.map(link => {
            if (!link || link.direction === "receive") throw new Error("目标不可发送");
            const original = reply?.link === link.id ? reply : undefined;
            this.enqueue(link, message, c.text, original?.remote, original?.thread ?? undefined);
            return this.account(link.connection).name + " · " + link.name;
          });
          this.host.receive(c.room, { id: message, content: c.text, createdAt: new Date().toISOString(), kind: "user",
            source: { kind: "outbound", label: labels.join("、"), author: "我", authorId: "local" } });
        });
        break;
      }
      case "retry":
        this.store.retry(c.deliveryId, c.room);
    }
    if (c.op === "bind") await this.tick();
    else await this.flushPending(c.room);
    this.changed(c.room);
    return this.list(c.room);
  }

  private async read(link: Link) {
    if (link.direction === "send") return;
    const account = this.account(link.connection);
    this.host.members(link.room);
    const client = this.provider(link.connection);
    if (!client.subscribe) {
      this.commit(link, account, await client.read(link.destination, link.cursor));
      return;
    }
    const existing = this.streams.get(link.id);
    if (existing) return existing.subscription.ready;
    let cursor = link.cursor;
    const subscription = client.subscribe({
      destination: link.destination, cursor,
      commit: page => {
        const current = this.store.links(link.room).find(l => l.id === link.id);
        if (!current || current.direction === "send" || current.cursor !== cursor ||
            this.streams.get(link.id)?.subscription !== subscription)
          throw new Error("订阅已变更");
        // Read current permissions on every push, rather than capturing them at subscription time.
        this.commit(current, account, page);
        cursor = page.cursor;
        if (page.events.length) void this.flushPending(link.room).catch(() => {
          // Durable outbox processing continues on the next tick.
        });
      },
      disconnected: () => {
        if (this.streams.get(link.id)?.subscription !== subscription) return;
        this.streams.delete(link.id);
        if (!this.store.open) return;
        const current = this.store.links(link.room).find(l => l.id === link.id);
        if (current) {
          this.store.put({ ...current, error: "WebSocket 订阅中断，等待自动重连" });
          this.changed(link.room);
        }
      },
    });
    this.streams.set(link.id, {account:link.connection, subscription});
    try { await subscription.ready; }
    catch (error) {
      if (this.streams.get(link.id)?.subscription === subscription) this.streams.delete(link.id);
      throw error;
    }
  }

  private commit(link: Link, account: Connection, page: EventPage) {
    this.store.transaction(() => {
      if (!this.store.links(link.room).some(l => JSON.stringify(l) === JSON.stringify(link))) throw new Error("渠道绑定已改变");
      const members = this.host.members(link.room);
      for (const event of page.events) {
        if (event.destination !== link.destination) continue;
        if (event.deliveryId || event.self) {
          this.store.markDelivered(link.id, event.id, event.deliveryId ?? "");
          continue;
        }
        if (account.caps.receive === "mentions" && !event.mentionsSelf) continue;
        const route = incoming(link, event, !link.cursor, members);
        if (!route || this.store.hasDelivered(link.id, event.id)) continue;
        const id = "in:" + hash(link.id, event.id);
        if (!this.store.recordIncoming(id, link.id, event.id, event.threadId)) continue;
        const label = account.name + " · " + link.name;
        this.host.receive(link.room, { id, kind: "user", content: event.text, createdAt: event.at,
          source: { kind: "channel", label, author: event.author.name, authorId: event.author.id, bindingId: link.id,
            remoteId: event.id, threadId: event.threadId, mentioned: event.mentionsSelf } }, route.targets, route.coordinate);
        if (route.forward) for (const target of this.store.links(link.room)) {
          if (target.id !== link.id && target.direction === "sync")
            this.enqueue(target, id, "[" + label + "] " + event.author.name + "：" + event.text);
        }
      }
      this.store.put({ ...link, cursor: page.cursor, error: undefined, updated: Date.now() });
    });
    if (page.events.length || link.error || !link.updated) this.changed(link.room);
  }
  private async flush(item: Outbox) {
    const link = this.store.links(item.room).find(l => l.id === item.link);
    const auto = item.message.startsWith("in:");
    const source = auto ? this.store.inbox(item.message) : null;
    if (!link || link.direction === "receive" || (auto && (link.direction !== "sync" ||
        !this.store.links(item.room).some(l => l.id === source?.link && l.direction === "sync")))) {
      this.store.dropDelivery(item.id);
      return;
    }
    const now = Date.now();
    if (!this.store.claim(item.id, item.state, now, now + 30000)) return;
    const receipts = this.account(link.connection).caps.receipts;
    try {
      this.host.members(link.room);
      const client = this.provider(link.connection);
      const receipt = item.state !== "pending" ? await client.receipt(item.id, item.remote) : await client.send(item.payload);
      const due = receipts && (receipt.status === "accepted" || (receipt.status === "unknown" && client.onReceipt))
        ? Date.now() + 10000 : Number.MAX_SAFE_INTEGER;
      this.store.settle(item.id, receipt.status, receipt.remoteId, due);
    } catch (error) {
      if (!this.store.open) return;
      if (item.state === "pending" && error instanceof Error && "code" in error && error.code === "CHANNEL_NOT_SENT") {
        this.store.reschedulePending(item.id, Date.now() + 1000);
        return;
      }
      // A lost response must not cause a second send. Query the provider by delivery ID.
      this.store.markUnknown(item.id, receipts && (item.remote || this.clients.get(link.connection)?.onReceipt)
        ? Date.now() + 10000 : Number.MAX_SAFE_INTEGER);
    }
    this.changed(link.room);
  }
  private async flushPending(room:string) {
    const rows = this.store.pendingIn(room, Date.now());
    await Promise.all(rows.map(row => this.flush(row)));
  }
  async tick() {
    if (this.closed || !this.store.open) return;
    const links = this.store.links();
    this.reconcile(links);
    const run = async (key: string, fn: () => Promise<void>) => {
      if (this.pending.has(key)) return;
      this.pending.add(key);
      try { await fn(); } finally { this.pending.delete(key); }
    };
    const out = this.store.dueDeliveries(Date.now());
    await Promise.all([...out.map(item => run(item.id, () => this.flush(item))), ...links.map(link => run(link.id, async () => {
      if (link.direction === "send" || this.streams.has(link.id)) return;
      try {
        await this.read(link);
        if (!this.streams.has(link.id)) await this.flushPending(link.room);
      } catch {
        if (!this.closed && this.store.open && !link.error && this.store.links(link.room).some(l => JSON.stringify(l) === JSON.stringify(link)))
          this.store.put({ ...link, error: "同步失败，请检查插件和授权" });
      }
    }))]);
  }
}
