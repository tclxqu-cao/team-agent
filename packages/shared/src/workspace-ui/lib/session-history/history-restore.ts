import type { RunResult } from "@agent/core";
import type { ChatMessage } from "../../stores/agentStore";
import { questionEventToolCallId } from "../chat/question-anchor";
import {
  applyCodexLiveExecutionEvent,
  attachCodexContinuationTraces,
  codexReplyTurnId,
  codexTraceInsertionIndex,
  groupCodexExecutionTrace,
  isCodexExecutionCarrier,
  type CodexLiveExecutionEvent,
} from "../session-execution/codex-execution-trace";
import { CONTEXT_COMPACTION_PROGRESS_ID } from "../session-execution/native-runtime-progress";
import { restoreCustomerAgentDispatches } from "../agents/customer-agent-dispatch";
import {
  parseNativeTurnInput,
  readPromptAttachmentNames,
  separateMemoryReference,
  toolResultsByMessage,
} from "@agent/core/browser";
import {
  CA_STEERING_MESSAGE_NAME,
  type PersistedHistoryEvent,
  type SessionHistoryDetail,
  isFullHistory,
  usesLazyCurrentTrace,
} from "./history-detail.js";

export function restoreSessionHistoryPage(detail: SessionHistoryDetail | null): ChatMessage[] {
  const hasCoreTraces = detail?.history?.delivery === "core";
  const lazyCurrentTrace = usesLazyCurrentTrace(detail);
  let restored = restoreSessionMessages(detail, !lazyCurrentTrace);
  if (detail?.agentType === "zcode") restored = collapseFailedZCodeRetries(restored);
  if (detail?.agentType === "customer-agent") restored = restoreCustomerAgentDispatches(restored, detail.events ?? []);
  const prefixStart = restored.findIndex((message) => !message.isCompactionSummary && (
    message.role === "user"
    || (message.role === "assistant" && !message.askUser && !message.widget)
  ));
  const first = restored[prefixStart];
  const startsAfterCheckpoint = detail?.agentType === "customer-agent" && prefixStart > 0
    && restored.slice(0, prefixStart).some(message => message.isCompactionSummary && message.name === "__compaction_checkpoint__");
  if (!hasCoreTraces && detail?.id && (detail.history?.hasMore === false || startsAfterCheckpoint)
    && first?.role === "assistant" && !first.executionTrace && !first.presentation?.executionTrace) {
    // A real checkpoint also bounds the visible prefix when earlier pages
    // exist. Group its remaining work without inventing a user message.
    const identity = first.presentation?.reasoning?.[0]?.itemId ?? first.id;
    restored[prefixStart] = { ...first, historyPrefixId: `history-prefix:${detail.id}:${identity}` };
  }
  const revision = detail?.history?.revision;
  if (!hasCoreTraces || !revision) return restored;
  const grouped = attachCodexContinuationTraces(groupCodexExecutionTrace(restored, revision), revision);
  return lazyCurrentTrace ? restoreCodexLiveExecutionEvents(grouped, detail?.events ?? []) : grouped;
}

/**
 * ZCode records an input before a failed model request is known to the broker.
 * If a later turn with the same input completed, the failed turn is a retry
 * artifact. Keep a failed turn that appears after the last successful turn so
 * an intentional repeat that failed remains visible.
 */
function collapseFailedZCodeRetries(messages: ChatMessage[]): ChatMessage[] {
  const isTurnInput = (message: ChatMessage) => message.role === "user"
    && !message.name?.startsWith("__native_steered:")
    && message.name !== "__native_steering_pending";
  const turns: Array<{ start: number; end: number; input: string; result?: RunResult; completed: boolean }> = [];
  for (let start = 0; start < messages.length; start += 1) {
    if (!isTurnInput(messages[start])) continue;
    let end = messages.length;
    for (let index = start + 1; index < messages.length; index += 1) {
      if (isTurnInput(messages[index])) {
        end = index;
        break;
      }
    }
    const turnMessages = messages.slice(start, end);
    const result = turnMessages.map(message => message.presentation?.runResult).find(Boolean);
    const completed = result?.status === "completed"
      || turnMessages.some(message => {
        const duration = message.presentation?.completionDurationMs;
        return typeof duration === "number" && Number.isFinite(duration) && duration >= 0;
      });
    turns.push({ start, end, input: messages[start].content, result, completed });
    start = end - 1;
  }
  const removed = new Set<number>();
  const successfulInputsAfter = new Set<string>();
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    const failed = turn.result?.status === "failed" || turn.result?.status === "interrupted";
    if (failed && successfulInputsAfter.has(turn.input)) {
      for (let messageIndex = turn.start; messageIndex < turn.end; messageIndex += 1) removed.add(messageIndex);
    }
    if (turn.completed) successfulInputsAfter.add(turn.input);
  }
  return removed.size ? messages.filter((_message, index) => !removed.has(index)) : messages;
}

