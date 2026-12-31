import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { z } from "zod";
import type { ChannelClientFrame, ChannelNotSentError, ChannelOperation, EventSubscription, Receipt, Subscription } from "@agent/channel-protocol";
import { eventPage, receipt, V1Provider, validateEndpoint } from "../v1";

const id = z.string().min(1).max(300);
const serverFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("response"), id, result: z.unknown() }),
  z.object({ type: z.literal("error"), id }),
  z.object({ type: z.literal("receipt"), deliveryId: id, receipt }),
  z.object({ type: z.literal("events"), id, page: z.unknown() }),
]);

type Call = {
  frame: Extract<ChannelClientFrame, { type: "request" | "subscribe" }>;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  written: boolean;
};

/** One socket per connected account. The bridge owns the durable cursor and re-subscribes after disconnect. */
export class WebSocketProvider extends V1Provider {
  private readonly endpoint: URL;
  private socket?: WebSocket;
  private closed = false;
  private retryAt = 0;
  private failures = 0;
  private readonly requests = new Map<string, Call>();
  private readonly streams = new Map<string, EventSubscription>();
  private notify?: (deliveryId: string, receipt: Receipt) => void;

  constructor(endpoint: string, private readonly token: string) {
    super();
    this.endpoint = validateEndpoint(endpoint, "wss:", "ws:");
  }
  connected() { return this.socket?.readyState === WebSocket.OPEN; }
  onReceipt(listener: (deliveryId: string, receipt: Receipt) => void) { this.notify = listener; }

  private connection(): WebSocket {
    if (this.closed) throw new Error("渠道已关闭");
    if (this.socket) return this.socket;
    if (Date.now() < this.retryAt) throw new Error("渠道正在重新连接");
    const socket = new WebSocket(this.endpoint, {
      headers: this.token ? { Authorization: "Bearer " + this.token } : {},
      handshakeTimeout: 8000, followRedirects: false, maxPayload: 4_000_000, perMessageDeflate: false,
    });
    this.socket = socket;
    let heartbeat: NodeJS.Timeout | undefined;
    let alive = true;
    socket.on("open", () => {
      if (socket !== this.socket) return;
      heartbeat = setInterval(() => {
        if (!alive || socket.readyState !== WebSocket.OPEN) return socket.terminate();
        alive = false;
        socket.ping();
      }, 20000);
      heartbeat.unref();
      for (const call of this.requests.values()) this.sendFrame(socket, call.frame);
    });
    socket.on("pong", () => { alive = true; });
    socket.on("error", () => socket.terminate());
    socket.on("message", (data, binary) => {
      if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        if (binary) throw new Error("需要文本帧");
        const frame = serverFrame.parse(JSON.parse(data.toString()));
        if (frame.type === "receipt") {
          this.notify?.(frame.deliveryId, frame.receipt);
          return;
        }
        const call = this.requests.get(frame.id);
        if (frame.type === "error") {
          if (this.streams.has(frame.id)) this.rejectStream(socket, frame.id);
          else if (call) this.finish(call, new Error("WebSocket 渠道拒绝请求"));
        } else if (frame.type === "events") {
          const stream = this.streams.get(frame.id);
          if (!stream) return; // May have unsubscribed while the page was in flight.
          const parsed = eventPage.safeParse(frame.page);
          if (!parsed.success || parsed.data.events.some(e => e.destination !== stream.destination)) {
            return this.rejectStream(socket, frame.id);
          }
          try {
            stream.commit(parsed.data);
          } catch {
            // Keep healthy subscriptions alive and never acknowledge a failed commit.
            return this.rejectStream(socket, frame.id);
          }
          this.failures = 0;
          this.sendFrame(socket, {type:"ack", id:frame.id, cursor:parsed.data.cursor});
          if (call) this.finish(call);
        } else if (call?.frame.type === "request") {
          this.failures = 0;
          this.finish(call, undefined, frame.result);
        }
      } catch {
        // Reject the whole page; never advance past a malformed or uncommitted message.
        socket.terminate();
      }
    });
    socket.once("close", () => {
      clearInterval(heartbeat);
      if (socket !== this.socket) return;
      this.socket = undefined;
      this.retryAt = Date.now() + Math.min(30000, 500 * 2 ** Math.min(6, this.failures++));
      this.reset();
    });
    return socket;
  }

  private rejectStream(socket: WebSocket, id: string) {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.streams.delete(id);
    const call = this.requests.get(id);
    if (call) this.finish(call, new Error("订阅失败"));
    this.sendFrame(socket, {type:"unsubscribe", id});
    stream.disconnected();
  }

  private sendFrame(socket: WebSocket, frame: ChannelClientFrame) {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 4_000_000) {
      socket.terminate();
      return;
    }
    const call = this.requests.get(frame.id);
    if (call) call.written = true;
    socket.send(JSON.stringify(frame), error => { if (error) socket.terminate(); });
  }

  private finish(call: Call, error?: Error, value?: unknown) {
    clearTimeout(call.timer);
    this.requests.delete(call.frame.id);
    if (error) call.reject(error);
    else call.resolve(value);
  }
  private connectionError(frame: Call["frame"], written = false) {
    const error = new Error("WebSocket 渠道连接中断或授权失败");
    if (frame.type === "request" && frame.op === "messages" && !written) {
      const unsent: ChannelNotSentError = Object.assign(error, { code: "CHANNEL_NOT_SENT" as const });
      return unsent;
    }
    return error;
  }
  private reset() {
    for (const call of this.requests.values()) this.finish(call, this.connectionError(call.frame, call.written));
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of streams) stream.disconnected();
  }
  private call(frame: Call["frame"]) {
    return new Promise<unknown>((resolve, reject) => {
      let socket: WebSocket;
      try { socket = this.connection(); }
      catch { reject(this.connectionError(frame)); return; }
      const timer = setTimeout(() => {
        if (frame.type === "subscribe" && socket.readyState === WebSocket.OPEN) this.rejectStream(socket, frame.id);
        else socket.terminate();
      }, 10000);
      timer.unref();
      this.requests.set(frame.id, {frame, resolve, reject, timer, written:false});
      if (socket.readyState === WebSocket.OPEN) this.sendFrame(socket, frame);
    });
  }
  protected async request<T extends z.ZodTypeAny>(op: ChannelOperation, schema: T, body: unknown = {}): Promise<z.output<T>> {
    const result = await this.call({type:"request", id:randomUUID(), op, body});
    const parsed = schema.safeParse(result);
    if (!parsed.success) throw new Error("WebSocket 渠道未按协议 v1 返回数据");
    return parsed.data;
  }
  subscribe(input: EventSubscription): Subscription {
    const id = randomUUID();
    this.streams.set(id, input);
    const ready = this.call({type:"subscribe", id, destination:input.destination, cursor:input.cursor})
      .then(() => undefined, error => { this.streams.delete(id); throw error; });
    return { ready, close: () => {
      if (!this.streams.delete(id)) return;
      const pending = this.requests.get(id);
      if (pending) this.finish(pending, new Error("已取消订阅"));
      if (this.socket?.readyState === WebSocket.OPEN) this.sendFrame(this.socket, {type:"unsubscribe", id});
    }};
  }
  close() {
    this.closed = true;
    const socket = this.socket;
    this.socket = undefined;
    this.reset();
    socket?.terminate();
  }
}
