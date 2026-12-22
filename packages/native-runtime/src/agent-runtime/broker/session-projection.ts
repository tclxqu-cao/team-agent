import {
  cleanEngineHistory,
  mergeReasoningSummaryDelta,
  reconcileOpenCodeProjection,
  sessionHistoryMessageId,
  type ContextHandoff,
  type Message,
  type RunResult,
  type SessionGoal,
  type SessionGoalState,
  type SessionQueryIndex,
  type ToolPermissionMode,
} from "@agent/core";
import { restoreAcpQuestionHistory } from "../acp/acp-session-projection.js";
import {
  codexSkillPrompt,
  codexTraceHistoryId,
  parseExplicitSkillInvocation,
} from "../codex/codex-session-format.js";
import { contextForkPoints, supportsContextFork } from "../session/context-session-fork.js";
import { isHarnessContextMessage, isHarnessSteeredMessage } from "../deepseek-harness/deepseek-harness-codec.js";
import { isOpenCodeQuestionId } from "../opencode/opencode-questions.js";
import type { UnifiedSessionDetail, UnifiedSessionSummary } from "../types.js";
import type { BrokerRunEvent, BrokerRunRecord } from "./contracts.js";
import { BROKER_RESTART_MESSAGE, parseAgentEvent } from "./session-state.js";

export interface StoredTurnCompletionRow {
  run_id: string;
  session_id: string;
  input: string;
  final_text: string;
  duration_ms: number;
  completed_at: number;
  result?: string | null;
  final_message_id?: string | null;
}

export function restoreHarnessRunInputIdentity(
  messages: Message[],
  run: BrokerRunRecord | null,
  sourceMessageId: string | undefined,
): Message[] {
  if (run?.agentType !== "deepseek-harness" || !run.goalId || !sourceMessageId) return messages;
  // Same-turn clarifications may repeat the original words. Only the initial
  // input owns the queue receipt; those later messages retain native identities.
  let inputIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user" || isHarnessContextMessage(message) || isHarnessSteeredMessage(message)) continue;
    if (message.content === run.input) inputIndex = index;
    break;
  }
  const name = `__native_harness_input:${sourceMessageId}`;
  if (inputIndex < 0 || (messages[inputIndex].historyId === sourceMessageId && messages[inputIndex].name === name)) return messages;
  return messages.map((message, index) => index === inputIndex ? { ...message, historyId: sourceMessageId, name } : message);
}

function harnessInputSourceId(message: Message): string | undefined {
  const prefix = "__native_harness_input:";
  return message.role === "user" && message.name?.startsWith(prefix) ? message.name.slice(prefix.length) : undefined;
}

/** Generic history paging assigns ordinal IDs; retain the accepted Harness input's receipt. */
export function restoreHarnessPagedInputIdentity(detail: UnifiedSessionDetail): UnifiedSessionDetail {
  if (detail.agentType !== "deepseek-harness") return detail;
  return { ...detail, messages: detail.messages.map(message => {
    const sourceId = harnessInputSourceId(message);
    return sourceId && message.historyId !== sourceId ? { ...message, historyId: sourceId } : message;
  }) };
}

/** Query navigation and the returned page must target the same message ID. */
export function restoreHarnessInputQueryIdentity(index: SessionQueryIndex, messages: Message[]): SessionQueryIndex {
  const aliases = new Map<string, string>();
  let visibleIndex = 0;
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const sourceId = harnessInputSourceId(message);
    if (sourceId) aliases.set(sessionHistoryMessageId(visibleIndex, message), sourceId);
    visibleIndex += 1;
  }
  if (!aliases.size) return index;
  return { ...index, entries: index.entries.map(entry => {
    const sourceId = aliases.get(entry.messageId);
    return sourceId ? { ...entry, messageId: sourceId } : entry;
  }) };
}

