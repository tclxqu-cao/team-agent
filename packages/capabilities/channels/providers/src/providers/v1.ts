import { z } from "zod";
import type { ChannelOperation, ChannelProvider, Delivery } from "@agent/channel-protocol";

const id = z.string().trim().min(1).max(300);
export const receipt = z.object({
  status: z.enum(["accepted", "delivered", "failed", "unknown"]), remoteId: id.optional(),
});
export const channelEventSchema = z.object({
  id, destination: id, author: z.object({ id, name: id, bot: z.boolean().optional() }),
  text: z.string().max(30000).refine(text => !!text.trim()), at: z.string().datetime({ offset: true }),
  mentionsSelf: z.boolean().optional(), targets: z.array(id).max(20).optional(),
  threadId: id.optional(), history: z.boolean().optional(), self: z.boolean().optional(),
  deliveryId: id.optional(),
});

export const eventPage = z.object({ events: z.array(channelEventSchema).max(100), cursor: id });
export function validateEndpoint(endpoint: string, secure: string, loopback: string) {
  const url = new URL(endpoint);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === secure || (local && url.protocol === loopback)))
    throw new Error("请使用加密渠道地址，非加密连接仅限本机回环地址");
  return url;
}

/** Transport-neutral validation. Both transports expose exactly the same v1 calls. */
export abstract class V1Provider implements ChannelProvider {
  protected abstract request<T extends z.ZodTypeAny>(op: ChannelOperation, schema: T, body?: unknown): Promise<z.output<T>>;
  capabilities() {
    return this.request("manifest", z.object({
      version: z.literal(1), name: id, receive: z.enum(["all", "mentions", "none"]),
      send: z.boolean(), echoIds: z.boolean(), receipts: z.boolean().optional(), qr: z.boolean().optional(),
    }));
  }
  authorize(ticket?: string) {
    return this.request("auth/qr", z.object({
      ticket: id, status: z.enum(["waiting", "confirming", "connected", "expired"]),
      qr: z.string().max(500000).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/).optional(),
      token: z.string().min(1).max(8000).optional(),
    }), { ticket });
  }
  directory(query: string, cursor?: string) {
    return this.request("directory", z.object({
      items: z.array(z.object({ id, kind: z.enum(["group", "person", "service"]), name: id })).max(200),
      next: id.optional(),
    }), { query, cursor });
  }
  read(destination: string, cursor?: string) {
    return this.request("events", eventPage, { destination, cursor });
  }
  send(delivery: Delivery) { return this.request("messages", receipt, delivery); }
  receipt(deliveryId: string) { return this.request("receipts", receipt, { deliveryId }); }
}
