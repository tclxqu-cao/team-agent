import type { RunTerminalEvent, AgentEvent } from "@agent/core";
import type { UnifiedSessionSummary } from "../types.js";

export const BROKER_RESTART_MESSAGE = "Native runtime restarted; this turn was interrupted. You can send again.";

export function mergePendingSessionContext(
  discovered: UnifiedSessionSummary,
  pending: UnifiedSessionSummary,
): UnifiedSessionSummary {
  return {
    ...discovered,
    cwd: discovered.cwd || pending.cwd,
    projectId: discovered.projectId ?? pending.projectId,
  };
}

export function isMaterializedPendingSession(session: UnifiedSessionSummary): boolean {
  if (session.compatibility !== undefined) return false;
  return session.agentType !== "claude-code" || session.sourceLabel !== "Claude Code SDK";
}

export function supportsPersistedDraft(agentType: unknown): boolean {
  return agentType === "claude-code" || agentType === "qoder" || agentType === "zcode" || agentType === "workbuddy";
}

export function parsePendingSession(value: string): UnifiedSessionSummary | null {
  try {
    const parsed = JSON.parse(value) as Partial<UnifiedSessionSummary>;
    if (
      !supportsPersistedDraft(parsed.agentType)
      || typeof parsed.id !== "string"
      || typeof parsed.nativeSessionId !== "string"
      || typeof parsed.title !== "string"
      || typeof parsed.cwd !== "string"
      || typeof parsed.created !== "string"
      || typeof parsed.updated !== "string"
      || (parsed.status !== "idle" && parsed.status !== "running")
      || !["available", "owned-externally", "owned-by-customer-agent"].includes(parsed.occupancy ?? "")
      || typeof parsed.sourceLabel !== "string"
      || typeof parsed.canResume !== "boolean"
      || typeof parsed.canDelete !== "boolean"
    ) return null;
    return parsed as UnifiedSessionSummary;
  } catch {
    return null;
  }
}

export function parseAgentEvent(value: string): AgentEvent | null {
  try {
    const parsed = JSON.parse(value) as AgentEvent;
    return parsed && typeof parsed === "object" && typeof parsed.type === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function isTerminalEvent(event: AgentEvent): event is RunTerminalEvent {
  return event.type === "done" || event.type === "error" || event.type === "turn_aborted";
}
