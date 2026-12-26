export const MOBILE_BOT_HOME = "agent-web-shell:mobile-bot-home:v1";
export const MOBILE_BOT_MORE = "agent-webapp:mobile-bot-more:v1";
export const MOBILE_BOT_SETTINGS = "agent-web-shell:mobile-bot-settings:v1";

export interface MobileBotHome {
  username: string;
  connected: boolean;
  accent: string;
  accentText: string;
  authMode?: "local" | "cloud";
  accountId?: string;
  activeNodeId?: string;
  activeNodeName?: string;
}