export function codexSkillRunInputIndex(
  messages: Message[],
  run: BrokerRunRecord | null,
  events: BrokerRunEvent[],
): number {
  if (run?.agentType !== "codex") return -1;
  const invocation = parseExplicitSkillInvocation(run.input);
  if (!invocation) return -1;
  const initialTurn = events.find(({ event }) => "turnId" in event && event.turnId)?.event;
  const completedTurn = events.find(({ event }) => event.type === "done")?.event;
  const turnId = initialTurn && "turnId" in initialTurn ? initialTurn.turnId
    : completedTurn?.type === "done" ? completedTurn.forkPoint?.turnId : undefined;
  if (!turnId) return -1;

  // Only the initial native user item is the broker's input. A later
  // clarification may contain the same skill command and must stay separate.
  const nativeInput = codexSkillPrompt(invocation);
  return messages.findIndex(({ role, content, presentation }) => role === "user"
    && content === nativeInput && presentation?.executionTrace?.turnId === turnId
    && presentation.executionTrace.segmentIndex === 0);
}

// A Codex snapshot can include compaction notices between streamed messages.
// Match native items even while the turn is open or the broker was interrupted.
function reconcileCodexReplayText(projected: Message[], events: BrokerRunEvent[]): Set<string> {
  const nativeIndices = new Map<string, number>();
  const completedTurns = new Set<string>();
  for (const [index, message] of projected.entries()) {
    if (message.role !== "assistant" || !message.content) continue;
    const id = message.presentation?.nativeMessageId ?? message.historyId;
    if (id) nativeIndices.set(id, index);
    const turnId = message.presentation?.forkPoint?.turnId;
    if (turnId) completedTurns.add(turnId);
  }

  const matched = new Set<string>();
  const partialReplay = new Map<number, string>();
  for (const { event } of events) {
    if (event.type !== "text_chunk" || !event.turnId || !event.text) continue;
    const id = codexTraceHistoryId(event.turnId, "agent", event.itemId);
    if (!id) continue;
    const index = nativeIndices.get(id);
    if (index === undefined) continue;
    matched.add(id);
    if (!completedTurns.has(event.turnId)) {
      partialReplay.set(index, (partialReplay.get(index) ?? "") + event.text);
    }
  }
  for (const [index, text] of partialReplay) {
    const message = projected[index];
    if (text.length > message.content.length && text.startsWith(message.content)) {
      projected[index] = { ...message, content: text };
    }
  }
  return matched;
}

