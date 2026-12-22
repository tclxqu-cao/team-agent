import type { SessionForkPoint } from "@agent/core";
import type { ChatMessage, StreamEvent } from "../../stores/agentStore";

function predictionId(point?: SessionForkPoint): string | undefined {
  return point?.turnId ?? point?.messageId;
}

function isFinalReply(message: ChatMessage): boolean {
  const presentation = message.presentation;
  return message.role === "assistant" && !message.executionTrace && !message.isCompactionSummary
    && !message.askUser && !message.widget && !message.toolCalls?.length
    && (!presentation?.runResult || presentation.runResult.status === "completed")
    && presentation?.agentMessagePhase !== "commentary";
}

/** Engines without a native turn identity can still suggest an explicit next step locally. */
export function completedPrediction(event: StreamEvent, message?: ChatMessage) {
  if (event.type !== "done" || event._preserveActiveRun || event._nativeRecoveredFromSnapshot
    || event._ordinaryRecoveredFromSnapshot || (event.result && "status" in event.result && event.result.status !== "completed")) return;
  const assistant = message?.role === "assistant" ? message : undefined;
  if (assistant && !isFinalReply(assistant)) return;
  const reply = event.finalText?.trim() || assistant?.content.trim();
  const nativeId = event.composerTurnId ?? assistant?.presentation?.composerTurnId
    ?? predictionId(event.forkPoint ?? assistant?.presentation?.forkPoint);
  const turnId = nativeId ?? event._nativeRunId ?? event.runId ?? event._runId ?? assistant?.id;
  if (turnId && reply) return { turnId, reply, localOnly: !nativeId };
}

/** Never walk back past a new input or an unfinished turn to find a suggestion. */
export function latestPredictionTurn(messages: readonly ChatMessage[]): string | undefined {
  const last = messages.at(-1);
  if (!last || !isFinalReply(last) || !last.content.trim() || messages.some(message => message.isQueued)) return;
  return last.presentation?.composerTurnId ?? predictionId(last.presentation?.forkPoint);
}

/** Use only a follow-up already stated by the assistant when native predictions are unavailable. */
export function followUpFromReply(reply: string): string | null {
  const lines = reply.slice(-8_000).replace(/```[\s\S]*?(?:```|$)/g, "").split("\n").reverse();
  for (const line of lines) {
    const text = line.trim().replace(/^(?:[-*] |\d+\. )/, "").replace(/\*\*|__/g, "");
    const chinese = /^(?:如果你?(?:需要|愿意|想继续)[，,\s]*)?(?:(?:下一步|接下来)(?:我?可以|建议|需要)?|首次需要|我可以|建议先)[：:，,\s]*(.+)/.exec(text);
    const english = /^(?:if you(?:'d like| want),?\s+)?(?:(?:the )?next step(?:\s+is\s+to|\s+would\s+be\s+to|\s*[:–—-])|i can)\s+(.+)/i.exec(text);
    const action = (chinese ?? english)?.[1]?.split(/(?<=[。！？])|(?<=[.!?])\s+/)[0].trim();
    if (!action || action.length < 5 || action.length > 220 || /[?？]$/.test(action)) continue;
    if (chinese) return `请${action.replace(/^请/, "")}`;
    return action.charAt(0).toUpperCase() + action.slice(1);
  }
  return null;
}
