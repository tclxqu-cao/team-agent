import type { AgentApi } from "./agent-api";

export type ChannelAccount = {
  id: string; name: string; waiting: boolean; provider?: string; connected?: boolean;
  caps: { name: string; receive: "mentions" | "all" | "none"; send: boolean; echoIds: boolean; members?: boolean; accountLabel?: string; supportsMentions?: boolean };
};
export type ChannelLink = {
  id?: string; name: string; destination: string; connection: string; kind?: "group" | "person" | "service";
  direction: "receive" | "reply" | "sync" | "send"; mentionsOnly?: boolean;
  coordinate?: boolean; trusted?: string[]; updated?: number; error?: string;
};
export type ChannelState = {
  accounts: ChannelAccount[]; links: ChannelLink[];
  deliveries: { id: string; link: string; message: string; state: string }[];
};
export type Directory = { items: { id: string; name: string; kind: "group" | "person" | "service"; canSend?: boolean }[]; next?: string };
export function channel<T = ChannelState>(input: Record<string, unknown>, api: AgentApi = window.agentApi) {
  return api.collaboration({ action: "channel", input }) as Promise<T>;
}