export function restoreCodexExecutionTrace(detail: SessionHistoryDetail | null): ChatMessage[] {
  if (detail?.history?.delivery !== "trace") return [];
  return restoreSessionMessages(detail).filter(isCodexExecutionCarrier);
}

/**
 * A native Codex turn can remain active while its input is still only in the
 * core history projection. Add a trace carrier so a restored live trace has a
 * place in the transcript after a renderer restart or session re-selection.
 */
export function ensureCodexExecutionTraceCarrier(
  current: ChatMessage[],
  turnId: string,
  revision: string,
): ChatMessage[] {
  const existing = current.findIndex(message => message.executionTrace?.turnId === turnId);
  if (existing >= 0) {
    // Keep steered segments attached to their actual inputs. A continuation
    // may instead have been seeded before the preceding core page arrived.
    if (current.some((row, index) => (row.role === "user" && row.presentation?.executionTrace?.turnId === turnId)
      || (index !== existing && row.executionTrace?.turnId === turnId))) return current;
    const target = codexTraceInsertionIndex(current, turnId);
    if (target <= existing + 1 || !current.slice(existing + 1, target).some(row =>
      row.isCompactionSummary || codexReplyTurnId(row))) return current;
    return [...current.slice(0, existing), ...current.slice(existing + 1, target),
      current[existing], ...current.slice(target)];
  }
  const index = codexTraceInsertionIndex(current, turnId);
  const timestamp = current.at(-1)?.timestamp ?? Date.now();
  const carrier: ChatMessage = {
    id: `codex-execution-trace:${turnId}`,
    role: "assistant",
    content: "",
    timestamp,
    executionTrace: { turnId, revision, segmentIndex: 0 },
  };
  return [...current.slice(0, index), carrier, ...current.slice(index)];
}

// Older gateways only named the destination in the marker. The segment
// list spans every page, including when the previous message is off-screen.
function restoreSwitchDivider(message: ChatMessage, segments: SessionHistoryDetail["segments"]): ChatMessage {
  if (!segments?.length || !message.id.startsWith("thread-switch:")) return message;
  const prefix = "⟲ 已切换引擎 → ";
  if (!message.content.startsWith(prefix)) return message;
  const target = message.content.slice(prefix.length);
  // Reused sessions can have multiple frozen phases with different sources.
  const active = message.id.startsWith("thread-switch:active:");
  const sources = new Set<string>();
  segments.forEach((segment, index) => {
    if (!index || active !== (index === segments.length - 1)) return;
    if (segment.agentType === target && message.id.endsWith(`:${segment.sessionId}`)) {
      sources.add(segments[index - 1].agentType);
    }
  });
  if (sources.size !== 1) return message;
  return { ...message, content: `${[...sources][0]} → ${target}` };
}

// Older brokers could append a synthetic copy of the run to a partial page.
// Only trim that copy when the page identifies the same completed reply or
// contains a later step from its event stream. Never trim native rows.
function legacySnapshotMessages(detail: SessionHistoryDetail | null) {
  const rows = detail?.messages ?? [];
  const runId = detail?.snapshotRunId;
  if (!runId || !isFullHistory(detail)) return rows;
  const run = `__native_run:${runId}`;
  const reasoning = `__native_reasoning:${runId}:`;
  const projected = (row: typeof rows[number]) => row.name === run || row.name?.startsWith(reasoning);
  const first = rows.findIndex(projected);
  if (first < 0) return rows;

  const events = detail.events ?? [];
  const replyId = events.find(event => event.type === "done")?.forkPoint?.messageId;
  const saved = rows.slice(0, first).filter(row => row.role === "assistant");
  if (replyId && saved.some(row => row.content && row.presentation?.forkPoint?.messageId === replyId)) {
    return rows.filter(row => !projected(row));
  }
  if (rows[first].role !== "user") return rows;

  const tools = new Set(saved.flatMap(row => row.toolCalls?.map(call => call.id) ?? []));
  const thoughts = new Set(saved.flatMap(row => row.presentation?.reasoning?.map(section => section.itemId) ?? []));
  const match = events.findIndex(event =>
    (event.type === "tool_call" && event.toolCall && tools.has(event.toolCall.id))
    || (event.type === "reasoning_summary_delta" && event.itemId && thoughts.has(event.itemId)));
  if (match < 0) return rows;
  const earlier = events.slice(0, match);
  const earlierTools = new Set(earlier.flatMap(event => event.toolCall?.id ?? []));
  const earlierThoughts = new Set(earlier.map(event => event.itemId));
  return rows.flatMap(row => {
    if (!projected(row)) return [row];
    if (row.role === "user") return [];
    if (row.name?.startsWith(reasoning)) return earlierThoughts.has(row.name.slice(reasoning.length)) ? [] : [row];
    const toolCalls = row.toolCalls?.filter(call => !earlierTools.has(call.id));
    if (toolCalls?.length === row.toolCalls?.length) return [row];
    return row.content || toolCalls?.length ? [{ ...row, toolCalls }] : [];
  });
}

