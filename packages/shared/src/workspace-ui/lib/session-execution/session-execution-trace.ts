import type { ChatMessage } from "../../stores/agentStore";
import { validCompletionDurationMs } from "../messages/message-actions";
import { executionActivityRows } from "./execution-activity-blocks";

export interface SessionExecutionGroup {
  id: string;
  turnId: string;
  nativeTurnId?: string;
  segmentIndex?: number;
  messages: ChatMessage[];
  isRunning: boolean;
  durationMs?: number;
}

export type SessionExecutionMessage = ChatMessage & { executionGroup?: SessionExecutionGroup };

export type ExecutionBoundary = "steer" | "next-turn";

// A resolved card replaces the user's reply in the transcript, often retaining
// the assistant role. Pending questions do not interrupt the running clock.
function isAcceptedInput(message: ChatMessage): boolean {
  return !message.isQueued && !message.isCompactionSummary && message.sendState !== "failed" && message.sendState !== "unconfirmed"
    && (message.askUser ? !!message.askUser.answered : message.role === "user");
}

/** Stop at the accepted input, even if its first tool event hasn't arrived yet. */
export function executionInputBoundaries(messages: readonly SessionExecutionMessage[]) {
  const boundaries = new Map<string, ExecutionBoundary>();
  let input: ChatMessage | undefined;
  let nextTrace: ChatMessage["executionTrace"];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isAcceptedInput(message)) {
      input = message;
    } else if (message.executionTrace || message.executionGroup) {
      if (input) {
        // Native ownership wins over the optimistic steering flag once available.
        const owner = input.presentation?.executionTrace?.turnId ?? nextTrace?.turnId;
        let continues = input.isSteered || input.askUser?.answered;
        if (message.executionTrace && owner) {
          continues = message.executionTrace.turnId === owner;
        } else if (message.executionGroup?.nativeTurnId && input.presentation?.executionTrace) {
          continues = message.executionGroup.nativeTurnId === input.presentation.executionTrace.turnId;
        }
        boundaries.set(message.id, continues ? "steer" : "next-turn");
      }
      nextTrace = message.executionTrace;
      // Multiple ordinary blocks (e.g. across compaction) share one clock.
      if (message.executionTrace) input = undefined;
    }
  }
  return boundaries;
}

export function sessionExecutionTraceProps(group: SessionExecutionGroup, timedTurns: Set<string>) {
  if (!group.isRunning && !executionActivityRows(group.messages).length) return null;
  const segment = JSON.stringify([group.turnId, group.segmentIndex ?? 0]);
  const showWorkDuration = !timedTurns.has(segment);
  timedTurns.add(segment);
  return { group, showWorkDuration };
}

export function sessionExecutionActivity(messages: readonly SessionExecutionMessage[], running: boolean):
  { kind: "none" } | { kind: "pending" } | { kind: "message"; messageId: string } {
  if (!running) return { kind: "none" };
  const last = messages.findLast((message) => !message.isQueued && message.role !== "tool" && !message.isCompactionSummary);
  if (!last || last.role === "user") return { kind: "pending" };
  if (last.askUser) return { kind: last.askUser.answered || last.askUser.cancelled ? "pending" : "none" };
  if (last.presentation?.agentMessagePhase === "final_answer") return { kind: "none" };
  if (last.executionTrace?.turnId.startsWith("engine-frozen:")) return { kind: "none" };
  if (last.executionGroup && !last.executionGroup.isRunning) return { kind: "pending" };
  return last.executionTrace || last.executionGroup || last.toolCalls?.length || last.presentation?.reasoning?.length
    ? { kind: "message", messageId: last.id } : { kind: "none" };
}

function isExecutionMessage(message: ChatMessage): boolean {
  return message.role === "assistant" && !message.askUser && !message.widget
    && message.name !== "__thread_switch__"
    && !message.isCompactionSummary && !message.executionTrace && !message.images?.length
    && !message.presentation?.attachments?.length && !message.agentName;
}

function hasExecutionContent(message: ChatMessage): boolean {
  return Boolean(message.content.trim() || message.toolCalls?.length
    || message.presentation?.reasoning?.some((section) => section.text.trim()));
}

export function startsExecutionTurn(message: ChatMessage): boolean {
  return message.role === "user" && !message.isCompactionSummary
    && !message.isQueued && !message.isSteered;
}

function codexCommentaryId(message: ChatMessage): string | undefined {
  const id = message.presentation?.nativeMessageId ?? message.id;
  return message.role === "assistant" && message.presentation?.agentMessagePhase === "commentary"
    && id.startsWith("codex-trace:") ? id : undefined;
}

/** Compatibility history renders commentary in place. Keep buffering live text in the store. */
function reconcileCodexCommentary(messages: readonly ChatMessage[]): readonly ChatMessage[] {
  const history = new Map<string, string>();
  for (const message of messages) {
    const id = codexCommentaryId(message);
    if (id && !message.executionTrace) history.set(id, message.content);
  }
  if (!history.size) return messages;

  const projected = messages.map((message) => {
    const trace = message.executionTrace;
    if (!trace?.liveMessages?.length) return message;
    const liveMessages = trace.liveMessages.filter((live) => {
      const id = codexCommentaryId(live);
      const persisted = id && history.get(id);
      if (!id || persisted === undefined) return true;
      if (live.content.length > persisted.length && live.content.startsWith(persisted)) {
        history.set(id, live.content);
      }
      return false;
    });
    return liveMessages.length === trace.liveMessages.length
      ? message : { ...message, executionTrace: { ...trace, liveMessages } };
  });
  return projected.map((message) => {
    const id = codexCommentaryId(message);
    const text = id && history.get(id);
    return !message.executionTrace && text !== undefined && text !== message.content
      ? { ...message, content: text } : message;
  });
}

