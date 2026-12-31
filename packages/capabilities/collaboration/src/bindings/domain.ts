import { z } from "zod";
import type { Capabilities, ChannelEvent } from "@agent/channel-protocol";
export const id = z.string().trim().min(1).max(300);
export const binding = z.object({
  connection: id, destination: id, name: id, kind: z.enum(["group", "person", "service"]).optional(),
  direction: z.enum(["receive", "reply", "sync", "send"]),
  mentionsOnly: z.boolean().default(false),
  trusted: z.array(id).max(100).default([]),
  coordinate: z.boolean().default(false),
});
export type Binding = z.infer<typeof binding>;
export function validateBinding(input: Binding, caps: Capabilities) {
  if (input.direction !== "receive" && !caps.send) throw new Error("渠道没有发消息权限");
  if (input.direction !== "send" && caps.receive === "none") throw new Error("渠道不支持收消息");
  if (input.mentionsOnly && caps.supportsMentions === false) throw new Error("设备未提供接入账号 ID，无法按 @ 筛选");
  if (input.direction === "sync" && !caps.echoIds) throw new Error("此渠道不能可靠识别回流，无法自动同步");
}

export function incoming(input: Binding, event: ChannelEvent, initial: boolean, members: { id: string; name: string }[]) {
  if (input.direction === "send" || input.destination !== event.destination || event.self || event.deliveryId ||
      (input.mentionsOnly && !event.mentionsSelf)) return;
  const live = !initial && !event.history && !event.author.bot;
  const allowed = live && input.trusted.includes(event.author.id);
  const targets = allowed ? members.filter(m => event.targets?.includes(m.id) ||
    (!event.targets?.length && members.filter(other => m.name === other.name).length === 1 &&
      event.text.split(/\s+/).includes("@" + m.name))).map(m => m.id) : [];
  return { targets, coordinate: allowed && input.coordinate && !targets.length, forward: live && input.direction === "sync" };
}
