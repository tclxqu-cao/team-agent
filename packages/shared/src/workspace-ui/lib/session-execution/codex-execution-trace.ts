import type { AgentEvent, ReasoningSummarySection } from "@agent/core";
import type { ChatMessage } from "../../stores/agentStore";
import { CONTEXT_COMPACTION_PROGRESS_ID, mergeReasoningSummaryDelta } from "./native-runtime-progress";

export type CodexLiveExecutionEvent = Extract<AgentEvent, {
  type: "text_chunk" | "reasoning_summary_delta" | "tool_call" | "tool_result";
}> | { type: "compaction_completed"; itemId: string; label: string };

export const CODEX_NOTICE_PREFIX = "codex-notice:";

function isTimelineMarker(message: ChatMessage): boolean {
  return Boolean(message.isCompactionSummary || message.id.startsWith(CODEX_NOTICE_PREFIX));
}

function persistedCodexReplyId(message: ChatMessage): string | undefined {
  const id = message.presentation?.nativeMessageId;
  return message.role === "assistant" && !message.executionTrace
    && message.presentation?.agentMessagePhase !== "commentary" && id?.startsWith("codex-trace:")
    ? id : undefined;
}

export function codexReplyTurnId(message: ChatMessage): string | undefined {
  if (message.role !== "assistant" || message.executionTrace || message.isCompactionSummary) return;
  const presentation = message.presentation;
  if (presentation?.agentMessagePhase !== "final_answer" && !presentation?.forkPoint) return;
  return presentation.forkPoint?.turnId
    ?? /^codex-trace:(.+?):agent:/.exec(presentation.nativeMessageId ?? message.id)?.[1];
}

/** Auto-continued goals have a native turn but no visible user input. */
export function codexTraceInsertionIndex(messages: readonly ChatMessage[], turnId: string): number {
  const index = messages.findIndex(row => row.isQueued || codexReplyTurnId(row) === turnId);
  return index < 0 ? messages.length : index;
}

/** Keep completed goal continuations expandable even after a cold restore. */
export function attachCodexContinuationTraces(messages: ChatMessage[], revision: string): ChatMessage[] {
  const replies = new Map<string, ChatMessage>();
  const inputTurns = new Set<string>();
  const carriers = new Map<string, ChatMessage>();
  for (const row of messages) {
    if (row.role === "user" && row.presentation?.executionTrace) inputTurns.add(row.presentation.executionTrace.turnId);
    if (row.executionTrace) {
      const { turnId, segmentIndex } = row.executionTrace;
      if (segmentIndex || carriers.has(turnId)) inputTurns.add(turnId);
      carriers.set(turnId, row);
    }
    const turnId = row.presentation?.forkPoint?.turnId;
    if (turnId && persistedCodexReplyId(row) && !replies.has(turnId)) replies.set(turnId, row);
  }
  for (const turnId of inputTurns) replies.delete(turnId);
  if (!replies.size) return messages;
  const result: ChatMessage[] = [];
  for (const row of messages) {
    if (row.executionTrace && replies.has(row.executionTrace.turnId)) continue;
    const turnId = row.presentation?.forkPoint?.turnId;
    if (turnId && replies.get(turnId) === row) {
      result.push(carriers.get(turnId) ?? {
        id: codexExecutionTraceId(turnId, 0), role: "assistant", content: "", timestamp: row.timestamp,
        executionTrace: { turnId, revision, segmentIndex: 0 },
      });
    }
    result.push(row);
  }
  return result;
}

/** Once a reply has a persisted chat row, discard its earlier live trace copy. */
export function removeCodexRepliesFromLiveTrace(messages: ChatMessage[]): ChatMessage[] {
  const replyIds = new Set(messages.map(persistedCodexReplyId).filter(id => id !== undefined));
  if (replyIds.size === 0) return messages;

  let reconciled = messages;
  messages.forEach((message, index) => {
    const trace = message.executionTrace;
    if (!trace?.liveMessages?.some(item => replyIds.has(item.id))) return;
    if (reconciled === messages) reconciled = [...messages];
    reconciled[index] = {
      ...message,
      executionTrace: { ...trace, liveMessages: trace.liveMessages.filter(item => !replyIds.has(item.id)) },
    };
  });
  return reconciled;
}