/** Group by message semantics. Runtime adapters retain ownership of native history. */
export function groupSessionExecutionMessages(
  source: readonly ChatMessage[],
  isRunning: boolean,
): SessionExecutionMessage[] {
  const messages = reconcileCodexCommentary(source).filter((message) => {
    const owner = message.presentation?.executionTrace;
    // The core page retains the checkpoint's history ID. The owning trace
    // renders it in order with the native work before and after the checkpoint.
    return !(message.isCompactionSummary && owner && source.some((entry) => (
      entry.executionTrace?.turnId === owner.turnId
      && (entry.executionTrace.segmentIndex ?? 0) === (owner.segmentIndex ?? 0)
    )));
  });
  const result: SessionExecutionMessage[] = [];
  let index = 0;
  while (index < messages.length) {
    const user = messages[index++];
    const anchored = startsExecutionTurn(user);
    const owner = user.presentation?.executionTrace?.turnId ?? user.historyPrefixId;
    // Fold a prefix only with native ownership or a verified complete-history scope.
    const ownedPrefix = !anchored && isExecutionMessage(user) && Boolean(owner);
    if (anchored || !ownedPrefix) result.push(user);
    if (!anchored && !ownedPrefix) continue;
    const start = ownedPrefix ? index - 1 : index;
    let end = index;
    while (end < messages.length && !startsExecutionTurn(messages[end]) && messages[end].name !== "__thread_switch__") {
      const nextOwner = messages[end].presentation?.executionTrace?.turnId;
      if (owner && nextOwner && owner !== nextOwner) break;
      end++;
    }
    const turn = messages.slice(start, end);
    // A lazy trace already owns this turn's progress. Preserve its data and anchors.
    if (turn.some((message) => message.executionTrace)) {
      result.push(...turn);
      index = end;
      continue;
    }
    const turnMessages = anchored ? [user, ...turn] : turn;
    const durationMs = turnMessages.reduceRight<number | undefined>((duration, message) => (
      duration ?? validCompletionDurationMs(message.presentation?.completionDurationMs)
    ), undefined) ?? turnMessages.reduceRight<number | undefined>((duration, message) => (
      duration ?? validCompletionDurationMs(message.presentation?.runResult?.durationMs)
    ), undefined);
    const running = isRunning && end === messages.length && durationMs === undefined;
    const isAnswer = (message: ChatMessage) => (
      isExecutionMessage(message) && Boolean(message.content.trim())
      && !message.toolCalls?.length && message.presentation?.agentMessagePhase !== "commentary"
    );
    const explicitFinal = turn.findLastIndex((message) => (
      isAnswer(message) && message.presentation?.agentMessagePhase === "final_answer"
    ));
    const lastOutput = turn.findLastIndex((message) => (
      isExecutionMessage(message) && Boolean(message.content.trim() || message.toolCalls?.length)
    ));
    const finalIndex = explicitFinal >= 0 ? explicitFinal
      : !running && lastOutput >= 0 && isAnswer(turn[lastOutput]) ? lastOutput : -1;
    const turnId = `session-execution:${owner ?? user.id}`;
    // Compatibility pages can start at a steer without an isSteered flag.
    // Its clock and React key must survive prepending the rest of the turn.
    const initialSegment = user.presentation?.executionTrace?.segmentIndex ?? 0;
    const blockPrefix = initialSegment ? `${turnId}:segment:${initialSegment}` : turnId;
    let pending: ChatMessage[] = [];
    let block = 0;
    let segmentIndex = initialSegment;
    const flush = () => {
      if (pending.length === 0) return;
      const id = `${blockPrefix}:${block++}`;
      result.push({
        id, role: "assistant", content: "", timestamp: user.timestamp,
        executionGroup: { id, turnId, nativeTurnId: user.presentation?.executionTrace?.turnId,
          segmentIndex, messages: pending, isRunning: running, durationMs },
      });
      pending = [];
    };
    turn.forEach((message, turnIndex) => {
      if (!isExecutionMessage(message)) {
        // Questions, widgets, compaction and engine boundaries remain visible and ordered.
        flush();
        if (isAcceptedInput(message) && (message.isSteered || message.askUser?.answered)) segmentIndex++;
        result.push(message);
        return;
      }
      if (turnIndex === finalIndex) {
        const reasoning = message.presentation?.reasoning;
        if (reasoning?.some((section) => section.text.trim())) {
          pending.push({
            ...message, id: `${message.id}:reasoning`, content: "",
            presentation: { reasoning },
          });
        }
        flush();
        result.push(reasoning?.length
          ? { ...message, presentation: { ...message.presentation, reasoning: undefined } }
          : message);
      } else if (hasExecutionContent(message)) {
        pending.push(message.content.trim() ? {
          ...message,
          presentation: { ...message.presentation, agentMessagePhase: "commentary" },
        } : message);
      }
    });
    flush();
    index = end;
  }
  return result;
}