export function mergeProjectionMessages(
  messages: Message[],
  run: BrokerRunRecord | null,
  events: BrokerRunEvent[],
  runUserIndex = -1,
): Message[] {
  if (!run) return messages;
  if (
    run.status === "terminal"
    && events.some(({ event }) => event.type === "error" && event.code === "SESSION_OCCUPIED")
    && !events.some(({ event }) => (
      event.type === "text_chunk"
      || event.type === "reasoning_summary_delta"
      || event.type === "tool_call"
    ))
  ) {
    return messages;
  }
  const isHarness = run.agentType === "deepseek-harness";
  const preserveNativeOrder = isHarness || run.agentType === "qoder" || run.agentType === "zcode" || run.agentType === "workbuddy"
    || run.agentType === "copilot" || run.agentType === "grok" || run.agentType === "agy";
  const isRunUser = (message: Message) => message.role === "user"
    && (!isHarness || (!isHarnessContextMessage(message) && !isHarnessSteeredMessage(message)));
  const projected = [...messages];
  for (let index = projected.length - 1; runUserIndex < 0 && index >= 0; index -= 1) {
    const message = projected[index];
    if (!isRunUser(message) || message.content !== run.input) continue;
    runUserIndex = index;
    break;
  }
  const hasPersistedRunInput = runUserIndex >= 0;
  let nextUserIndex = projected.length;
  for (let index = runUserIndex + 1; hasPersistedRunInput && index < projected.length; index += 1) {
    if (!isRunUser(projected[index])) continue;
    // OpenCode accepts additional prompts inside the running request. Text
    // already persisted after such a prompt also consumes streamed deltas.
    if (run.agentType === "opencode" && run.status === "active") break;
    nextUserIndex = index;
    break;
  }
  const reconciledCodexItems = run.agentType === "codex" ? reconcileCodexReplayText(projected, events) : null;
  const persistedAssistantText = hasPersistedRunInput
    ? projected
      .slice(runUserIndex + 1, nextUserIndex)
      .filter((message) => message.role === "assistant" && (!reconciledCodexItems || (
        message.name !== "__compaction_checkpoint__"
        && !reconciledCodexItems.has(message.presentation?.nativeMessageId ?? message.historyId ?? "")
      )))
      .map((message) => message.content)
      .join("")
    : null;
  const nativeTurn = preserveNativeOrder && hasPersistedRunInput ? projected.slice(runUserIndex + 1, nextUserIndex) : [];
  const nativeReasoning = nativeTurn.flatMap((message) => (
    (message.presentation?.reasoning ?? []).map((section) => ({ message, section }))
  ));
  const persistedReasoningText = nativeReasoning.map(({ section }) => section.text).join("");
  let consumedReasoningText = 0;
  let insertionIndex = hasPersistedRunInput ? runUserIndex + 1 : projected.length;
  let consumedAssistantText = 0;
  if (!hasPersistedRunInput) {
    projected.push({ role: "user", content: run.input, name: `__native_run:${run.runId}` });
    insertionIndex = projected.length;
  }
  const eventMessages: Message[] = [];
  let activeAssistantIndex: number | null = null;
  for (const { event } of events) {
    // Harness commits each model step before its tools; later text belongs after their results.
    if (isHarness && (event.type === "text_done" || event.type === "tool_result")) {
      activeAssistantIndex = null;
      continue;
    }
    // Older ZCode runs recorded the raw tool before its dedicated question card.
    if (run.agentType === "zcode" && event.type === "tool_call" && event.toolCall.name === "AskUserQuestion") continue;
    if (event.type === "reasoning_summary_delta") {
      const name = `__native_reasoning:${run.runId}:${event.itemId}`;
      let index = eventMessages.findIndex((message) => message.name === name);
      if (index < 0) {
        index = eventMessages.length;
        eventMessages.push({ role: "assistant", content: "", name, presentation: { reasoning: [] } });
      }
      const message = eventMessages[index];
      eventMessages[index] = {
        ...message,
        presentation: {
          ...message.presentation,
          reasoning: mergeReasoningSummaryDelta(message.presentation?.reasoning, event),
        },
      };
      activeAssistantIndex = null;
      continue;
    }
    if (event.type !== "text_chunk" && event.type !== "tool_call") continue;
    if (event.type === "text_chunk" && event.turnId && reconciledCodexItems?.size) {
      const id = codexTraceHistoryId(event.turnId, "agent", event.itemId);
      if (id && reconciledCodexItems.has(id)) {
        activeAssistantIndex = null;
        continue;
      }
    }
    if (activeAssistantIndex === null) {
      activeAssistantIndex = eventMessages.length;
      eventMessages.push({ role: "assistant", content: "", name: `__native_run:${run.runId}` });
    }
    const message = eventMessages[activeAssistantIndex];
    eventMessages[activeAssistantIndex] = event.type === "text_chunk"
      ? { ...message, content: message.content + event.text }
      : { ...message, toolCalls: [...(message.toolCalls ?? []), event.toolCall] };
  }
  for (const message of eventMessages) {
    const reasoning = message.presentation?.reasoning;
    if (reasoning?.length) {
      const text = reasoning.map((section) => section.text).join("");
      const remaining = persistedReasoningText.slice(consumedReasoningText);
      // Some native protocols give live reasoning a different ID from JSONL.
      // Reconcile ordered text only inside this run's persisted user turn.
      if (text && remaining.startsWith(text)) {
        consumedReasoningText += text.length;
        let offset = 0;
        for (const entry of nativeReasoning) {
          if (offset < consumedReasoningText) {
            insertionIndex = Math.max(insertionIndex, projected.indexOf(entry.message) + 1);
          }
          offset += entry.section.text.length;
        }
        continue;
      }
      const last = nativeReasoning.at(-1);
      const index = last ? projected.indexOf(last.message) : -1;
      if (remaining && text.startsWith(remaining) && last && index >= 0) {
        const suffix = text.slice(remaining.length);
        projected[index] = {
          ...last.message,
          presentation: {
            ...last.message.presentation,
            reasoning: (last.message.presentation?.reasoning ?? []).map((section) => section === last.section
              ? { ...section, text: section.text + suffix }
              : section),
          },
        };
        consumedReasoningText = persistedReasoningText.length;
        insertionIndex = Math.max(insertionIndex, index + 1);
        continue;
      }
      const historyIndex = projected.findIndex((entry) => (
        (!preserveNativeOrder || !hasPersistedRunInput || nativeTurn.includes(entry))
        && entry.presentation?.reasoning?.some(
          (section) => reasoning.some((candidate) => candidate.itemId === section.itemId),
        )
      ));
      if (historyIndex < 0) {
        if (preserveNativeOrder) {
          projected.splice(insertionIndex, 0, message);
          insertionIndex += 1;
        } else projected.push(message);
      } else {
        const historyMessage = projected[historyIndex];
        const historyReasoning = historyMessage.presentation?.reasoning ?? [];
        const merged = [...historyReasoning];
        for (const candidate of reasoning) {
          const index = merged.findIndex((section) => (
            section.itemId === candidate.itemId && section.sectionIndex === candidate.sectionIndex
          ));
          if (index < 0) merged.push(candidate);
          else if (candidate.text.startsWith(merged[index].text)) merged[index] = candidate;
        }
        projected[historyIndex] = {
          ...historyMessage,
          presentation: {
            ...historyMessage.presentation,
            reasoning: merged.sort((left, right) => left.sectionIndex - right.sectionIndex),
          },
        };
        if (hasPersistedRunInput) insertionIndex = Math.max(insertionIndex, historyIndex + 1);
      }
      continue;
    }
    const missing = missingProjectionMessage(
      projected,
      message,
      persistedAssistantText?.slice(consumedAssistantText) ?? null,
    );
    consumedAssistantText += missing.consumedAssistantText;
    let textOffset = 0;
    const toolIds = new Set(message.toolCalls?.map((tool) => tool.id));
    for (const entry of nativeTurn) {
      const consumedText = entry.role === "assistant" && entry.content
        && textOffset < consumedAssistantText;
      if (entry.role === "assistant") textOffset += entry.content.length;
      if (consumedText || entry.toolCalls?.some((tool) => toolIds.has(tool.id))
        || (entry.toolCallId && toolIds.has(entry.toolCallId))) {
        insertionIndex = Math.max(insertionIndex, projected.indexOf(entry) + 1);
      }
    }
    if (missing.message) {
      if (preserveNativeOrder) {
        projected.splice(insertionIndex, 0, missing.message);
        insertionIndex += 1;
      } else projected.push(missing.message);
    }
  }
  return run.agentType === "opencode"
    ? reconcileOpenCodeProjection(projected, run.runId, events.map(({ event }) => event))
    : projected;
}

