export interface NativeStreamCursor {
  runId?: string;
  sequence: number;
}

interface NativeFinalAnswerSnapshot {
  runId: string;
  sequence: number;
}

/** Keeps replay positions and final-answer coverage scoped to the correct native turn. */
export class NativeStreamState {
  private readonly nativeStreamCursors = new Map<string, NativeStreamCursor>();
  private readonly nativeFinalAnswerSnapshots = new Map<string, NativeFinalAnswerSnapshot>();
  private readonly nativeRunIdentities = new Map<string, { current: string; retired: Set<string> }>();

  cursor(sessionId: string): NativeStreamCursor | undefined {
    return this.nativeStreamCursors.get(sessionId);
  }

  retired(sessionId: string, runId: string): boolean {
    return this.nativeRunIdentities.get(sessionId)?.retired.has(runId) ?? false;
  }

  track(sessionId: string, runId?: string): boolean {
    if (runId) {
      const identity = this.nativeRunIdentities.get(sessionId);
      if (identity?.retired.has(runId)) return false;
      if (identity && identity.current !== runId) {
        identity.retired.add(identity.current);
        identity.current = runId;
      } else if (!identity) {
        this.nativeRunIdentities.set(sessionId, { current: runId, retired: new Set() });
      }
    }
    return true;
  }

  rememberCursor(sessionId: string, sequence: number, runId?: string): void {
    const previous = this.nativeStreamCursors.get(sessionId);
    const sameRun = previous && (
      previous.runId === runId
      || !runId
    );
    if (sameRun && sequence < previous.sequence) return;
    const resolvedRunId = runId ?? previous?.runId;
    this.nativeStreamCursors.set(sessionId, {
      sequence,
      ...(resolvedRunId ? { runId: resolvedRunId } : {}),
    });
  }

  acceptEvent(sessionId: string, sequence: number, runId?: string): boolean {
    const previous = this.nativeStreamCursors.get(sessionId);
    const sameRun = previous && (
      previous.runId === runId
      || !runId
    );
    if (sameRun && sequence <= previous.sequence) return false;
    this.rememberCursor(sessionId, sequence, runId);
    return true;
  }

  matchesHistoryTurn(session: Record<string, unknown>): boolean {
    if (typeof session.snapshotTurnId !== "string" || !session.snapshotTurnId || !Array.isArray(session.messages)) return true;
    const latestUser = (session.messages as Array<{
      role?: unknown;
      presentation?: { executionTrace?: { turnId?: unknown } };
    }>).slice().reverse().find((message) => message?.role === "user");
    const turnId = latestUser?.presentation?.executionTrace?.turnId;
    // A retained broker run can be terminal while Codex Desktop is already
    // running another turn. Its replay cursor belongs only to its native turn.
    return typeof turnId !== "string" || turnId === session.snapshotTurnId;
  }

  containsTailFinalAnswer(messages: unknown): boolean {
    if (!Array.isArray(messages)) return false;
    let lastUserIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (
        typeof message === "object"
        && message !== null
        && (message as { role?: unknown }).role === "user"
      ) {
        lastUserIndex = index;
        break;
      }
    }
    return messages.slice(lastUserIndex + 1).some((message) => {
      if (typeof message !== "object" || message === null) return false;
      const candidate = message as {
        role?: unknown;
        presentation?: { agentMessagePhase?: unknown };
      };
      return candidate.role === "assistant"
        && candidate.presentation?.agentMessagePhase === "final_answer";
    });
  }

  rememberFinalAnswer(sessionId: string, sequence: number, runId: string): void {
    const previous = this.nativeFinalAnswerSnapshots.get(sessionId);
    if (previous?.runId === runId && previous.sequence >= sequence) return;
    this.nativeFinalAnswerSnapshots.set(sessionId, { runId, sequence });
  }

  coversFinalAnswer(
    sessionId: string,
    event: Record<string, unknown>,
    sequence: number,
    runId?: string,
  ): boolean {
    const snapshot = this.nativeFinalAnswerSnapshots.get(sessionId);
    if (!snapshot || !runId) return false;
    return event.type === "text_chunk"
      && event.messagePhase === "final_answer"
      && snapshot.runId === runId
      && sequence <= snapshot.sequence;
  }
}
