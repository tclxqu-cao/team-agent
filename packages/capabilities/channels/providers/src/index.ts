import type { ChannelProvider } from "@agent/channel-protocol";
import { MessageHubProvider } from "./providers/message-hub";
import { HttpProvider } from "./providers/http";
import { WebSocketProvider } from "./providers/websocket";
export { HttpProvider, WebSocketProvider, MessageHubProvider };
export { channelEventSchema } from "./providers/v1";

type Factory = (endpoint: string, token: string) => ChannelProvider;
export class ChannelRegistry {
  private readonly providers = new Map<string, Factory>([
    ["message-hub", (url, token) => new MessageHubProvider(url, token)],
    ["http", (url, token) => new HttpProvider(url, token)],
    ["websocket", (url, token) => new WebSocketProvider(url, token)],
  ]);
  register(name: string, factory: Factory) {
    if (!name || this.providers.has(name)) throw new Error("渠道类型重复");
    this.providers.set(name, factory);
  }
  open(name: string, endpoint: string, token: string) {
    const factory = this.providers.get(name);
    if (!factory) throw new Error("渠道未安装");
    return factory(endpoint, token);
  }
}