export function reconcileCodexUnphasedMessages(
  current: readonly ChatMessage[],
  traceMessages: readonly ChatMessage[],
): ChatMessage[] {
  const sources = new Map(traceMessages.filter((message) => (
    message.presentation?.agentMessagePhase === "commentary"
    && message.presentation.executionTrace?.turnId
    && message.id.startsWith(`codex-trace:${message.presentation.executionTrace.turnId}:agent:`)
  )).map((message) => [message.id, message]));
  const promoted = current.filter((message) => (
    message.role === "assistant" && !persistedCodexReplyId(message) && sources.has(message.id)
  ));
  const promotedIds = new Set(promoted.map((message) => message.id));
  const retained = current.filter((message) => !promotedIds.has(message.id));
  return promoted.reduce((messages, message) => {
    const source = sources.get(message.id)!;
    const turnId = source.presentation!.executionTrace!.turnId;
    const itemId = message.id.slice(`codex-trace:${turnId}:agent:`.length);
    const originalIndex = current.indexOf(message);
    const user = current.slice(0, originalIndex).reverse().find((entry) => entry.role === "user" && !entry.isQueued);
    const existing = messages.some((entry) => entry.executionTrace?.liveMessages?.some(
      (live) => live.id === message.id,
    ));
    // These are accumulated snapshots of one item, not additional stream deltas.
    if (existing) return messages.map((entry) => entry.executionTrace ? {
      ...entry,
      executionTrace: {
        ...entry.executionTrace,
        liveMessages: entry.executionTrace.liveMessages?.map((live) => (
          live.id === message.id && message.content.length > live.content.length
            ? { ...live, content: message.content }
            : live
        )),
      },
    } : entry);
    const updated = applyCodexLiveExecutionEvent(messages, turnId, {
      type: "text_chunk", text: message.content, turnId, itemId, messagePhase: "commentary",
    }, message.timestamp, {
      segmentIndex: source.presentation!.executionTrace!.segmentIndex,
      userId: user?.id,
    });
    return updated.map((entry) => entry.executionTrace?.turnId === turnId ? {
      ...entry,
      executionTrace: {
        ...entry.executionTrace,
        liveMessages: [...(entry.executionTrace.liveMessages ?? [])].sort((left, right) => left.timestamp - right.timestamp),
      },
    } : entry);
  }, retained);
}

/** Route replayed items by native identity before merging them with each segment. */
export function reconcileCodexExecutionSegments(
  current: readonly ChatMessage[],
  traceMessages: readonly ChatMessage[],
): ChatMessage[] {
  const reconciled = reconcileCodexUnphasedMessages(current, traceMessages);
  const scope = (turnId: string, segmentIndex = 0) => JSON.stringify([turnId, segmentIndex]);
  const traces = new Set(reconciled.flatMap((message) => message.executionTrace
    ? [scope(message.executionTrace.turnId, message.executionTrace.segmentIndex)] : []));
  const historyByScope = new Map<string, ChatMessage[]>();
  const scopeByKey = new Map<string, string>();
  for (const message of traceMessages) {
    const owner = message.presentation?.executionTrace;
    if (!owner) continue;
    const key = scope(owner.turnId, owner.segmentIndex);
    if (!traces.has(key)) continue;
    const history = historyByScope.get(key) ?? [];
    history.push(message);
    historyByScope.set(key, history);
    for (const itemKey of executionKeys(message)) scopeByKey.set(itemKey, key);
  }
  const liveByScope = new Map<string, ChatMessage[]>();
  for (const message of reconciled) {
    const trace = message.executionTrace;
    if (!trace) continue;
    const originalScope = scope(trace.turnId, trace.segmentIndex);
    for (const live of trace.liveMessages ?? []) {
      const owner = executionKeys(live).map((key) => scopeByKey.get(key)).find(Boolean) ?? originalScope;
      const items = liveByScope.get(owner) ?? [];
      items.push(live);
      liveByScope.set(owner, items);
    }
  }
  return reconciled.map((message) => {
    const trace = message.executionTrace;
    if (!trace) return message;
    const key = scope(trace.turnId, trace.segmentIndex);
    const history = historyByScope.get(key);
    const live = deduplicateExecutionMessages(liveByScope.get(key) ?? []);
    return {
      ...message,
      executionTrace: {
        ...trace,
        ...(history ? { historyItemKeys: history.flatMap(executionKeys) } : {}),
        liveMessages: orderMergedExecutionMessages(live, history ?? [], live),
      },
    };
  });
}

