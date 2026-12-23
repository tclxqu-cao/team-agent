import type { AgentType } from "@agent/core/browser";
export interface NativeSessionViewState {
  agentType?: AgentType;
  status?: "active" | "idle" | "running" | "completed" | "failed";
  occupancy?: "available" | "owned-by-customer-agent" | "owned-externally";
  occupancyRevision?: number;
  snapshotRunId?: string | null;
  snapshotTurnId?: string | null;
  snapshotRunStatus?: "active" | "terminal" | null;
  snapshotRunStartedAt?: number;
}

/** History navigation defers transcript updates, never run lifecycle updates. */
export function shouldDeferAnchoredSessionEvent(type: string): boolean {
  return !["run_admitted", "done", "error", "turn_aborted", "goal_updated", "goal_cleared"].includes(type);
}

export function isNativeRuntimeSelection(
  session: NativeSessionViewState | null | undefined,
  activeAgentType: NonNullable<NativeSessionViewState["agentType"]>,
): boolean {
  return (session?.agentType ?? activeAgentType) !== "customer-agent";
}

export function isActiveNativeSession(session: NativeSessionViewState | null | undefined): boolean {
  return session?.agentType !== undefined
    && session.agentType !== "customer-agent"
    && session.status === "running";
}

export function isObservedNativeRun(session: NativeSessionViewState | null | undefined): boolean {
  return isActiveNativeSession(session) && (session?.occupancy === "owned-externally"
    || (session?.agentType === "copilot" && session?.occupancy === "available"));
}

export interface NativeRunObservation {
  sessionId: string;
  running: boolean;
  occupancy?: NativeSessionViewState["occupancy"];
  occupancyRevision?: number;
  controllableRunId?: string;
  turnId?: string;
  startedAt?: number;
}

export function getNativeRunObservation(sessionId: string, session: NativeSessionViewState): NativeRunObservation {
  const running = isActiveNativeSession(session);
  const controllableRunId = running
    && session.occupancy === "owned-by-customer-agent"
    && session.snapshotRunStatus === "active"
    ? session.snapshotRunId ?? undefined
    : undefined;
  return {
    sessionId, running, occupancy: session.occupancy, occupancyRevision: session.occupancyRevision, controllableRunId,
    ...(controllableRunId ? { turnId: session.snapshotTurnId ?? undefined, startedAt: session.snapshotRunStartedAt } : {}),
  };
}

export function resolveNativeSessionOccupancy(
  summary: NativeSessionViewState | undefined,
  sessionId: string | null,
  observation: NativeRunObservation | null,
): NativeSessionViewState["occupancy"] {
  if (observation?.sessionId === sessionId && observation.occupancy !== undefined
    && (observation.occupancyRevision ?? 0) >= (summary?.occupancyRevision ?? 0)) {
    return observation.occupancy;
  }
  return summary?.occupancy;
}

/** Detail polling is fresher than a cached sidebar summary; local runs retain priority. */
export function isNativeRunVisible(
  session: NativeSessionViewState | null | undefined,
  sessionId: string | null,
  locallyRunning: boolean,
  observation: NativeRunObservation | null,
): boolean {
  return locallyRunning || (observation?.sessionId === sessionId
    ? observation.running : isActiveNativeSession(session));
}

export function shouldRestoreLocalNativeRun(session: NativeSessionViewState | null | undefined): boolean {
  return isActiveNativeSession(session) && !isObservedNativeRun(session);
}

export function shouldRestoreCustomerAgentRun(session: NativeSessionViewState | null | undefined): boolean {
  return session?.agentType === "customer-agent" && session.status === "active";
}

export function shouldQueueMessageForActiveRun(
  sessionId: string | null,
  isLocallyRunning: boolean,
  observation: NativeRunObservation | null,
): boolean {
  return isLocallyRunning || Boolean(observation?.sessionId === sessionId && observation.controllableRunId);
}

export function shouldFollowNativeHistory(
  session: NativeSessionViewState | null | undefined,
  targetSessionId: string | null,
  _runningSessionId: string | null,
): boolean {
  return Boolean(targetSessionId && session && session.agentType !== "customer-agent");
}

export function shouldPollNativeHistoryFallback(session: NativeSessionViewState | null | undefined, observerAvailable = true): boolean {
  return !observerAvailable || session?.agentType === "customer-agent"
    || session?.agentType === "deepseek-harness"
    || prefersNativeHistoryPolling(session)
    || session?.occupancy === "owned-externally"
    || session?.status === "running";
}

/** These runtimes have no transcript watcher; idle does not mean unchanged. */
export function prefersNativeHistoryPolling(session: NativeSessionViewState | null | undefined): boolean {
  return session?.agentType === "qoder" || session?.agentType === "zcode" || session?.agentType === "workbuddy" || session?.agentType === "copilot";
}
