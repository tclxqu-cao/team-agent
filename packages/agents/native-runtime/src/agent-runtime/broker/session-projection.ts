import { selectedMemoryDecision } from "@agent/memory-providers";
import {
  cleanEngineHistory,
  mergeNativeTextDelta,
  mergeReasoningSummaryDelta,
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
} from "../codex/session/codex-session-format.js";
import { contextForkPoints, supportsContextFork } from "../session/context-session-fork.js";
import { isHarnessContextMessage } from "../deepseek-harness/deepseek-harness-codec.js";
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
    if (!isTurnInput(message)) continue;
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
  for (let i = messages.length - 1; runUserIndex < 0 && i >= 0; i--) {
    if (isTurnInput(messages[i]) && messages[i].content === run.input) runUserIndex = i;
  }
  return mergeNativeTurn([...messages], runUserIndex, run, events);
}

function isSteer(row: Message): boolean {
  return row.role === "user" && (!!row.name?.startsWith("__native_steered:")
    || row.name === "__native_steering_pending" || (row.presentation?.executionTrace?.segmentIndex ?? 0) > 0);
}

function isTurnInput(row: Message): boolean {
  return row.role === "user" && !isSteer(row) && !isHarnessContextMessage(row);
}

function nextInput(rows: Message[], from: number): number {
  for (let i = from; i < rows.length; i++) if (isTurnInput(rows[i])) return i;
  return rows.length;
}

// Old snapshots can contain two plain user rows for a single run. Only
// include the neighbouring segment when the stream covers its saved reply.
// A repeated prompt or a reused tool ID on its own is not evidence.
function replaySpansInput(rows: Message[], from: number, boundary: number, to: number, events: BrokerRunEvent[]): boolean {
  const segment = rows.slice(from, to);
  if (segment.some(row => isSteer(row) || row.presentation?.executionTrace || row.presentation?.runResult
    || row.presentation?.completionDurationMs !== undefined)) return false;
  const reply = rows.slice(boundary + 1, to).find(row => row.role === "assistant" && row.content);
  if (!reply) return false;
  const text = segment.filter(row => row.role === "assistant").map(row => row.content).join("");
  const replay = events.map(({ event }) => event.type === "text_chunk" ? event.text : "").join("");
  if (!replay.startsWith(text)) return false;
  if (from + 1 === boundary) return !!reply.presentation?.forkPoint?.messageId;
  const before = rows.slice(from + 1, boundary);
  const calls = new Set(before.flatMap(row => row.toolCalls?.map(call => call.id) ?? []));
  const thoughts = new Set(before.flatMap(row => row.presentation?.reasoning?.map(section => section.itemId) ?? []));
  return events.some(({ event }) => (event.type === "tool_call" && calls.has(event.toolCall.id))
    || (event.type === "reasoning_summary_delta" && thoughts.has(event.itemId)));
}

function replayTextId(run: BrokerRunRecord, event: BrokerRunEvent["event"]): string | undefined {
  if (event.nativeMessageId) return event.nativeMessageId;
  if (event.type !== "text_chunk" || !event.turnId || !event.itemId) return;
  return run.agentType === "codex" ? codexTraceHistoryId(event.turnId, "agent", event.itemId)
    : `${event.turnId}:${event.itemId}`;
}

