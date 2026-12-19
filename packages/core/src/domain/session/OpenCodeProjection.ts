import type { MessagePresentation, ToolCall } from "../model/entities.js";

interface HistoryRow {
  role?: string;
  name?: string;
  content?: string;
  presentation?: MessagePresentation;
  toolCalls?: ToolCall[];
}

interface RunEvent {
  type?: string;
  itemId?: string;
  toolCall?: ToolCall;
  forkPoint?: MessagePresentation["forkPoint"];
}

/**
 * OpenCode persists a steer as another user row inside one broker run. A
 * native page can therefore start halfway through that run. Only discard
 * broker projections when the native page proves it covers the same events.
 */
export function reconcileOpenCodeProjection<T extends HistoryRow>(
  messages: T[], runId: string, events: readonly RunEvent[],
): T[] {
  const runName = `__native_run:${runId}`;
  const reasoningPrefix = `__native_reasoning:${runId}:`;
  const projected = (row: T) => row.name === runName || row.name?.startsWith(reasoningPrefix);
  if (!messages.some(projected)) return messages;

  const tools = new Set<string>();
  const reasoning = new Set<string>();
  const replies = new Set<string>();
  for (const row of messages) {
    if (row.role !== "assistant" || projected(row)) continue;
    for (const call of row.toolCalls ?? []) tools.add(call.id);
    for (const section of row.presentation?.reasoning ?? []) reasoning.add(section.itemId);
    const id = row.presentation?.forkPoint?.messageId;
    if (id && row.content) replies.add(id);
  }
  const completed = events.some(event => event.type === "done" && event.forkPoint?.messageId
    && replies.has(event.forkPoint.messageId));
  if (completed) return messages.filter(row => !projected(row));

  // Before completion the tail may still be ahead of the native store.
  // Keep that suffix, including new tools batched with earlier tool calls.
  const first = events.findIndex(event => (
    (event.type === "tool_call" && event.toolCall && tools.has(event.toolCall.id))
    || (event.type === "reasoning_summary_delta" && event.itemId && reasoning.has(event.itemId))
  ));
  if (first < 0) return messages;
  const earlierTools = new Set<string>();
  const earlierReasoning = new Set<string>();
  for (const event of events.slice(0, first)) {
    if (event.type === "tool_call" && event.toolCall) earlierTools.add(event.toolCall.id);
    if (event.type === "reasoning_summary_delta" && event.itemId) earlierReasoning.add(event.itemId);
  }
  return messages.flatMap(row => {
    if (!projected(row)) return [row];
    if (row.role === "user") return [];
    if (row.name?.startsWith(reasoningPrefix)) {
      return earlierReasoning.has(row.name.slice(reasoningPrefix.length)) ? [] : [row];
    }
    const toolCalls = row.toolCalls?.filter(call => !earlierTools.has(call.id));
    if (toolCalls?.length === row.toolCalls?.length) return [row];
    return row.content || toolCalls?.length ? [{ ...row, toolCalls }] : [];
  });
}
