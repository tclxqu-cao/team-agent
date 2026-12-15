export const CUSTOMER_AGENT_ACTIVE_RUN_KEY = "customerAgentActiveRun";

export interface CustomerAgentRunMarker {
  source?: "user" | "goal";
  runId: string;
  eventStart: number;
  startedAt: string;
  /** Index of the owning user message, retained across sequential agents. */
  messageStart?: number;
  /** First message belonging to the current sequential agent's projection. */
  fragmentMessageStart?: number;
}

export function readCustomerAgentRunMarker(metadata: Record<string, unknown>): CustomerAgentRunMarker | null {
  const value = metadata[CUSTOMER_AGENT_ACTIVE_RUN_KEY];
  if (!value || typeof value !== "object") return null;
  const marker = value as Partial<CustomerAgentRunMarker>;
  return typeof marker.runId === "string"
    && Number.isSafeInteger(marker.eventStart)
    && (marker.eventStart ?? -1) >= 0
    && typeof marker.startedAt === "string"
    ? marker as CustomerAgentRunMarker
    : null;
}