function runMessages(
  run: BrokerRunRecord, events: BrokerRunEvent[], ids: Map<string, number>, completed: Set<string>, native: Message[],
): Message[] {
  const rows: Message[] = [];
  const items = new Map<string, Message>();
  const thoughts = new Map<string, Message>();
  let current: Message | undefined;
  for (const { event } of events) {
    if (event.nativeMessageId && (event.type === "text_chunk" || event.type === "reasoning_summary_delta" || event.type === "tool_call")) {
      current = undefined;
      const id = event.nativeMessageId;
      let row = items.get(id);
      if (!row) {
        const saved = native[ids.get(id) ?? -1];
        row = { role: "assistant", content: "", presentation: {
          nativeMessageId: id, nativeParentMessageId: event.nativeParentMessageId,
          ...(event.type === "text_chunk" && event.messagePhase ? { agentMessagePhase: event.messagePhase } : {}),
        } };
        if (saved && event.nativeTextOffset !== undefined) {
          row.content = saved.content;
          row.presentation = { ...saved.presentation, ...row.presentation };
        }
        items.set(id, row);
        rows.push(row);
      }
      if (event.type === "text_chunk") {
        if (!event.turnId || !completed.has(event.turnId) || !ids.has(id)) {
          row.content = mergeNativeTextDelta(row.content, event.text, event.nativeTextOffset);
        }
      }
      else if (event.type === "reasoning_summary_delta") {
        row.presentation = { ...row.presentation, reasoning: mergeReasoningSummaryDelta(row.presentation?.reasoning, event) };
      } else row.toolCalls = [event.toolCall];
      continue;
    }
    if (event.type === "text_done" || event.type === "tool_result") {
      current = undefined;
    } else if (event.type === "reasoning_summary_delta") {
      current = undefined;
      let row = thoughts.get(event.itemId);
      if (!row) {
        row = { role: "assistant", content: "", name: `__native_reasoning:${run.runId}:${event.itemId}` };
        thoughts.set(event.itemId, row);
        rows.push(row);
      }
      row.presentation = { reasoning: mergeReasoningSummaryDelta(row.presentation?.reasoning, event) };
    } else if (event.type === "text_chunk" || event.type === "tool_call") {
      // Legacy ZCode logs include the raw call alongside its question card.
      if (run.agentType === "zcode" && event.type === "tool_call" && event.toolCall.name === "AskUserQuestion") continue;
      // Match native item identities even when a checkpoint splits the replay.
      if (event.type === "text_chunk" && event.turnId && event.itemId) {
        const id = replayTextId(run, event);
        if (id && ids.has(id)) {
          current = undefined;
          let item = items.get(id);
          if (!item) {
            item = { role: "assistant", content: "", historyId: id };
            items.set(id, item);
            rows.push(item);
          }
          if (!completed.has(event.turnId)) item.content += event.text;
          continue;
        }
      }
      if (!current) {
        current = { role: "assistant", content: "", name: `__native_run:${run.runId}` };
        rows.push(current);
      }
      if (event.type === "text_chunk") current.content += event.text;
      else (current.toolCalls ??= []).push(event.toolCall);
    }
  }
  return rows;
}

export function nativeMemoryMessages(run: BrokerRunRecord, events: BrokerRunEvent[]): Array<{ role: "user" | "assistant"; content: string }> {
  const choices = events.flatMap(({ event }) => {
    const question = event.type === "approval_resolved" ? event.resolvedQuestion : undefined;
    const choice = question?.status === "answered"
      ? selectedMemoryDecision(question.question, question.options, question.fields, question.answer)
      : undefined;
    return choice ? [choice] : [];
  });
  return [{ role: "user", content: run.input }, ...choices,
    ...runMessages(run, events, new Map(), new Set(), [])
      .filter(row => Boolean(row.content.trim()))
      .map(row => ({ role: "assistant" as const, content: row.content }))];
}

// Streams without item IDs may split or join native rows. Consume their text
// once, in order. A truncated replay can start at a later native row boundary.
function textCursor(parts: { index: number; text: string }[]) {
  const saved = parts.map(part => part.text).join("");
  let offset = 0;
  let part = 0;
  let start = 0;
  return (text: string) => {
    if (!text) return { index: -1, suffix: text };
    let position = offset;
    for (let i = part; i < parts.length; i++) {
      const remaining = saved.slice(position);
      if (remaining.startsWith(text) || text.startsWith(remaining)) {
        const length = Math.min(remaining.length, text.length);
        offset = position + length;
        while (part < parts.length && start + parts[part].text.length <= offset) {
          start += parts[part].text.length;
          part++;
        }
        return { index: parts[i].index, suffix: text.slice(length) };
      }
      position = (i === part ? start : position) + parts[i].text.length;
    }
    return { index: -1, suffix: text };
  };
}

