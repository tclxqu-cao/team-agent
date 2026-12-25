import type { ChatMessage } from "../../stores/agentStore";

/**
 * Resolve the originating tool call id for an ask_user event. Prefers explicit
 * toolCallId and falls back to Harness questionId encoding ([sessionId, kind, requestId, itemId]).
 */
export function questionEventToolCallId(event: { type?: string; questionId?: string; toolCallId?: string }): string | undefined {
  if (event.type !== "ask_user") return undefined;
  if (event.toolCallId) return event.toolCallId;
  const id = event.questionId;
  if (id?.startsWith("harness:")) {
    try {
      const base64 = id.slice("harness:".length).replace(/-/g, "+").replace(/_/g, "/");
      const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
      const bytes = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
      const parts: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (Array.isArray(parts) && parts.length === 4 && parts[1] === "question" && typeof parts[2] === "string" && parts[2]) return parts[2];
    } catch { /* Fall through when questionId is not a valid Harness envelope. */ }
  }
  return undefined;
}

/**
 * Place inline question cards immediately after the transcript message owning
 * their originating tool call. Multiple questions from one call keep event order.
 * Returns the original array reference when no card needs to move.
 */
export function anchorInlineQuestionMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const ownerByToolCallId = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.askUser) return;
    for (const call of message.toolCalls ?? []) {
      if (call.id && !ownerByToolCallId.has(call.id)) ownerByToolCallId.set(call.id, index);
    }
  });

  const movingIndices = new Set<number>();
  const buckets = new Map<number, ChatMessage[]>();
  messages.forEach((message, index) => {
    const toolCallId = message.askUser?.toolCallId;
    if (!message.askUser || !toolCallId) return;
    const owner = ownerByToolCallId.get(toolCallId);
    if (owner === undefined || owner === index) return;
    movingIndices.add(index);
    const bucket = buckets.get(owner) ?? [];
    bucket.push(message);
    buckets.set(owner, bucket);
  });

  if (!movingIndices.size) return messages as ChatMessage[];

  const result: ChatMessage[] = [];
  messages.forEach((message, index) => {
    if (movingIndices.has(index)) return;
    result.push(message);
    const afterOwner = buckets.get(index);
    if (afterOwner) result.push(...afterOwner);
  });

  return result.every((message, index) => message === messages[index]) ? (messages as ChatMessage[]) : result;
}