interface NativeTurnCandidate {
  turnIndex: number;
  userIndex: number;
  assistantIndex: number;
  input: string;
  finalText: string;
  combinedText: string;
  runId?: string;
  finalMessageId?: string;
  hasCompletionDuration: boolean;
}

export function readCompletionResult(row: Pick<StoredTurnCompletionRow, "result">): RunResult | undefined {
  try { return row.result ? JSON.parse(row.result) as RunResult : undefined; }
  catch { return undefined; }
}

export function applyTurnCompletions(
  messages: Message[],
  rows: StoredTurnCompletionRow[],
  options: { windowed?: boolean } = {},
): Message[] {
  const turns: NativeTurnCandidate[] = [];
  const isTurnInput = (message: Message) => message.role === "user"
    && !message.name?.startsWith("__native_steered:") && message.name !== "__native_steering_pending";
  let turnIndex = 0;
  for (let userIndex = 0; userIndex < messages.length; userIndex += 1) {
    const userMessage = messages[userIndex];
    if (!isTurnInput(userMessage)) continue;
    let nextUserIndex = messages.length;
    for (let index = userIndex + 1; index < messages.length; index += 1) {
      if (isTurnInput(messages[index])) {
        nextUserIndex = index;
        break;
      }
    }
    let assistantIndex = -1;
    for (let index = userIndex + 1; index < nextUserIndex; index += 1) {
      const candidate = messages[index];
      if (
        candidate.role === "assistant"
        && candidate.content.trim()
        && !candidate.toolCalls?.length
        && candidate.presentation?.agentMessagePhase !== "commentary"
      ) {
        assistantIndex = index;
      }
    }
    const turnMessages = messages.slice(userIndex + 1, nextUserIndex);
    const answer = messages[assistantIndex];
    turns.push({
      turnIndex,
      userIndex,
      assistantIndex,
      input: userMessage.content,
      finalText: answer?.content ?? "",
      finalMessageId: answer?.presentation?.forkPoint?.messageId ?? answer?.presentation?.nativeMessageId ?? answer?.historyId,
      hasCompletionDuration: [userMessage, ...turnMessages].some(({ presentation }) =>
        typeof presentation?.completionDurationMs === "number"
        && Number.isFinite(presentation.completionDurationMs) && presentation.completionDurationMs >= 0),
      combinedText: turnMessages.filter((message) => message.role === "assistant").map((message) => message.content).join(""),
      runId: userMessage.name?.startsWith("__native_run:") ? userMessage.name.slice("__native_run:".length)
        : userMessage.presentation?.runResult?.runId ?? turnMessages.find((message) => message.presentation?.runResult)?.presentation?.runResult?.runId,
    });
    turnIndex += 1;
  }

  const matchableRows = rows.flatMap((row) => {
    const result = readCompletionResult(row);
    const candidateIndexes = turns.flatMap((turn, index) => {
      if (turn.runId) return turn.runId === row.run_id ? [index] : [];
      if (row.final_message_id) return turn.finalMessageId === row.final_message_id ? [index] : [];
      // A page-local unique text match may still refer to an identical off-page turn.
      if (options.windowed || turn.input !== row.input) return [];
      const textMatches = result?.status && result.status !== "completed"
        ? turn.combinedText === row.final_text || turn.finalText === row.final_text
        // Native runtimes stream commentary and final text into the same run receipt.
        : turn.assistantIndex >= 0 && (turn.finalText === row.final_text || turn.combinedText === row.final_text);
      return textMatches ? [index] : [];
    });
    return candidateIndexes.length > 0 ? [{ row, result, candidateIndexes }] : [];
  });
  if (matchableRows.length === 0) return messages;

  const earliest: number[] = [];
  let previous = -1;
  for (const entry of matchableRows) {
    const selected = entry.candidateIndexes.find((candidate) => candidate > previous);
    if (selected === undefined) return messages;
    earliest.push(selected);
    previous = selected;
  }

  const latest = new Array<number>(matchableRows.length);
  let next = turns.length;
  for (let index = matchableRows.length - 1; index >= 0; index -= 1) {
    const candidates = matchableRows[index].candidateIndexes;
    const selected = [...candidates].reverse().find((candidate) => candidate < next);
    if (selected === undefined) return messages;
    latest[index] = selected;
    next = selected;
  }

  const completed = [...messages];
  for (let index = 0; index < matchableRows.length; index += 1) {
    if (earliest[index] !== latest[index]) continue;
    const { row, result } = matchableRows[index];
    const durationMs = row.duration_ms;
    if (!Number.isFinite(durationMs) || durationMs < 0) continue;
    const turn = turns[earliest[index]];
    const messageIndex = turn.assistantIndex >= 0 ? turn.assistantIndex : turn.userIndex;
    const message = completed[messageIndex];
    completed[messageIndex] = {
      ...message,
      presentation: {
        ...message.presentation,
        ...(!turn.hasCompletionDuration && (!result || result.status === "completed") ? { completionDurationMs: durationMs } : {}),
        ...(result ? { runResult: result } : {}),
      },
    };
  }
  return completed;
}