// Native rows are emitted exactly once, in their original order. Missing
// events wait for the next saved item. Without one they follow the native tail.
function mergeNativeTurn(
  native: Message[], input: number, run: BrokerRunRecord, events: BrokerRunEvent[],
): Message[] {
  const hasInput = input >= 0;
  const owners = new Set(events.flatMap(({ event }) => event.nativeParentMessageId ?? []));
  const identified = new Set(events.flatMap(({ event }) => event.nativeMessageId ?? []));
  let start = hasInput ? input + 1 : native.length;
  let end = nextInput(native, start);
  if (hasInput && run.status === "active" && !native[input].presentation?.executionTrace && !identified.size && !owners.size) {
    if (start === end && end < native.length) {
      const next = nextInput(native, end + 1);
      if (replaySpansInput(native, input, end, next, events)) end = next;
    } else {
      let previous = input - 1;
      while (previous >= 0 && !isTurnInput(native[previous])) previous--;
      if (native[previous]?.content === run.input && replaySpansInput(native, previous, input, end, events)) {
        start = previous + 1;
      }
    }
  }
  // Native parents and identified saved items locate the replay across plain
  // user rows too. This also works if a steer has the same text as the input.
  const userSegments = new Map<string, { start: number; end: number }>();
  let hasNativeOwner = false;
  let nextUser = native.length;
  for (let index = native.length - 1; index >= 0; index--) {
    const row = native[index];
    const id = row.presentation?.nativeMessageId;
    if (row.role === "user") {
      if (id) userSegments.set(id, { start: index + 1, end: nextUser });
      if (id && owners.has(id)) {
        hasNativeOwner = true;
        start = Math.min(start, index + 1);
        end = Math.max(end, nextUser);
      }
      nextUser = index;
    } else if (id && identified.has(id)) {
      start = Math.min(start, index);
      end = Math.max(end, nextUser);
    }
  }
  const ids = new Map<string, number>();
  const completed = new Set<string>();
  const tools = new Map<string, number>();
  const thoughts = new Map<string, number>();
  const done = events.find(({ event }) => event.type === "done")?.event;
  const finalId = done?.type === "done" ? done.forkPoint?.messageId : undefined;
  for (const [index, row] of native.entries()) {
    if (row.role !== "assistant") continue;
    // A native receipt can identify the entire run even on a page without its prompt.
    if (finalId && row.content && row.presentation?.forkPoint?.messageId === finalId) return native;
    const id = row.presentation?.nativeMessageId ?? row.historyId;
    if (id) ids.set(id, index);
    const turnId = row.presentation?.forkPoint?.turnId;
    if (turnId) completed.add(turnId);
    if (hasInput && (index < start || index >= end)) continue;
    for (const call of row.toolCalls ?? []) tools.set(call.id, index);
    for (const section of row.presentation?.reasoning ?? []) thoughts.set(section.itemId, index);
  }
  let pending: Message[] = [];
  if (!hasInput && !hasNativeOwner) {
    // Start at the first item on this page, before adjacent calls are batched.
    for (const [i, { event }] of events.entries()) {
      const index = (event.nativeMessageId ? ids.get(event.nativeMessageId) : undefined)
        ?? (event.type === "tool_call" ? tools.get(event.toolCall.id)
        : event.type === "reasoning_summary_delta" ? thoughts.get(event.itemId)
        : ids.get(replayTextId(run, event) ?? ""));
      if (index === undefined) continue;
      start = index;
      events = events.slice(i);
      break;
    }
    if (start === end) {
      // An explicit forward cursor can exclude both the prompt and any shared item.
      if (native.some(isSteer) && !native.some(isTurnInput)) return native;
      pending.push({ role: "user", content: run.input, name: `__native_run:${run.runId}` });
    }
  }
  const live = runMessages(run, events, ids, completed, native);
  const replay = new Set(live.map(row => row.presentation?.nativeMessageId ?? row.historyId));
  const text: { index: number; text: string }[] = [];
  const reasoning: { index: number; text: string }[] = [];
  // Unlike IDs, equal text in an older turn does not prove a replay.
  for (let index = start; index < end; index++) {
    const row = native[index];
    if (row.role !== "assistant") continue;
    const id = row.presentation?.nativeMessageId ?? row.historyId;
    if (row.content && row.name !== "__compaction_checkpoint__" && !(id && replay.has(id))) {
      text.push({ index, text: row.content });
    }
    for (const section of row.presentation?.reasoning ?? []) {
      if (section.text) reasoning.push({ index, text: section.text });
    }
  }
  const consumeText = textCursor(text);
  const consumeReasoning = textCursor(reasoning);
  const additions = new Map<number, Message[]>();
  let cursor = start;
  function anchor(index: number) {
    if (index < cursor || index > end) return;
    cursor = index;
    if (pending.length) {
      for (const row of pending) {
        const owner = userSegments.get(row.presentation?.nativeParentMessageId ?? "");
        const position = owner && (index < owner.start || index > owner.end) ? owner.end : index;
        additions.set(position, (additions.get(position) ?? []).concat(row));
      }
      pending = [];
    }
  }

  for (const row of live) {
    if (row.presentation?.nativeMessageId) {
      const index = ids.get(row.presentation.nativeMessageId);
      if (index === undefined) {
        pending.push(row);
        continue;
      }
      const saved = native[index];
      native[index] = {
        ...saved,
        content: row.content.startsWith(saved.content) ? row.content : saved.content,
        presentation: { ...saved.presentation, ...(row.presentation.reasoning?.length ? {
          reasoning: row.presentation.reasoning,
        } : {}) },
      };
      anchor(index);
      continue;
    }
    if (row.historyId) {
      const index = ids.get(row.historyId)!;
      const saved = native[index];
      if (row.content.length > saved.content.length && row.content.startsWith(saved.content)) {
        native[index] = { ...saved, content: row.content };
      }
      anchor(index);
      continue;
    }
    const sections = row.presentation?.reasoning;
    if (sections?.length) {
      const match = consumeReasoning(sections.map(section => section.text).join(""));
      const index = thoughts.get(sections[0].itemId) ?? match.index;
      if (index < 0) {
        pending.push(row);
        continue;
      }
      anchor(index);
      if (!match.suffix) continue;
      const target = match.index >= 0 ? reasoning.at(-1)!.index : index;
      const saved = native[target];
      const merged = [...saved.presentation!.reasoning!];
      if (match.index >= 0) {
        const last = merged.length - 1;
        merged[last] = { ...merged[last], text: merged[last].text + match.suffix };
      } else {
        for (const section of sections) {
          const i = merged.findIndex(s => s.itemId === section.itemId && s.sectionIndex === section.sectionIndex);
          if (i < 0) merged.push(section);
          else if (section.text.startsWith(merged[i].text)) merged[i] = section;
        }
      }
      native[target] = { ...saved, presentation: { ...saved.presentation, reasoning: merged } };
      continue;
    }
    const match = consumeText(row.content);
    anchor(match.index);
    const content = match.suffix;
    const toolCalls = row.toolCalls?.filter(call => {
      const index = tools.get(call.id);
      if (index !== undefined) anchor(index);
      return index === undefined;
    });
    if (content || toolCalls?.length) pending.push({ ...row, content, toolCalls: toolCalls?.length ? toolCalls : undefined });
  }
  anchor(end);
  if (!additions.size) return native;
  return native.flatMap((row, index) => {
    const extra = additions.get(index);
    return extra ? [...extra, row] : row;
  }).concat(additions.get(native.length) ?? []);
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
    canDelete: !active && (!summary.readOnly || summary.canDelete),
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
    ...(projection.run?.status === "active" ? { snapshotRunStartedAt: projection.run.createdAt } : {}),
    snapshotTurnId,
  };
}


