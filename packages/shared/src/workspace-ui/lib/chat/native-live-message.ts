import type { AgentEvent } from "@agent/core";
import { mergeNativeTextDelta, mergeReasoningSummaryDelta } from "@agent/core/browser";
import type { ChatMessage } from "../../stores/agentStore";

type NativeLiveEvent = Extract<AgentEvent, { type: "text_chunk" | "reasoning_summary_delta" | "tool_call" }>;

export function insertNativeMessage(messages: ChatMessage[], message: ChatMessage): ChatMessage[] {
  const parent = message.presentation?.nativeParentMessageId;
  const owner = parent ? messages.findIndex(row => row.role === "user" && row.presentation?.nativeMessageId === parent) : -1;
  const next = owner < 0 ? -1 : messages.findIndex((row, i) => i > owner && row.role === "user");
  return next < 0 ? [...messages, message] : [...messages.slice(0, next), message, ...messages.slice(next)];
}

/** Match the native history's turn/part identity instead of appending into another part. */
export function applyNativeLiveMessage(
  messages: ChatMessage[],
  event: NativeLiveEvent,
  now = Date.now(),
): ChatMessage[] | null {
  const partId = event.type === "tool_call" ? `${event.toolCall.id}:call` : event.itemId;
  const id = event.nativeMessageId ?? (event.turnId && partId ? `${event.turnId}:${partId}` : undefined);
  if (!id) return null;
  const index = messages.findIndex(message => message.id === id || message.presentation?.nativeMessageId === id);
  const previous = index >= 0 ? messages[index] : undefined;
  let message: ChatMessage = previous ?? { id, role: "assistant", content: "", timestamp: now,
    ...(event.nativeMessageId ? { awaitingHistory: true } : {}),
    presentation: { nativeMessageId: id, nativeParentMessageId: event.nativeParentMessageId } };
  if (event.type === "text_chunk") message = { ...message, content: mergeNativeTextDelta(message.content, event.text, event.nativeTextOffset) };
  else if (event.type === "reasoning_summary_delta") message = {
    ...message,
    presentation: { ...message.presentation, reasoning: mergeReasoningSummaryDelta(message.presentation?.reasoning, event) },
  };
  else message = {
    ...message,
    toolCalls: [{ ...previous?.toolCalls?.find(tool => tool.id === event.toolCall.id), ...event.toolCall }],
  };
  if (index < 0) return insertNativeMessage(messages, message);
  return messages.map((entry, entryIndex) => entryIndex === index ? message : entry);
}