export function groupCodexExecutionTrace(
  messages: readonly ChatMessage[],
  revision: string,
): ChatMessage[] {
  const grouped: ChatMessage[] = [];
  const nextSegmentByTurn = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    grouped.push(message);
    const tracePresentation = message.role === "user"
      ? message.presentation?.executionTrace
      : undefined;
    const turnId = tracePresentation?.turnId;
    if (!turnId) continue;
    const segmentIndex = tracePresentation.segmentIndex ?? nextSegmentByTurn.get(turnId) ?? 0;
    nextSegmentByTurn.set(turnId, Math.max(nextSegmentByTurn.get(turnId) ?? 0, segmentIndex + 1));
    const existing = messages[index + 1];
    if (
      existing?.executionTrace?.turnId === turnId
      && (existing.executionTrace.segmentIndex ?? 0) === segmentIndex
    ) {
      grouped.push({
        ...existing,
        executionTrace: { ...existing.executionTrace, ...tracePresentation, turnId, revision, segmentIndex },
      });
      index += 1;
    } else {
      grouped.push({
        id: codexExecutionTraceId(turnId, segmentIndex),
        role: "assistant" as const,
        content: "",
        executionTrace: { ...tracePresentation, turnId, revision, segmentIndex },
        timestamp: message.timestamp,
      });
    }
  }
  return grouped;
}

export function isCodexExecutionCarrier(message: ChatMessage): boolean {
  return message.role === "assistant" && Boolean(
    message.id.startsWith(CODEX_NOTICE_PREFIX)
    || message.toolCalls?.length
    || message.presentation?.reasoning?.length
    || message.presentation?.agentMessagePhase === "commentary"
    || (message.isCompactionSummary && message.presentation?.executionTrace),
  );
}

export function codexExecutionItemCount(messages: readonly ChatMessage[]): number {
  return messages.reduce((total, message) => (
    total
      + (message.toolCalls?.length ?? 0)
      + (message.presentation?.reasoning?.length ?? 0)
      + (message.presentation?.agentMessagePhase === "commentary" ? 1 : 0)
  ), 0);
}

export function applyCodexExecutionToolResult(
  messages: readonly ChatMessage[],
  itemId: string,
  content: string,
  isError?: boolean,
): ChatMessage[] {
  return messages.map((message) => {
    if (!message.toolCalls?.some((toolCall) => toolCall.id === itemId)) return message;
    return {
      ...message,
      toolCalls: message.toolCalls.map((toolCall) => toolCall.id === itemId
        ? { ...toolCall, result: content, isError }
        : toolCall),
    };
  });
}

function applyLiveEventToMessages(
  messages: readonly ChatMessage[],
  event: CodexLiveExecutionEvent,
  timestamp: number,
  turnId: string,
): ChatMessage[] {
  if (event.type === "compaction_completed") {
    const id = `${CONTEXT_COMPACTION_PROGRESS_ID}:${event.itemId}`;
    if (messages.some(message => message.id === id)) return [...messages];
    return [...messages, {
      id, role: "assistant", content: event.label, isCompactionSummary: true, timestamp,
    }];
  }

  if (event.type === "text_chunk") {
    if (event.isAsyncNotice && event.itemId) {
      const id = CODEX_NOTICE_PREFIX + `codex-trace:${turnId}:agent:${event.itemId}`;
      if (messages.some(row => row.id === id)) return [...messages];
      return [...messages, { id, role: "assistant", content: "", timestamp }];
    }
    if (!event.text || event.messagePhase !== "commentary") return [...messages];
    const id = event.itemId
      ? `codex-trace:${turnId}:agent:${event.itemId}`
      : `codex-live-commentary:${turnId}`;
    const index = messages.findIndex((message) => message.id === id);
    if (index < 0) {
      return [...messages, {
        id,
        role: "assistant",
        content: event.text,
        presentation: { agentMessagePhase: "commentary" },
        timestamp,
      }];
    }
    return messages.map((message, messageIndex) => messageIndex === index
      ? { ...message, content: message.content + event.text }
      : message);
  }

  if (event.type === "reasoning_summary_delta") {
    const index = messages.findIndex((message) => message.presentation?.reasoning?.some(
      (section) => section.itemId === event.itemId,
    ));
    if (index < 0) {
      return [...messages, {
        id: `codex-live-reasoning:${event.itemId}`,
        role: "assistant",
        content: "",
        presentation: { reasoning: mergeReasoningSummaryDelta(undefined, event) },
        timestamp,
      }];
    }
    return messages.map((message, messageIndex) => messageIndex === index
      ? {
          ...message,
          presentation: {
            ...message.presentation,
            reasoning: mergeReasoningSummaryDelta(message.presentation?.reasoning, event),
          },
        }
      : message);
  }

  if (event.type === "tool_call") {
    const existingIndex = messages.findIndex((message) => message.toolCalls?.some(
      (toolCall) => toolCall.id === event.toolCall.id,
    ));
    if (existingIndex >= 0) {
      return messages.map((message, messageIndex) => messageIndex === existingIndex
        ? {
            ...message,
            toolCalls: message.toolCalls?.map((toolCall) => toolCall.id === event.toolCall.id
              ? { ...toolCall, name: event.toolCall.name, arguments: event.toolCall.arguments }
              : toolCall),
          }
        : message);
    }
    return [...messages, {
      id: `codex-live-tool:${event.toolCall.id}`,
      role: "assistant",
      content: "",
      toolCalls: [{ ...event.toolCall }],
      timestamp,
    }];
  }

  if (!messages.some((message) => message.toolCalls?.some(
    (toolCall) => toolCall.id === event.result.toolCallId,
  ))) return [...messages];
  return applyCodexExecutionToolResult(
    messages,
    event.result.toolCallId,
    event.result.content,
    event.result.isError,
  );
}