function restoreSteeredMessages(messages: Message[], facts: SessionHistoryFacts["copilotSteering"]): Message[] {
  if (!facts) return messages;
  const { queuedIds, rows } = facts;
  const restored = messages.filter(message => !message.historyId || !queuedIds.has(message.historyId));
  const splitOffsets = new Map<string, number>();
  for (const row of rows) {
    let item: SessionGoal & { steeringAfter?: string; steeringOffset?: number };
    try { item = JSON.parse(row.item); } catch { continue; }
    if (item.lastReason !== "steered") continue;
    const historyId = item.sourceMessageId || `copilot-steered:${item.id}`;
    if (restored.some(message => message.historyId === historyId)) continue;
    const name = `__native_steered:${row.run_id ?? item.id}`;
    let anchor = -1;
    if (item.steeringAfter === "user") {
      for (let index = restored.length - 1; index >= 0; index--) {
        const message = restored[index];
        if (message.role !== "user" || message.name?.startsWith("__native_steered:")) continue;
        if (row.steering_turn_id ? message.historyId !== `${row.steering_turn_id}:user` : message.content !== row.runInput) continue;
        anchor = index;
        break;
      }
    } else if (item.steeringAfter) {
      anchor = restored.findIndex(message => message.historyId === item.steeringAfter);
      const part = restored[anchor];
      if (part?.role === "assistant" && item.steeringOffset !== undefined) {
        // A markdown part can keep growing after the guide. The suffix
        // retains the native ID and completion metadata for later updates.
        const offset = item.steeringOffset - (splitOffsets.get(item.steeringAfter) ?? 0);
        if (offset > 0 && offset < part.content.length) {
          restored.splice(anchor, 1,
            { role: "assistant", content: part.content.slice(0, offset), historyId: `copilot-before:${historyId}` },
            { ...part, content: part.content.slice(offset) });
          splitOffsets.set(item.steeringAfter, item.steeringOffset);
        } else if (offset === 0) {
          anchor--;
        }
      }
      if (part?.toolCalls?.some(call => call.id === restored[anchor + 1]?.toolCallId)) anchor++;
    }
    if (anchor >= 0) {
      // Multiple accepted guides can share the same preceding part.
      while (restored[anchor + 1]?.name === name) anchor++;
    } else {
      // Older receipts only recorded a turn, not a specific part.
      for (let index = 0; index < restored.length; index += 1) {
        const message = restored[index];
        if (message.name === name || (row.steering_turn_id && message.historyId?.startsWith(`${row.steering_turn_id}:`))) anchor = index;
      }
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