function restoreSessionMessages(
  detail: SessionHistoryDetail | null,
  recoverEventTools = true,
): ChatMessage[] {
  const events = detail?.events ?? [];
  const persisted = legacySnapshotMessages(detail);
  const receipts = new Map(events.flatMap(event => event.type === "approval_resolved" && event.questionId
    ? [[event.questionId, event.resolvedQuestion] as const] : []));
  const eventToolResults = new Map<string, { content: string; isError?: boolean }>();
  for (const event of events) {
    if (event.type === "tool_result" && event.result && "toolCallId" in event.result && event.result.toolCallId) {
      eventToolResults.set(event.result.toolCallId, {
        content: event.result.content ?? "",
        isError: event.result.isError,
      });
    }
  }

  const messageToolResults = toolResultsByMessage(persisted);
  const restoreRow = (raw: typeof persisted[number]): ChatMessage | null => {
      const message = toChatMessage(raw);
      if (message.role === "assistant" && message.name === "__thread_switch__") {
        return restoreSwitchDivider(message, detail?.segments);
      }
      // A Bot snapshot can still contain the pending row after the backing
      // session's receipt has already arrived in the event stream.
      const card = message.askUser;
      if (card && !card.answered && !card.cancelled && receipts.has(card.questionId)) {
        const receipt = receipts.get(card.questionId);
        const cancelled = receipt?.status === "cancelled";
        const answer = cancelled ? undefined : receipt?.answer ?? "已处理";
        return { ...message, askUser: { ...card, answered: !cancelled, cancelled, answer } };
      }
      if (message.isCompactionSummary) return message;
      if (message.role === "assistant" && message.toolCalls?.length) {
        const visibleToolCalls = message.toolCalls.filter((toolCall) => toolCall.name !== "ask_user");
        if (visibleToolCalls.length === 0 && !message.content.trim()) return null;
        return {
          ...message,
          toolCalls: visibleToolCalls.map((toolCall) => {
            const resultMessage = messageToolResults.get(raw)?.get(toolCall.id);
            if (resultMessage) return {
              ...toolCall,
              ...(resultMessage.toolResultRef
                ? {
                    resultRef: resultMessage.toolResultRef,
                    isError: resultMessage.toolResultRef.isError ?? resultMessage.isError ?? toolCall.isError,
                  }
                : { result: resultMessage.content ?? "", isError: resultMessage.isError ?? toolCall.isError }),
            };
            const eventResult = eventToolResults.get(toolCall.id);
            return eventResult
              ? { ...toolCall, result: eventResult.content, isError: eventResult.isError }
              : toolCall;
          }),
        };
      }
      if (
        message.role === "user"
        && message.name
        && !message.isSteered
        && message.name !== "__compaction_checkpoint__"
        && !message.name.startsWith("__native_")
      ) {
        return { ...message, agentName: message.name };
      }
      return message;
  };
  let restored: ChatMessage[] = [];
  // Position (index in restored) right after the message owning each ask_user tool call.
  const questionAnchorAt = new Map<string, number>();
  for (const raw of persisted) {
    if ((raw.role !== "user" && raw.role !== "assistant") || raw.name === "__interrupt__") continue;
    const chat = restoreRow(raw);
    if (chat) restored.push(chat);
    for (const call of raw.toolCalls ?? []) {
      if (call.name === "ask_user" && call.id) questionAnchorAt.set(call.id, restored.length);
    }
  }

  const recoveryEvents = !recoverEventTools && detail?.history?.delivery === "core"
    ? events.filter((event) => event.type === "text_chunk" && event.messagePhase === "final_answer"
      && !(detail.history?.revision && event.turnId && event.itemId))
    : events;
  const recovered = recoverEventOnlyAssistant(recoveryEvents, recoverEventTools);
  if (!restored.some((message) => message.role === "assistant" && !message.isCompactionSummary) && recovered) {
    const insertAfter = restored.findLastIndex(
      (message) => message.role === "user" && !message.isCompactionSummary,
    );
    restored = insertAfter >= 0
      ? [...restored.slice(0, insertAfter + 1), recovered, ...restored.slice(insertAfter + 1)]
      : [...restored, recovered];
  }
  const visibleQuestionIds = new Set(
    restored.flatMap((message) => message.askUser?.questionId ? [message.askUser.questionId] : []),
  );
  const pendingCards: Array<{ insertAt: number; order: number; card: ChatMessage }> = [];
  events.forEach((event, order) => {
    if (
      event.type !== "ask_user"
      || !event.questionId
      || receipts.has(event.questionId)
      || visibleQuestionIds.has(event.questionId)
    ) return;
    visibleQuestionIds.add(event.questionId);
    const toolCallId = questionEventToolCallId(event);
    pendingCards.push({
      insertAt: (toolCallId ? questionAnchorAt.get(toolCallId) : undefined) ?? Number.MAX_SAFE_INTEGER,
      order,
      card: {
        id: `question:${event.questionId}`,
        role: "assistant",
        content: "",
        askUser: {
          questionId: event.questionId,
          question: event.question ?? "",
          options: event.options,
          fields: event.fields,
          multiSelect: event.multiSelect,
          cancellable: event.cancellable,
          allowFreeText: event.allowFreeText,
          ...(toolCallId ? { toolCallId } : {}),
        },
        timestamp: Date.now(),
      },
    });
  });
  if (pendingCards.length) {
    // Insert each question beside its originating tool call; fall back to the tail
    // only when the caller's anchor is outside this history page.
    pendingCards.sort((a, b) => a.insertAt - b.insertAt || a.order - b.order);
    const merged: ChatMessage[] = [];
    let cursor = 0;
    for (const item of pendingCards) {
      const target = item.insertAt === Number.MAX_SAFE_INTEGER ? restored.length : Math.min(item.insertAt, restored.length);
      while (cursor < target) merged.push(restored[cursor++]);
      merged.push(item.card);
    }
    while (cursor < restored.length) merged.push(restored[cursor++]);
    restored = merged;
  }
  return restored;
}

