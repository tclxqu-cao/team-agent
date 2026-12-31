import type { AgentType, NativeAgentType } from "@agent/core";

export const PERSONAL_AGENT_SESSION_ID = "personal-agent";
export const PERSONAL_AGENT_SESSION_PREFIX = "personal-agent:";
export const PERSONAL_AGENT_AVATAR_EDGE = 128;
export const PERSONAL_AGENT_AVATAR_MAX_LENGTH = 96 * 1024;
export const PERSONAL_AGENT_AVATAR_PREFIX = "data:image/png;base64,";

export function isPersonalAgentSessionId(id: unknown): id is typeof PERSONAL_AGENT_SESSION_ID | `${typeof PERSONAL_AGENT_SESSION_PREFIX}${string}` {
  return typeof id === "string" && (id === PERSONAL_AGENT_SESSION_ID || id.startsWith(PERSONAL_AGENT_SESSION_PREFIX));
}

export interface BotLocalTools {
  shell: boolean;
  read: boolean;
  write: boolean;
  mode: "request-approval" | "full-access";
  /** Additional directories for file tools. Shell runs with the host account. */
  directories: string[];
}

export const DEFAULT_BOT_LOCAL_TOOLS: BotLocalTools = {
  shell: true, read: true, write: true, mode: "full-access", directories: [],
};

export interface PersonalAgentProfile {
  name: string;
  avatarDataUrl?: string;
  modelProfileId?: string;
  conversationEngine?: AgentType;
  instructions: string;
  memory: string;
  /** Profiles saved before this setting was added keep memory enabled. */
  memoryEnabled?: boolean;
  computerEnabled?: boolean;
  localTools?: BotLocalTools;
  delegationEnabled?: boolean;
  allowAgentDelegation?: boolean;
  allowAgentManagement?: boolean;
  /** Account policy stored on the default Bot. */
  allowAgentBotCreation?: boolean;
  deviceIds?: string[];
  agentTypes?: NativeAgentType[];
  dispatchPermissionMode?: "request-approval" | "full-access";
  /** Retained for compatibility with older Bot profiles. */
  projectIds: string[];
  skills: string[];
}

export const DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION = "full-access";

export const DEFAULT_BOT_CONVERSATION_ENGINE = "customer-agent" satisfies AgentType;

export const DEFAULT_PERSONAL_AGENT_TYPES: readonly NativeAgentType[] = ["codex"];

export interface PersonalAgentJob {
  id: string;
  projectId: string;
  task: string;
  sessionId?: string;
  deviceId?: string;
  status: "pending" | "queued" | "running" | "waiting_for_human" | "completed" | "failed" | "cancelled" | "needs_review";
  result?: string;
}

export interface PersonalAgentBot {
  id: string;
  name: string;
  avatarDataUrl?: string;
  modelProfileId?: string;
  conversationEngine?: AgentType;
  mainSessionId: string;
  projectIds: string[];
}

export interface PersonalAgentConversation {
  id: string;
  title: string;
  main: boolean;
}

export interface PersonalAgentConversationPage {
  items: PersonalAgentConversation[];
  nextCursor: string | null;
  canDelete?: boolean;
}

export interface PersonalAgentSettingsOptions {
  projects: { id: string; name: string; path: string }[];
  skills: string[];
  devices?: { id: string; name: string; online: boolean }[];
}

export interface PersonalAgentDirectory extends PersonalAgentSettingsOptions {
  bots: PersonalAgentBot[];
}

export interface PersonalAgentOverview extends PersonalAgentSettingsOptions {
  bot: PersonalAgentBot;
  profile: PersonalAgentProfile;
  conversations: PersonalAgentConversation[];
  jobs: PersonalAgentJob[];
}