export function applyCodexLiveExecutionEvent(
  messages: readonly ChatMessage[],
  turnId: string,
  event: CodexLiveExecutionEvent,
  timestamp = Date.now(),
  target?: { segmentIndex?: number; userId?: string },
): ChatMessage[] {
  const targetSegmentIndex = target?.segmentIndex;
  if (event.type === "text_chunk" && event.isAsyncNotice && event.itemId) {
    const id = `codex-trace:${turnId}:agent:${event.itemId}`;
    // Completion carries the full text once. Replays only need the position.
    if (!messages.some(row => row.id === id)) {
      const index = codexTraceInsertionIndex(messages, turnId);
      const notice: ChatMessage = {
        id, role: "assistant", content: event.text, timestamp, presentation: { nativeMessageId: id },
      };
      messages = [...messages.slice(0, index), notice, ...messages.slice(index)];
    }
  }
  // A steer can interrupt a final item before Codex commits it. SSE then
  // continues with a different item in the same turn, even on reconnect.
  // Targeted history reconciliation is not evidence of newer live activity.
  if (!target && (event.type === "tool_call" || (event.type === "text_chunk" && event.text && event.messagePhase))) {
    const prefix = `codex-trace:${turnId}:agent:`;
    const finalId = event.type === "text_chunk" && event.messagePhase === "final_answer" && event.itemId
      ? prefix + event.itemId : undefined;
    const draft = messages.findIndex(row => row.role === "assistant" && row.id.startsWith(prefix)
      && row.presentation?.agentMessagePhase === "final_answer" && !row.presentation.nativeMessageId
      && !row.presentation.forkPoint && !row.presentation.runResult && row.presentation.completionDurationMs === undefined);
    if (draft >= 0 && messages[draft].id !== finalId) messages = messages.filter((_, index) => index !== draft);
    if (event.type === "text_chunk" && finalId) {
      const index = messages.findIndex(row => row.id === finalId);
      if (index < 0) return [...messages, {
        id: finalId, role: "assistant", content: event.text, timestamp,
        presentation: { agentMessagePhase: "final_answer" },
      }];
      if (persistedCodexReplyId(messages[index])) return [...messages];
      return messages.map((row, i) => i === index ? { ...row, content: row.content + event.text } : row);
    }
  }
  if (event.type === "tool_call") {
    const pending = messages.filter((message) => (
      message.role === "assistant"
      && !message.executionTrace
      && !message.presentation?.agentMessagePhase
      && !persistedCodexReplyId(message)
      && message.id.startsWith(`codex-trace:${turnId}:agent:`)
    ));
    if (pending.length > 0) {
      messages = reconcileCodexUnphasedMessages(messages, pending.map((message) => ({
        ...message,
        presentation: { ...message.presentation, agentMessagePhase: "commentary", executionTrace: { turnId } },
      })));
    }
  }
  const matchingEventTraceIndex = messages.findLastIndex((message) => (
    message.executionTrace?.turnId === turnId
    && (targetSegmentIndex === undefined || (message.executionTrace.segmentIndex ?? 0) === targetSegmentIndex)
    && (traceContainsEvent(message.executionTrace.liveMessages ?? [], event)
      || executionEventKeys(turnId, event).some((key) => message.executionTrace?.historyItemKeys?.includes(key)))
  ));
  const latestTraceIndex = messages.findLastIndex((message) => message.executionTrace?.turnId === turnId);
  const segmentUserIndex = messages.findLastIndex((message) => message.role === "user" && !message.isQueued
    && (targetSegmentIndex === undefined || (message.presentation?.executionTrace?.turnId === turnId
      && (message.presentation.executionTrace.segmentIndex ?? 0) === targetSegmentIndex)));
  const latestUserIndex = segmentUserIndex >= 0
    ? segmentUserIndex
    : messages.findIndex((message) => message.role === "user" && message.id === target?.userId);
  // A direct send can join a turn already running in Codex Desktop. It has
  // no queue steering flag, but new items still belong after that input.
  const input = messages[latestUserIndex];
  const inputTrace = input?.presentation?.executionTrace;
  // A compatibility page can start at a follow-up, without the optimistic
  // steering flag or any of the preceding segment's rows.
  const restoredSegment = inputTrace?.turnId === turnId ? inputTrace.segmentIndex : undefined;
  const newerSegment = restoredSegment !== undefined
    && restoredSegment > (messages[latestTraceIndex]?.executionTrace?.segmentIndex ?? 0);
  const continuesTurn = latestTraceIndex >= 0 && latestTraceIndex < latestUserIndex
    && input.awaitingHistory && !input.isGoal && input.sendState !== "failed" && input.sendState !== "unconfirmed"
    && messages[latestTraceIndex - 1]?.presentation?.completionDurationMs === undefined
    && !messages.slice(latestTraceIndex + 1, latestUserIndex).some(row => (
      row.executionTrace || row.presentation?.forkPoint || row.presentation?.agentMessagePhase === "final_answer"
    ));
  // A history read can classify an older item after another same-turn input.
  // Its persisted segment owns the item even when a newer live trace exists.
  const traceIndex = targetSegmentIndex !== undefined
    ? messages.findIndex((message) => message.executionTrace?.turnId === turnId
      && (message.executionTrace.segmentIndex ?? 0) === targetSegmentIndex)
    : matchingEventTraceIndex >= 0
    ? matchingEventTraceIndex
    : latestTraceIndex < latestUserIndex && (input?.isSteered || continuesTurn || newerSegment)
      ? -1
      : latestTraceIndex;
  const currentLive = traceIndex >= 0
    ? messages[traceIndex].executionTrace?.liveMessages ?? []
    : [];
  const nextLive = applyLiveEventToMessages(currentLive, event, timestamp, turnId);
  if (nextLive.length === 0 && currentLive.length === 0) return [...messages];
  if (traceIndex >= 0) {
    return messages.map((message, index) => index === traceIndex
      ? {
          ...message,
          executionTrace: {
            ...message.executionTrace!,
            liveMessages: nextLive,
          },
        }
      : message);
  }

  if (nextLive === currentLive) return [...messages];
  const inputTurnId = inputTrace?.turnId;
  const followsInput = latestUserIndex >= 0 && (inputTurnId === turnId
    || (!inputTurnId && !messages.slice(latestUserIndex + 1).some(row => codexReplyTurnId(row))));
  let insertionIndex = followsInput ? latestUserIndex + 1 : codexTraceInsertionIndex(messages, turnId);
  // Compatibility snapshots put completed work inline and resume the stream
  // after it. A new live trace must follow that prefix, even across compaction.
  if (!target && inputTurnId === turnId) {
    while (insertionIndex < messages.length) {
      const row = messages[insertionIndex];
      if (row.executionTrace || row.presentation?.executionTrace || row.presentation?.forkPoint
        || row.presentation?.agentMessagePhase === "final_answer"
        || (!row.isCompactionSummary && !isCodexExecutionCarrier(row))) break;
      insertionIndex++;
    }
  }
  const segmentIndex = targetSegmentIndex ?? restoredSegment ?? messages.reduce((latest, message) => (
    message.executionTrace?.turnId === turnId
      ? Math.max(latest, message.executionTrace.segmentIndex ?? 0)
      : latest
  ), -1) + 1;
  const trace: ChatMessage = {
    id: codexExecutionTraceId(turnId, segmentIndex),
    role: "assistant",
    content: "",
    executionTrace: {
      turnId,
      revision: `live:${turnId}`,
      segmentIndex,
      liveMessages: nextLive,
    },
    timestamp,
  };
  return [
    ...messages.slice(0, insertionIndex),
    trace,
    ...messages.slice(insertionIndex),
  ];
}