/**
 * ZCode persists a failed input before model creation finishes. When the
 * composer retries that input successfully, the native history contains both
 * attempts but does not expose a broker run ID to identify them. The broker
 * result attached by applyTurnCompletions is the only reliable distinction.
 * Remove the failed attempt's whole turn while preserving intentional repeated
 * inputs whose earlier turns completed normally.
 */
export function collapseFailedZCodeRetries(messages: Message[]): Message[] {
  const isTurnInput = (message: Message) => message.role === "user"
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
    const result = messages.slice(start, end)
      .map(message => message.presentation?.runResult)
      .find(Boolean);
    const completed = result?.status === "completed"
      || messages.slice(start, end).some(message => {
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

function missingProjectionMessage(
  messages: Message[],
  candidate: Message,
  persistedAssistantText: string | null,
): { message: Message | null; consumedAssistantText: number } {
  const assistantMessages = messages.filter((message) => message.role === "assistant");
  let content = candidate.content;
  let consumedAssistantText = 0;
  if (content && persistedAssistantText !== null) {
    if (content.startsWith(persistedAssistantText)) {
      consumedAssistantText = persistedAssistantText.length;
      content = content.slice(consumedAssistantText);
    } else if (persistedAssistantText.startsWith(content)) {
      consumedAssistantText = content.length;
      content = "";
    }
  } else if (content && assistantMessages.some((message) => message.content === content)) {
    content = "";
  }
  const projectedToolIds = new Set(assistantMessages.flatMap(
    (message) => message.toolCalls?.map((toolCall) => toolCall.id) ?? [],
  ));
  const toolCalls = candidate.toolCalls?.filter((toolCall) => !projectedToolIds.has(toolCall.id));
  return {
    consumedAssistantText,
    message: !content && !toolCalls?.length
      ? null
      : {
          ...candidate,
          content,
          toolCalls: toolCalls?.length ? toolCalls : undefined,
        },
  };
}


export interface SessionProjectionOptions {
  mergeProjection?: boolean;
  includePendingQuestions?: boolean;
  windowed?: boolean;
}

export interface SessionSummaryFacts {
  lockRevision: number;
  occupancy: NonNullable<UnifiedSessionSummary["occupancy"]>;
  active: BrokerRunRecord | null;
  policy: ToolPermissionMode;
  completion?: { completed_at: number; result: string | null; terminal_event: string | null };
  title: string | null;
  goalState?: SessionGoalState;
}

export interface SessionHistoryFacts {
  fork: ContextHandoff | null;
  handoffs: { summaryText: string }[];
  projection: { run: BrokerRunRecord | null; events: BrokerRunEvent[] };
  storedCompletions: StoredTurnCompletionRow[];
  interruptedCopilotRuns: Set<string> | null;
  acpQuestions: Array<{ input: string; payload: string }>;
  harnessInputSourceId?: string;
  copilotSteering: {
    queuedIds: Set<string>;
    rows: Array<{ item: string; run_id: string | null; steering_turn_id: string | null; runInput: string | null }>;
  } | null;
}

export function projectSessionSummary(summary: UnifiedSessionSummary, facts: SessionSummaryFacts): UnifiedSessionSummary {
  const { lockRevision, occupancy, active, policy, completion, title, goalState } = facts;
  const terminal = completion?.terminal_event ? parseAgentEvent(completion.terminal_event) : undefined;
  const completed = completion && (completion.result ? readCompletionResult(completion)?.status === "completed"
    : terminal?.type === "done" && (!terminal.result || terminal.result.status === "completed"));
  return {
    ...summary,
    title: title ?? summary.title,
    occupancy,
    status: active ? "running" : summary.status,
    ...(completed ? { completedAt: new Date(completion.completed_at).toISOString() } : {}),
    canResume: !summary.readOnly && occupancy !== "owned-externally"
      && (summary.compatibility === undefined || summary.compatibility.status === "direct"),
    canDelete: !active,
    permissionMode: policy,
    occupancyRevision: lockRevision,
    controller: active?.controller ?? null,
    ...(goalState ? { goalState } : {}),
    messageQueueVersion: 1,
  };
}

export function projectSessionDetail(
  detail: UnifiedSessionDetail,
  summary: UnifiedSessionSummary,
  facts: SessionHistoryFacts,
  options: SessionProjectionOptions,
): UnifiedSessionDetail {
  const { fork, handoffs, projection, acpQuestions, storedCompletions, interruptedCopilotRuns } = facts;
  const canForkWithHistory = supportsContextFork(detail.agentType);
  if (acpQuestions.length) {
    detail = { ...detail, messages: restoreAcpQuestionHistory(detail.messages, acpQuestions.flatMap(({ input, payload }) => {
      const event = parseAgentEvent(payload);
      return event?.type === "approval_resolved" && event.resolvedQuestion ? [{ input, event }] : [];
    })) };
  }
  if (handoffs.length) detail = { ...detail, messages: cleanEngineHistory(detail.messages, handoffs) };
  // Windowed pages that exclude the session tail must not merge the retained
  // run: the merge anchors on the run's user message and appends the whole
  // live turn when it is absent, which would inject tail content into an
  // older page (the legacy path merges before cutting the window).
  const mergeProjection = options.mergeProjection ?? true;
  const skillInputIndex = codexSkillRunInputIndex(detail.messages, projection.run, projection.events);
  let historyMessages = detail.messages;
  if (skillInputIndex >= 0 && projection.run) {
    historyMessages = [...historyMessages];
    historyMessages[skillInputIndex] = { ...historyMessages[skillInputIndex], content: projection.run.input };
  }
  const projectedMessages = mergeProjection
    ? mergeProjectionMessages(historyMessages, projection.run, projection.events, skillInputIndex)
    : historyMessages;
  const completionRows = interruptedCopilotRuns
    ? storedCompletions.filter(row => !interruptedCopilotRuns.has(row.run_id))
    : storedCompletions;
  const windowed = options.windowed ?? (!!detail.history && (detail.history.delivery === "core" || detail.history.delivery === "trace"
    || detail.history.olderCursor != null || detail.history.newerCursor != null
    || detail.history.totalItems > detail.messages.length));
  const latestCompletion = completionRows.at(-1);
  let completionMessages = projectedMessages;
  if (!windowed && projection.run?.status !== "active" && latestCompletion
    && !projectedMessages.some((message) => message.role === "user" && message.content === latestCompletion.input)) {
    const result = readCompletionResult(latestCompletion);
    if (result && result.status !== "completed" && result.reason !== "unknown_error") {
      // This input was accepted by the broker even if native startup failed
      // before its transcript existed. Never synthesize an assistant answer.
      completionMessages = [...projectedMessages, {
        role: "user", content: latestCompletion.input, name: `__native_run:${latestCompletion.run_id}`,
        presentation: { runResult: result },
      }];
    }
  }
  const completedMessages = applyTurnCompletions(completionMessages, completionRows, { windowed });
  const projectedCompletedMessages = detail.agentType === "zcode"
    ? collapseFailedZCodeRetries(completedMessages)
    : completedMessages;
  const messages = detail.agentType === "copilot"
    ? restoreSteeredMessages(projectedCompletedMessages, facts.copilotSteering)
    : detail.agentType === "deepseek-harness" && mergeProjection
    ? restoreHarnessRunInputIdentity(projectedCompletedMessages, projection.run, facts.harnessInputSourceId)
    : projectedCompletedMessages;
  let snapshotTurnId: string | null = null;
  for (const { event } of projection.events) {
    if ("turnId" in event && typeof event.turnId === "string" && event.turnId) snapshotTurnId = event.turnId;
  }
  return {
    ...detail,
    ...summary,
    messages: canForkWithHistory
      ? contextForkPoints([...(fork?.forkHistory ?? []), ...messages], summary.status === "running", detail.agentType)
      : messages,
    events: detail.agentType === "copilot"
      ? [...(mergeProjection ? projection.events.flatMap(({ event }) =>
        event.type === "ask_user" || event.type === "approval_resolved"
          || (event.type === "error" && event.message === BROKER_RESTART_MESSAGE) ? [] : [event]) : []), ...detail.events]
      : detail.agentType === "opencode"
      ? [...detail.events, ...projection.events.flatMap(({ event }) => {
        if ((event.type === "ask_user" || event.type === "approval_resolved") && isOpenCodeQuestionId(event.questionId)) return [];
        return mergeProjection || (options.includePendingQuestions && event.type === "ask_user") ? [event] : [];
      })]
      : detail.agentType === "deepseek-harness"
      ? [...detail.events.filter(event => event.type !== "runtime_progress"),
        ...projection.events.flatMap(({ event }) => event.type === "ask_user" || event.type === "approval_resolved" ? [] : [event]),
        // A native job may outlive a completed turn; its current snapshot is authoritative.
        ...detail.events.filter(event => event.type === "runtime_progress")]
      : mergeProjection
      ? projection.events.map(({ event }) => event)
      : options.includePendingQuestions
        ? [...detail.events, ...projection.events.flatMap(({ event }) => event.type === "ask_user" ? [event] : [])]
        : detail.events,
    snapshotRevision: projection.run?.nextSequence ?? 0,
    snapshotRunId: projection.run?.runId ?? null,
    snapshotRunStatus: projection.run?.status ?? null,
    snapshotTurnId,
  };
}


function restoreSteeredMessages(messages: Message[], facts: SessionHistoryFacts["copilotSteering"]): Message[] {
  if (!facts) return messages;
  const { queuedIds, rows } = facts;
  const restored = messages.filter(message => !message.historyId || !queuedIds.has(message.historyId));
  for (const row of rows) {
    let item: SessionGoal;
    try { item = JSON.parse(row.item); } catch { continue; }
    if (item.lastReason !== "steered") continue;
    const historyId = item.sourceMessageId || `copilot-steered:${item.id}`;
    if (restored.some(message => message.historyId === historyId)) continue;
    const name = `__native_steered:${row.run_id ?? item.id}`;
    let anchor = -1;
    for (let index = 0; index < restored.length; index += 1) {
      const message = restored[index];
      if (message.name === name || (row.steering_turn_id && message.historyId?.startsWith(`${row.steering_turn_id}:`))) anchor = index;
    }
    if (anchor < 0 && row.runInput !== null) {
      let userIndex = -1;
      for (let index = 0; index < restored.length; index += 1) {
        if (restored[index].role === "user" && restored[index].content === row.runInput) userIndex = index;
      }
      if (userIndex >= 0) {
        const nextUser = restored.findIndex((message, index) => index > userIndex && message.role === "user");
        anchor = nextUser < 0 ? restored.length - 1 : nextUser - 1;
      }
    }
    restored.splice(anchor < 0 ? restored.length : anchor + 1, 0, {
      role: "user", content: item.objective, historyId, name, images: item.messagePayload?.images,
    });
  }
  return restored;
}
