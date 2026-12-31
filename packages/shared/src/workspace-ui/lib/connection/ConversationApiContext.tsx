import { createContext, useContext } from "react";
import type { AgentApi } from "../../../contracts/agent-api";

export const ConversationApiContext = createContext<AgentApi | undefined>(undefined);

export function useConversationApi(): AgentApi {
  const scoped = useContext(ConversationApiContext);
  return scoped ?? (typeof window !== "undefined" ? window.agentApi : undefined)!;
}