function codexExecutionTraceId(turnId: string, segmentIndex: number): string {
  return segmentIndex === 0
    ? `codex-execution-trace:${turnId}`
    : `codex-execution-trace:${turnId}:${segmentIndex}`;
}

function traceContainsEvent(
  messages: readonly ChatMessage[],
  event: CodexLiveExecutionEvent,
): boolean {
  if (event.type === "compaction_completed") {
    return messages.some(message => message.id === `${CONTEXT_COMPACTION_PROGRESS_ID}:${event.itemId}`);
  }
  if (event.type === "text_chunk") {
    if (!event.itemId) return false;
    const id = `codex-trace:${event.turnId}:agent:${event.itemId}`;
    return messages.some((message) => message.id === (event.isAsyncNotice ? CODEX_NOTICE_PREFIX + id : id));
  }
  if (event.type === "reasoning_summary_delta") {
    return messages.some((message) => message.presentation?.reasoning?.some(
      (section) => section.itemId === event.itemId,
    ));
  }
  const toolCallId = event.type === "tool_call" ? event.toolCall.id : event.result.toolCallId;
  return messages.some((message) => message.toolCalls?.some((toolCall) => toolCall.id === toolCallId));
}

export function codexExecutionSegmentMessages(
  messages: readonly ChatMessage[],
  segmentIndex: number,
): ChatMessage[] {
  const hasSegmentMetadata = messages.some(
    (message) => message.presentation?.executionTrace?.segmentIndex !== undefined,
  );
  if (!hasSegmentMetadata) return segmentIndex === 0 ? [...messages] : [];
  return messages.filter(
    (message) => message.presentation?.executionTrace?.segmentIndex === segmentIndex,
  );
}