function toChatMessage(message: NonNullable<SessionHistoryDetail["messages"]>[number]): ChatMessage {
  if (message.name === "__compaction_checkpoint__") {
    let summary = "";
    let sourceOrdinals: number[] | undefined;
    try {
      const checkpoint = JSON.parse(message.content ?? "{}");
      if (typeof checkpoint.summary === "string") summary = checkpoint.summary;
      if (Array.isArray(checkpoint.sourceOrdinals)) {
        sourceOrdinals = checkpoint.sourceOrdinals.filter((n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
      }
    } catch {
      // Invalid legacy checkpoints render as an empty boundary marker.
    }
    return {
      id: message.historyId ?? crypto.randomUUID(),
      role: message.role === "assistant" ? "assistant" : "user",
      content: summary,
      sourceOrdinals,
      name: message.name,
      isCompactionSummary: true,
      presentation: message.presentation,
      timestamp: Date.now(),
    };
  }
  // Match the optimistic composer input before reconciling native turn boundaries.
  const projected = separateMemoryReference({ ...message, role: message.role ?? "", content: message.content ?? "" });
  const { content, presentation } = projected;
  const request = message.role === "user" ? parseNativeTurnInput(content) : undefined;
  const fileAttachmentNames = message.role === "user" && presentation?.rawContent
    ? readPromptAttachmentNames(presentation.rawContent)
    : [];
  return {
    id: (message.role === "assistant" ? presentation?.nativeMessageId : undefined) ?? message.historyId ?? crypto.randomUUID(),
    role: message.role as "user" | "assistant" | "tool",
    content: request?.content ?? content,
    ...(request?.agentName ? { agentName: request.agentName } : {}),
    toolCalls: message.toolCalls?.length ? message.toolCalls : undefined,
    toolCallId: message.toolCallId,
    toolResultRef: message.toolResultRef,
    name: message.name,
    ...((message.role === "user" && message.name === CA_STEERING_MESSAGE_NAME)
      || message.name?.startsWith("__native_steered:") || message.name === "__native_steering_pending" ? { isSteered: true } : {}),
    presentation,
    ...(fileAttachmentNames.length ? { fileAttachmentNames } : {}),
    ...(presentation?.question ? { askUser: {
      ...presentation.question,
      answered: presentation.question.status === "answered",
      cancelled: presentation.question.status === "cancelled",
    } } : {}),
    timestamp: Date.now(),
  };
}

function restoreCodexLiveExecutionEvents(
  messages: ChatMessage[],
  events: readonly PersistedHistoryEvent[],
): ChatMessage[] {
  const completedTurns = new Set(messages.flatMap(message => (
    message.presentation?.agentMessagePhase === "final_answer" && message.presentation.forkPoint?.turnId
      ? [message.presentation.forkPoint.turnId] : []
  )));
  return events.reduce((current, event) => {
    if (!event.turnId) return current;
    let liveEvent: CodexLiveExecutionEvent | null = null;
    if (event.type === "runtime_progress" && event.progressId === CONTEXT_COMPACTION_PROGRESS_ID
      && event.status === "completed" && event.itemId && event.label) {
      const marker = current.find(message => message.id === `${CONTEXT_COMPACTION_PROGRESS_ID}:${event.itemId}`);
      if (marker && !marker.presentation?.executionTrace) return current;
      return applyCodexLiveExecutionEvent(current, event.turnId, {
        type: "compaction_completed", itemId: event.itemId, label: event.label,
      }, undefined, marker?.presentation?.executionTrace);
    }
    if (
      event.type === "text_chunk"
      && ((event.isAsyncNotice && event.itemId) || event.messagePhase === "commentary" || (event.messagePhase === "final_answer" && event.itemId
        && !completedTurns.has(event.turnId)))
      && typeof event.text === "string"
      && event.text
    ) {
      liveEvent = {
        type: "text_chunk",
        text: event.text,
        turnId: event.turnId,
        itemId: event.itemId,
        messagePhase: event.messagePhase,
        isAsyncNotice: event.isAsyncNotice,
      };
    } else if (
      event.type === "reasoning_summary_delta"
      && event.itemId
      && Number.isSafeInteger(event.sectionIndex)
      && typeof event.delta === "string"
    ) {
      liveEvent = {
        type: "reasoning_summary_delta",
        turnId: event.turnId,
        itemId: event.itemId,
        sectionIndex: event.sectionIndex!,
        delta: event.delta,
      };
    } else if (event.type === "tool_call" && event.toolCall) {
      liveEvent = { type: "tool_call", turnId: event.turnId, toolCall: event.toolCall };
    } else if (event.type === "tool_result" && event.result && "toolCallId" in event.result && event.result.toolCallId) {
      liveEvent = {
        type: "tool_result",
        turnId: event.turnId,
        result: {
          toolCallId: event.result.toolCallId,
          content: event.result.content ?? "",
          isError: event.result.isError,
        },
      };
    }
    return liveEvent
      ? applyCodexLiveExecutionEvent(current, event.turnId, liveEvent)
      : current;
  }, messages);
}

function recoverEventOnlyAssistant(
  events: PersistedHistoryEvent[],
  includeTools = true,
): ChatMessage | null {
  let content = "";
  const toolCalls: NonNullable<ChatMessage["toolCalls"]> = [];
  const toolCallsById = new Map<string, NonNullable<ChatMessage["toolCalls"]>[number]>();
  for (const event of events) {
    if (event.type === "text_chunk" && event.text) content += event.text;
    if (includeTools && event.type === "tool_call" && event.toolCall) {
      const toolCall = {
        id: event.toolCall.id,
        name: event.toolCall.name,
        arguments: event.toolCall.arguments,
      };
      toolCalls.push(toolCall);
      toolCallsById.set(toolCall.id, toolCall);
    }
    if (includeTools && event.type === "tool_result" && event.result && "toolCallId" in event.result && event.result.toolCallId) {
      const toolCall = toolCallsById.get(event.result.toolCallId);
      if (toolCall) {
        toolCall.result = event.result.content ?? "";
        toolCall.isError = event.result.isError;
      }
    }
  }
  if (!content.trim() && toolCalls.length === 0) return null;
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    content: content.trim(),
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    timestamp: Date.now(),
  };
}
