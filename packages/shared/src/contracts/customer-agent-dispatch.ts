export function isCustomerAgentDispatchTool(name: string): boolean {
  return name === "dispatch_agent" || name === "spawn_agent";
}

export function readCustomerAgentDispatchResult(content?: string): {
  subSessionId: string;
  agentName: string;
  status: "running" | "completed" | "failed";
} | undefined {
  if (!content) return undefined;
  try {
    const result = JSON.parse(content);
    if (typeof result?.subSessionId === "string" && result.subSessionId
      && typeof result.agentName === "string" && result.agentName.trim()
      && (result.status === "running" || result.status === "completed" || result.status === "failed")) {
      return { subSessionId: result.subSessionId, agentName: result.agentName, status: result.status };
    }
  } catch { /* A dispatch that did not create a session has no receipt. */ }
}