function mergeReasoningSections(
  history: readonly ReasoningSummarySection[],
  live: readonly ReasoningSummarySection[],
): ReasoningSummarySection[] {
  const merged = new Map(history.map((section) => [
    `${section.itemId}:${section.sectionIndex}`,
    section,
  ]));
  for (const section of live) {
    const key = `${section.itemId}:${section.sectionIndex}`;
    const previous = merged.get(key);
    const text = !previous
      ? section.text
      : section.text.startsWith(previous.text)
        ? section.text
        : previous.text.startsWith(section.text)
          ? previous.text
          : section.text;
    merged.set(key, { ...section, text });
  }
  return [...merged.values()];
}

function executionKeys(message: ChatMessage): string[] {
  if (isTimelineMarker(message)) return [message.id];
  return [
    ...(message.presentation?.agentMessagePhase === "commentary"
      ? [`agent:${message.id}`]
      : []),
    ...(message.presentation?.reasoning ?? []).map(
      (section) => `reasoning:${section.itemId}:${section.sectionIndex}`,
    ),
    ...(message.toolCalls ?? []).map((toolCall) => `tool:${toolCall.id}`),
  ];
}

function executionEventKeys(turnId: string, event: CodexLiveExecutionEvent): string[] {
  if (event.type === "compaction_completed") return [`${CONTEXT_COMPACTION_PROGRESS_ID}:${event.itemId}`];
  if (event.type === "text_chunk") return event.itemId
    ? [(event.isAsyncNotice ? CODEX_NOTICE_PREFIX : "agent:") + `codex-trace:${turnId}:agent:${event.itemId}`] : [];
  if (event.type === "reasoning_summary_delta") return [`reasoning:${event.itemId}:${event.sectionIndex}`];
  const toolCallId = event.type === "tool_call" ? event.toolCall.id : event.result.toolCallId;
  return toolCallId ? [`tool:${toolCallId}`] : [];
}

function isFallbackCommentaryMatch(left: ChatMessage, right: ChatMessage): boolean {
  return left.presentation?.agentMessagePhase === "commentary"
    && right.presentation?.agentMessagePhase === "commentary"
    && (left.id.startsWith("codex-live-commentary:")
      || right.id.startsWith("codex-live-commentary:"))
    && (left.content.startsWith(right.content) || right.content.startsWith(left.content));
}

