import type { ChatMessage } from "../../stores/agentStore";
import { validCompletionDurationMs } from "../messages/message-actions";

/** A resumed broker run can keep its native turn ID after the previous run ended. */
export function codexExecutionTraceTiming(
  traceTurnId: string,
  latestActiveTrace: boolean,
  durationMs?: number,
  runningTurn?: { turnId?: string; startedAt?: number },
) {
  const matchesRunningTurn = runningTurn?.turnId === traceTurnId;
  const isRunning = latestActiveTrace && (matchesRunningTurn || durationMs === undefined);
  return {
    isRunning,
    durationMs: isRunning ? undefined : durationMs,
    runStartedAt: isRunning && matchesRunningTurn ? runningTurn?.startedAt : undefined,
  };
}

/** Attach authoritative completion timing to the trace before each final answer. */
export function codexExecutionTurnDurations(messages: readonly ChatMessage[]): Map<string, number> {
  const durations = new Map<string, number>();
  let turnId: string | undefined;
  for (const message of messages) {
    if (message.role === "user" && !message.isQueued && !message.isCompactionSummary) {
      turnId = message.presentation?.executionTrace?.turnId ?? (message.isSteered ? turnId : undefined);
    }
    if (message.executionTrace) turnId = message.executionTrace.turnId;
    if ((message.role !== "assistant" && message.role !== "user") || message.executionTrace) continue;
    const duration = validCompletionDurationMs(message.presentation?.completionDurationMs)
      ?? validCompletionDurationMs(message.presentation?.runResult?.durationMs);
    const owner = message.presentation?.executionTrace?.turnId ?? turnId;
    if (owner && duration !== undefined) durations.set(owner, duration);
  }
  return durations;
}