function deduplicateExecutionMessages(messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  const markerIds = new Set<string>();
  const commentaryById = new Map<string, number>();
  const reasoningByKey = new Map<string, { messageIndex: number; sectionIndex: number }>();
  const toolById = new Map<string, { messageIndex: number; toolIndex: number }>();

  for (const source of messages) {
    if (isTimelineMarker(source)) {
      if (!markerIds.has(source.id)) result.push(source);
      markerIds.add(source.id);
      continue;
    }
    if (source.presentation?.agentMessagePhase === "commentary") {
      const existingIndex = commentaryById.get(source.id);
      if (existingIndex !== undefined) {
        const existing = result[existingIndex];
        const content = source.content.startsWith(existing.content)
          ? source.content
          : existing.content.startsWith(source.content)
            ? existing.content
            : source.content;
        result[existingIndex] = { ...existing, ...source, id: existing.id, content };
        continue;
      }
    }

    const message: ChatMessage = {
      ...source,
      toolCalls: source.toolCalls ? [] : undefined,
      presentation: source.presentation?.reasoning
        ? { ...source.presentation, reasoning: [] }
        : source.presentation,
    };

    for (const section of source.presentation?.reasoning ?? []) {
      const key = `${section.itemId}:${section.sectionIndex}`;
      const existingLocation = reasoningByKey.get(key);
      if (existingLocation) {
        const existingMessage = result[existingLocation.messageIndex];
        const existingSections = [...(existingMessage.presentation?.reasoning ?? [])];
        const existing = existingSections[existingLocation.sectionIndex];
        existingSections[existingLocation.sectionIndex] = mergeReasoningSections([existing], [section])[0];
        result[existingLocation.messageIndex] = {
          ...existingMessage,
          presentation: { ...existingMessage.presentation, reasoning: existingSections },
        };
      } else {
        const localIndex = message.presentation!.reasoning!.findIndex((candidate) => (
          candidate.itemId === section.itemId && candidate.sectionIndex === section.sectionIndex
        ));
        if (localIndex >= 0) {
          message.presentation!.reasoning![localIndex] = mergeReasoningSections(
            [message.presentation!.reasoning![localIndex]],
            [section],
          )[0];
        } else {
          message.presentation!.reasoning!.push(section);
        }
      }
    }

    for (const toolCall of source.toolCalls ?? []) {
      const existingLocation = toolById.get(toolCall.id);
      if (existingLocation) {
        const existingMessage = result[existingLocation.messageIndex];
        const existingTools = [...(existingMessage.toolCalls ?? [])];
        existingTools[existingLocation.toolIndex] = {
          ...existingTools[existingLocation.toolIndex],
          ...toolCall,
        };
        result[existingLocation.messageIndex] = { ...existingMessage, toolCalls: existingTools };
      } else {
        const localIndex = message.toolCalls!.findIndex((candidate) => candidate.id === toolCall.id);
        if (localIndex >= 0) {
          message.toolCalls![localIndex] = { ...message.toolCalls![localIndex], ...toolCall };
        } else {
          message.toolCalls!.push(toolCall);
        }
      }
    }

    const hasCommentary = message.presentation?.agentMessagePhase === "commentary";
    const hasReasoning = Boolean(message.presentation?.reasoning?.length);
    const hasTools = Boolean(message.toolCalls?.length);
    if (!hasCommentary && !hasReasoning && !hasTools) continue;

    const messageIndex = result.length;
    result.push(message);
    if (hasCommentary) commentaryById.set(message.id, messageIndex);
    for (let sectionIndex = 0; sectionIndex < (message.presentation?.reasoning?.length ?? 0); sectionIndex += 1) {
      const section = message.presentation!.reasoning![sectionIndex];
      reasoningByKey.set(`${section.itemId}:${section.sectionIndex}`, { messageIndex, sectionIndex });
    }
    for (let toolIndex = 0; toolIndex < (message.toolCalls?.length ?? 0); toolIndex += 1) {
      toolById.set(message.toolCalls![toolIndex].id, { messageIndex, toolIndex });
    }
  }
  return result;
}

function orderMergedExecutionMessages(
  merged: ChatMessage[],
  history: readonly ChatMessage[],
  live: readonly ChatMessage[],
): ChatMessage[] {
  if (merged.length < 2) return merged;

  const nodeByKey = new Map<string, number>();
  merged.forEach((message, index) => {
    for (const key of executionKeys(message)) nodeByKey.set(key, index);
  });
  const nodeIndex = (message: ChatMessage): number => {
    for (const key of executionKeys(message)) {
      const index = nodeByKey.get(key);
      if (index !== undefined) return index;
    }
    return merged.findIndex((candidate) => isFallbackCommentaryMatch(candidate, message));
  };
  const sequence = (messages: readonly ChatMessage[]): number[] => {
    const ordered: number[] = [];
    for (const message of messages) {
      const index = nodeIndex(message);
      if (index < 0 || ordered.at(-1) === index) continue;
      ordered.push(index);
    }
    return ordered;
  };

  const historyOrder = sequence(history);
  const liveOrder = sequence(live);
  const outgoing = Array.from({ length: merged.length }, () => new Set<number>());
  const indegree = Array.from({ length: merged.length }, () => 0);
  const addEdges = (ordered: number[]) => {
    for (let index = 1; index < ordered.length; index += 1) {
      const from = ordered[index - 1];
      const to = ordered[index];
      if (from === to || outgoing[from].has(to)) continue;
      outgoing[from].add(to);
      indegree[to] += 1;
    }
  };
  addEdges(historyOrder);
  addEdges(liveOrder);

  const historyRank = new Map(historyOrder.map((node, index) => [node, index]));
  const liveRank = new Map(liveOrder.map((node, index) => [node, index]));
  const compareNodes = (left: number, right: number) => {
    const leftHistory = historyRank.get(left) ?? Number.POSITIVE_INFINITY;
    const rightHistory = historyRank.get(right) ?? Number.POSITIVE_INFINITY;
    if (leftHistory !== rightHistory) return leftHistory - rightHistory;
    const leftLive = liveRank.get(left) ?? Number.POSITIVE_INFINITY;
    const rightLive = liveRank.get(right) ?? Number.POSITIVE_INFINITY;
    if (leftLive !== rightLive) return leftLive - rightLive;
    return left - right;
  };

  const ready = indegree.flatMap((value, index) => value === 0 ? [index] : []).sort(compareNodes);
  const result: ChatMessage[] = [];
  while (ready.length > 0) {
    const node = ready.shift()!;
    result.push(merged[node]);
    for (const next of outgoing[node]) {
      indegree[next] -= 1;
      if (indegree[next] === 0) {
        ready.push(next);
        ready.sort(compareNodes);
      }
    }
  }

  // Conflicting source orders indicate a protocol inconsistency. Keep the
  // persisted-first merge stable instead of inventing a third order.
  return result.length === merged.length ? result : merged;
}

export function mergeCodexExecutionMessages(
  history: readonly ChatMessage[],
  live: readonly ChatMessage[],
): ChatMessage[] {
  const merged: ChatMessage[] = history.map((message) => ({
    ...message,
    toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
    presentation: message.presentation?.reasoning
      ? { ...message.presentation, reasoning: [...message.presentation.reasoning] }
      : message.presentation,
  }));

  for (const liveMessage of live) {
    if (isTimelineMarker(liveMessage)) {
      merged.push(liveMessage);
      continue;
    }
    if (liveMessage.presentation?.agentMessagePhase === "commentary") {
      const targetIndex = merged.findIndex((message) => (
        message.id === liveMessage.id
        || (
          message.presentation?.agentMessagePhase === "commentary"
          && (message.id.startsWith("codex-live-commentary:")
            || liveMessage.id.startsWith("codex-live-commentary:"))
          && (liveMessage.content.startsWith(message.content)
            || message.content.startsWith(liveMessage.content))
        )
      ));
      if (targetIndex < 0) {
        merged.push(liveMessage);
      } else {
        const target = merged[targetIndex];
        const content = liveMessage.content.startsWith(target.content)
          ? liveMessage.content
          : target.content.startsWith(liveMessage.content)
            ? target.content
            : liveMessage.content;
        merged[targetIndex] = {
          ...target,
          content,
          presentation: { ...target.presentation, agentMessagePhase: "commentary" },
        };
      }
      continue;
    }
    const liveReasoning = liveMessage.presentation?.reasoning;
    if (liveReasoning?.length) {
      const targetIndex = merged.findIndex((message) => message.presentation?.reasoning?.some(
        (section) => liveReasoning.some((liveSection) => liveSection.itemId === section.itemId),
      ));
      if (targetIndex >= 0) {
        const target = merged[targetIndex];
        merged[targetIndex] = {
          ...target,
          presentation: {
            ...target.presentation,
            reasoning: mergeReasoningSections(target.presentation?.reasoning ?? [], liveReasoning),
          },
        };
      } else {
        merged.push(liveMessage);
      }
    }

    for (const liveTool of liveMessage.toolCalls ?? []) {
      const targetIndex = merged.findIndex((message) => message.toolCalls?.some(
        (toolCall) => toolCall.id === liveTool.id,
      ));
      if (targetIndex >= 0) {
        const target = merged[targetIndex];
        merged[targetIndex] = {
          ...target,
          toolCalls: target.toolCalls?.map((toolCall) => toolCall.id === liveTool.id
            ? { ...toolCall, ...liveTool }
            : toolCall),
        };
      } else {
        merged.push({
          ...liveMessage,
          id: (liveMessage.toolCalls?.length ?? 0) > 1
            ? `${liveMessage.id}:tool:${liveTool.id}`
            : liveMessage.id,
          presentation: undefined,
          toolCalls: [liveTool],
        });
      }
    }
  }
  return orderMergedExecutionMessages(deduplicateExecutionMessages(merged), history, live);
}
