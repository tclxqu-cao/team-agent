import type {
  AgentType,
  MessagePresentation,
  RunResult,
  TokenUsage,
  SessionHistoryQuery,
  SessionToolResultRef,
  ToolCall,
} from "@agent/core";
import type { ChatMessage, ContextUsageSnapshot, SessionHistoryWindow } from "../../stores/agentStore";
import type { SessionGoalState, UnifiedSessionSummary } from "../../../contracts/agent-api";
import { uniqueSessionMessages } from "./session-message-identity";
import { insertNativeMessage } from "../chat/native-live-message";
import { questionEventToolCallId } from "../chat/question-anchor";
import { mergeRunResultPresentation } from "../session-execution/run-result";
import type { NativeSessionViewState } from "../sessions/native-session-view-state";
import {
  applyCodexLiveExecutionEvent,
  attachCodexContinuationTraces,
  codexReplyTurnId,
  codexTraceInsertionIndex,
  groupCodexExecutionTrace,
  isCodexExecutionCarrier,
  removeCodexRepliesFromLiveTrace,
  type CodexLiveExecutionEvent,
} from "../session-execution/codex-execution-trace";
import { CONTEXT_COMPACTION_PROGRESS_ID } from "../session-execution/native-runtime-progress";
import { restoreCustomerAgentDispatches } from "../agents/customer-agent-dispatch";
import { parseNativeTurnInput, readPromptAttachmentNames, separateMemoryReference, toolResultsByMessage } from "@agent/core/browser";

export const SESSION_HISTORY_PAGE_SIZE = 50;
/** Paging retains the complete latest user turn, including its tools and answer. */
export const LATEST_SESSION_HISTORY_PAGE_SIZE = 1;
const CA_STEERING_MESSAGE_NAME = "__steer__";

export interface PersistedHistoryEvent {
  type?: string;
  subSessionId?: string;
  status?: string;
  message?: string;
  code?: string;
  text?: string;
  finalText?: string;
  forkPoint?: MessagePresentation["forkPoint"];
  toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
  result?: { toolCallId?: string; content?: string; isError?: boolean } | RunResult;
  runId?: string;
  _runId?: string;
  _nativeRunId?: string;
  durationMs?: number;
  turnId?: string;
  itemId?: string;
  progressId?: string;
  label?: string;
  messagePhase?: "commentary" | "final_answer";
  sectionIndex?: number;
  delta?: string;
  usage?: ContextUsageSnapshot | TokenUsage;
  questionId?: string;
  toolCallId?: string;
  resolvedQuestion?: MessagePresentation["question"];
  question?: string;
  options?: Array<{ label: string; description: string }>;
  fields?: Array<{ name: string; label: string; description?: string; type?: "text" | "secret" }>;
  multiSelect?: boolean;
  cancellable?: boolean;
  allowFreeText?: boolean;
  todos?: unknown;
}

export interface SessionHistoryDetail extends NativeSessionViewState {
  id?: string;
  threadKey?: string;
  activeSessionId?: string;
  engineSwitchRecovery?: { sourceSessionId: string; targetAgentType: "qoder" };
  segments?: Array<{ sessionId: string; agentType: string }>;
  nativePermissions?: UnifiedSessionSummary["nativePermissions"];
  messages?: Array<{
    historyId?: string;
    role?: string;
    content?: string;
    toolCalls?: ToolCall[];
    toolCallId?: string;
    toolResultRef?: SessionToolResultRef;
    isError?: boolean;
    name?: string;
    presentation?: MessagePresentation;
  }>;
  events?: PersistedHistoryEvent[];
  history?: {
    nextCursor?: string | null;
    hasMore?: boolean;
    pageSize?: number;
    totalItems?: number;
    olderCursor?: string | null;
    newerCursor?: string | null;
    kind?: "latest" | "anchored";
    revision?: string;
    delivery?: "core" | "trace" | "legacy-full";
  };
  goalState?: SessionGoalState;
}

export type ProgressiveHistoryPhase = "full" | "core" | "trace";

/** The navigation request can also provide the first page shown by ChatView. */
export interface SessionHistorySeed {
  sessionId: string;
  detail: SessionHistoryDetail;
}

interface SessionHistoryApi {
  getSession(id: string, query?: SessionHistoryQuery): Promise<unknown>;
}

export function activeCodexExecutionTrace(detail: SessionHistoryDetail | null | undefined) {
  // A legacy page also has a revision and a snapshot turn, but it already
  // contains inline tools and does not support loading a separate trace.
  if (detail?.agentType !== "codex" || detail.snapshotRunStatus !== "active"
    || detail.history?.delivery !== "core" || !detail.history.revision || !detail.snapshotTurnId) return null;
  return { turnId: detail.snapshotTurnId, revision: detail.history.revision, segmentIndex: 0 };
}

export async function loadCodexExecutionTracePage(
  api: SessionHistoryApi,
  sessionId: string,
  trace: { turnId: string; revision: string },
  limit = 1,
): Promise<{ detail: SessionHistoryDetail | null; revision: string; recovered: boolean; core?: SessionHistoryDetail }> {
  const requestTrace = async (revision: string) => {
    let detail: SessionHistoryDetail | null;
    try {
      detail = await api.getSession(sessionId, {
        view: "trace", revision, turnId: trace.turnId,
      }) as SessionHistoryDetail | null;
    } catch (error) {
      if ((error as { code?: string }).code === "OPERATION_NOT_SUPPORTED") return null;
      throw error;
    }
    // Older brokers can ignore turnId and return a multi-turn page with
    // the same revision. Never reconcile that page against the live stream.
    if (detail?.history?.delivery !== "trace" || detail.messages?.some(message => {
      const owner = message.presentation?.executionTrace?.turnId ?? message.toolResultRef?.turnId;
      return message.role === "user" || (owner && owner !== trace.turnId);
    })) return null;
    return detail;
  };

  try {
    return { detail: await requestTrace(trace.revision), revision: trace.revision, recovered: false };
  } catch (error) {
    if ((error as { code?: string }).code !== "STALE_SESSION_ANCHOR") throw error;
  }

  const core = await api.getSession(sessionId, { view: "core", limit }) as SessionHistoryDetail | null;
  if (core?.history?.delivery !== "core") return { detail: null, revision: trace.revision, recovered: false };
  const revision = core?.history?.revision;
  if (!revision) throw new Error("会话内容已更新，请刷新后重试");
  return { detail: await requestTrace(revision), revision, recovered: true, core };
}

/** A stale trace can be the first notice of another input in the same turn.
 * Restore just its user boundaries. Replaying the whole core snapshot would
 * duplicate assistant deltas while the local run still owns the stream. */
export function recoverCodexTraceInputs(
  current: ChatMessage[],
  turnId: string,
  core: SessionHistoryDetail,
): ChatMessage[] {
  if (core.history?.delivery !== "core" || current.some(row => row.isSteering)) return current;
  const inputs = core.messages?.filter(row => (
    row.role === "user" && row.presentation?.executionTrace?.turnId === turnId
  ));
  if (!inputs || inputs.length < 2
    || current.filter(row => row.executionTrace).at(-1)?.executionTrace?.turnId !== turnId) return current;
  const refreshed = restoreSessionHistoryPage({ messages: inputs, history: core.history });
  return mergeProgressiveSessionHistoryPage(current, refreshed, "core", core.history);
}

// Unversioned history requests also return full pages without a delivery flag.
function isFullHistory(detail: SessionHistoryDetail): boolean {
  return (detail.history?.delivery ?? "legacy-full") === "legacy-full";
}

// A switched thread can contain frozen lazy traces and complete messages from
// its current runtime in the same core page. Only the active Codex history
// requires the merge that retains separately loaded execution details.
function usesLazyCurrentTrace(detail: SessionHistoryDetail | null, agentType?: AgentType): boolean {
  return detail?.history?.delivery === "core" && (detail.agentType ?? agentType ?? "codex") === "codex";
}

export async function loadProgressiveSessionHistoryPage(
  api: SessionHistoryApi,
  sessionId: string,
  agentType: AgentType | undefined,
  query: SessionHistoryQuery,
  onPage: (detail: SessionHistoryDetail | null, phase: ProgressiveHistoryPhase) => void,
  isCurrent: () => boolean,
  coreLoader?: () => Promise<SessionHistoryDetail | null>,
  retainedMessages: ChatMessage[] = [],
): Promise<void> {
  if (agentType !== "codex") {
    let detail = coreLoader
      ? await coreLoader()
      : await api.getSession(sessionId, query) as SessionHistoryDetail | null;
    // Older brokers may cut the live run just before a steer. Until the
    // first native reply arrives there are no item IDs on the new page to
    // reconcile. Read across that boundary once, preserving native cursors.
    if (detail?.snapshotRunId && isFullHistory(detail) && detail.history?.olderCursor
      && !query.before && !query.after && !query.anchor && isCurrent()) {
      const runName = `__native_run:${detail.snapshotRunId}`;
      const rows = detail.messages ?? [];
      const index = rows.findIndex(row => row.role === "user" && row.name === runName);
      const size = detail.history.pageSize ?? query.limit ?? 1;
      if (index > 0 && rows[index - 1].role === "user" && size < 100 && (detail.snapshotRunStatus === "active"
        || retainedMessages.some(row => row.role === "user" && !row.isQueued
          && row.content === rows[index].content && !row.id.startsWith("history-message.v1.")))) {
        try {
          const wider = await api.getSession(sessionId, {
            ...query, limit: Math.max(size + 1, SESSION_HISTORY_PAGE_SIZE),
          }) as SessionHistoryDetail | null;
          if (wider) detail = wider;
        } catch {
          // The last successful snapshot is still usable if catch-up failed.
        }
      }
    }
    if (isCurrent()) onPage(detail, usesLazyCurrentTrace(detail, agentType) ? "core" : "full");
    return;
  }

  let core: SessionHistoryDetail | null = coreLoader
    ? await coreLoader()
    : await api.getSession(sessionId, { ...query, view: "core" }) as SessionHistoryDetail | null;
  if (!isCurrent()) return;
  if (core?.agentType && core.agentType !== "codex") {
    onPage(core, "full");
    return;
  }
  onPage(core, "core");

  // A latest-turn page may have advanced past the retained running turn while
  // this view was hidden. Fill the intervening core pages so its final answer
  // cannot remain missing after the next input starts another native turn.
  const anchor = retainedMessages.findLast(message => !message.isQueued && (
    (message.role === "user" && message.id.startsWith("history-message.v1.") && message.presentation?.executionTrace)
    || (message.isCompactionSummary && message.id.startsWith(`${CONTEXT_COMPACTION_PROGRESS_ID}:`))
    || (message.presentation?.nativeMessageId && codexReplyTurnId(message))
  ));
  if (!anchor || query.before || query.after || query.anchor || core?.history?.delivery !== "core") return;
  const includesRetainedTurn = (detail: SessionHistoryDetail | null) => detail?.messages?.some(message => (
    anchor.role === "user" && !anchor.isCompactionSummary
      ? message.presentation?.executionTrace?.turnId === anchor.presentation?.executionTrace?.turnId
      : message.historyId === anchor.id || message.presentation?.nativeMessageId === anchor.id
  ));
  const seen = new Set<string>();
  let cursor = core.history.nextCursor;
  let restarts = 0;
  while (cursor && !includesRetainedTurn(core) && !seen.has(cursor)) {
    if (!isCurrent()) return;
    seen.add(cursor);
    const older = await api.getSession(sessionId, {
      before: cursor,
      limit: seen.size === 1 ? 1 : SESSION_HISTORY_PAGE_SIZE,
      view: "core",
    }) as SessionHistoryDetail | null;
    if (!isCurrent()) return;
    if (older?.history?.delivery !== "core") return;
    if (older.history.revision !== core.history?.revision) {
      if (restarts++ >= 1) {
        throw Object.assign(new Error("会话内容已更新，请刷新后重试"), { code: "STALE_SESSION_ANCHOR" });
      }
      core = await api.getSession(sessionId, { ...query, view: "core" }) as SessionHistoryDetail | null;
      if (!isCurrent()) return;
      onPage(core, "core");
      if (core?.history?.delivery !== "core") return;
      seen.clear();
      cursor = core.history.nextCursor;
      continue;
    }
    const latestIds: Set<string> = new Set((core.messages ?? []).flatMap(message => message.historyId ? [message.historyId] : []));
    const messages: NonNullable<SessionHistoryDetail["messages"]> = [
      ...(older.messages ?? []).filter(message => !message.historyId || !latestIds.has(message.historyId)),
      ...(core.messages ?? []),
    ];
    core = {
      ...core,
      messages,
      history: {
        ...core.history,
        nextCursor: older.history.nextCursor,
        olderCursor: older.history.olderCursor ?? older.history.nextCursor,
        hasMore: older.history.hasMore,
        pageSize: messages.length,
      },
    };
    onPage(core, "core");
    cursor = older.history.nextCursor;
  }
}

export function resolveOlderHistoryCursor(
  requestedCursor: string,
  detail: SessionHistoryDetail | null,
  restoredMessageCount: number,
): string | null {
  const nextCursor = detail?.history?.nextCursor ?? null;
  if (detail?.history?.hasMore === false || !nextCursor) return null;
  if (restoredMessageCount === 0 && nextCursor === requestedCursor) return null;
  return nextCursor;
}

export function mergeProgressiveSessionHistoryPage(
  current: ChatMessage[],
  refreshed: ChatMessage[],
  phase: ProgressiveHistoryPhase,
  history?: SessionHistoryDetail["history"],
): ChatMessage[] {
  const revision = phase === "core" && history?.delivery === "core" ? history.revision : undefined;
  const hasVisibleHistory = current.some((message) => !message.isQueued);
  if (revision && hasVisibleHistory) {
    const retained = removeMisplacedCodexAnswers(current, refreshed);
    const merged = mergeCoreSessionHistory(retained, refreshed);
    const reconciled = retainAnsweredSessionQuestions(current, uniqueSessionMessages(mergeCodexCompactionMarkers(merged, refreshed)));
    return removeCodexRepliesFromLiveTrace(attachCodexContinuationTraces(reconciled, revision));
  }
  return removeCodexRepliesFromLiveTrace(mergeRefreshedSessionHistory(current, refreshed));
}

function mergeCodexCompactionMarkers(current: ChatMessage[], refreshed: ChatMessage[]): ChatMessage[] {
  const markers = refreshed.flatMap((message, index) => (
    message.isCompactionSummary && message.id.startsWith(`${CONTEXT_COMPACTION_PROGRESS_ID}:`)
      ? [{ message, index }] : []
  ));
  if (markers.length === 0) return current;

  const markerIds = new Set(markers.map(({ message }) => message.id));
  const merged = current.filter((message) => !markerIds.has(message.id));
  const findAnchor = (anchor: ChatMessage) => merged.findIndex((message) => {
    if (message.id === anchor.id) return true;
    const segment = anchor.presentation?.executionTrace;
    const currentSegment = message.presentation?.executionTrace;
    return anchor.role === "user" && message.role === "user" && Boolean(segment && currentSegment
      && segment.turnId === currentSegment.turnId && (segment.segmentIndex ?? 0) === (currentSegment.segmentIndex ?? 0));
  });
  for (const { message, index } of markers) {
    const next = refreshed.slice(index + 1).find((entry) => findAnchor(entry) >= 0);
    const previous = next ? undefined : refreshed.slice(0, index).reverse().find((entry) => findAnchor(entry) >= 0);
    const queueStart = merged.findIndex((entry) => entry.isQueued);
    const position = next ? findAnchor(next) : previous ? findAnchor(previous) + 1
      : queueStart < 0 ? merged.length : queueStart;
    merged.splice(position, 0, message);
  }
  return merged;
}

function removeMisplacedCodexAnswers(current: ChatMessage[], refreshed: ChatMessage[]): ChatMessage[] {
  const answerOwners = new Map<string, ChatMessage>();
  let owner: ChatMessage | undefined;
  for (const message of refreshed) {
    if (message.role === "user" && !message.isCompactionSummary) owner = message;
    const nativeId = message.presentation?.nativeMessageId;
    if (owner && nativeId && isCoreAssistantMessage(message)) answerOwners.set(nativeId, owner);
  }
  if (answerOwners.size === 0) return current;

  owner = undefined;
  return current.filter((message) => {
    if (message.role === "user" && !message.isQueued && !message.isCompactionSummary) owner = message;
    const expected = answerOwners.get(message.id);
    if (!expected) return true;
    if (!owner) return false;
    const segment = owner.presentation?.executionTrace;
    const expectedSegment = expected.presentation?.executionTrace;
    return segment && expectedSegment
      ? segment.turnId === expectedSegment.turnId && (segment.segmentIndex ?? 0) === (expectedSegment.segmentIndex ?? 0)
      : sessionHistoryUserBoundaryKey(owner) === sessionHistoryUserBoundaryKey(expected);
  });
}

/** Keep a retained history window's oldest boundary when refreshing its tail. */
export function restoreLatestSessionHistoryWindow(
  current: ChatMessage[],
  refreshed: ChatMessage[],
  phase: ProgressiveHistoryPhase,
  history: SessionHistoryDetail["history"],
  cachedWindow?: SessionHistoryWindow,
): { messages: ChatMessage[]; window: SessionHistoryWindow } {
  // An engine thread gets a new cursor namespace on every switch, even when
  // the target is a previously visited native session. Its active revision
  // may also change normally within the same namespace.
  const latestEpoch = /^engine:v2:([^:]+):/.exec(history?.revision ?? "")?.[1];
  let cachedEpoch = /^engine-history\.v2\.([^.]+)\.\d+$/.exec(cachedWindow?.olderCursor ?? "")?.[1];
  // An exhausted window has no cursor, but includes the last switch marker.
  if (!cachedWindow?.olderCursor) {
    for (let index = current.length - 1; index >= 0; index--) {
      const row = current[index];
      if (row.name === "__thread_switch__" && row.id.startsWith("thread-switch:")) {
        cachedEpoch = encodeURIComponent(row.id.split(":")[1]);
        break;
      }
    }
  }
  const sameEpoch = !history || cachedEpoch === (latestEpoch && encodeURIComponent(latestEpoch));
  // An anchored window can be separated from the latest page by unloaded turns.
  // Returning to latest must start a contiguous window instead of joining them.
  const retained = cachedWindow?.kind === "anchored" || !sameEpoch
    ? current.filter((message) => message.isQueued)
    : uniqueSessionMessages(current);
  const merged = mergeProgressiveSessionHistoryPage(retained, refreshed, phase, history);
  // A revision describes the native session's ordinal space, including older
  // retained segments. Keep them on the same revision after a new core page.
  const messages = phase === "core" && history?.delivery === "core" && history.revision
    ? merged.map(message => message.executionTrace
      && !message.executionTrace.turnId.startsWith("engine-frozen:")
      && !message.executionTrace.revision.startsWith("live:")
      && message.executionTrace.revision !== history.revision
      ? { ...message, executionTrace: { ...message.executionTrace, revision: history.revision! } }
      : message)
    : merged;
  return {
    messages,
    window: {
      kind: "latest",
      olderCursor: sameEpoch && cachedWindow?.kind === "latest" && retained.some((message) => !message.isQueued)
        ? cachedWindow.olderCursor
        : history?.nextCursor ?? null,
    },
  };
}

/** A page may overlap the cache; existing rows carry newer text and loaded results. */
export function mergePaginatedSessionHistory(
  current: ChatMessage[],
  page: ChatMessage[],
  direction: "older" | "newer",
): ChatMessage[] {
  const retained = uniqueSessionMessages(current);
  const existingIds = new Set(retained.map((message) => message.id));
  const additions = uniqueSessionMessages(page).filter((message) => !existingIds.has(message.id));
  if (additions.length === 0) return retained;
  return removeCodexRepliesFromLiveTrace(direction === "older" ? [...additions, ...retained] : [...retained, ...additions]);
}

function mergeCoreSessionHistory(
  current: ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  if (refreshed.length === 0) return current;
  if (current.length === 0) return refreshed;

  let currentHistory = current.filter((message) => !message.isQueued);
  const queued = current.filter((message) => message.isQueued);
  const refreshedTurnStart = refreshed.findLastIndex((message) => (
    message.role === "user" && !message.isCompactionSummary
  ));
  if (refreshedTurnStart < 0) {
    // A whole page can consist of autonomous goal replies and checkpoints.
    // Match those replies by native identity, including a streamed partial.
    const replies = refreshed.filter(row => row.presentation?.nativeMessageId && codexReplyTurnId(row));
    if (!replies.length) return current;
    let position = currentHistory.length;
    for (const reply of replies.reverse()) {
      const existing = currentHistory.findIndex(row => row.id === reply.id);
      if (existing >= 0) {
        currentHistory[existing] = { ...reply, timestamp: currentHistory[existing].timestamp };
        position = existing;
      } else {
        currentHistory.splice(position, 0, reply);
      }
    }
    return [...currentHistory, ...queued];
  }

  const refreshedUser = refreshed[refreshedTurnStart];
  const refreshedSegment = refreshedUser.presentation?.executionTrace;
  const persistedUserIndex = currentHistory.findIndex((message) => {
    if (message.role !== "user") return false;
    const segment = message.presentation?.executionTrace;
    return refreshedSegment && segment
      ? segment.turnId === refreshedSegment.turnId
        && (segment.segmentIndex ?? 0) === (refreshedSegment.segmentIndex ?? 0)
      : message.id === refreshedUser.id;
  });
  let currentTurnStart = persistedUserIndex >= 0 ? persistedUserIndex : currentHistory.findLastIndex((message) => (
    message.role === "user"
    && !message.isCompactionSummary
    && !(refreshedSegment && message.presentation?.executionTrace)
    && !(message.isGoal && refreshedSegment && !refreshedUser.presentation?.isGoal && !message.isSteered)
    && sessionHistoryUserBoundaryKey(message) === sessionHistoryUserBoundaryKey(refreshedUser)
  ));

  if (currentTurnStart < 0) {
    // A new native turn can appear between core refreshes. Keep the previous
    // turn's trace and append the new core-only turn until its trace arrives.
    return [...mergeCoreSessionHistory(currentHistory, refreshed.slice(0, refreshedTurnStart)),
      ...refreshed.slice(refreshedTurnStart), ...queued];
  }

  const confirmsSend = (currentHistory[currentTurnStart].sendState || currentHistory[currentTurnStart].awaitingHistory)
    && refreshedHistoryConfirmsOptimisticUser(
      currentHistory,
      refreshed,
      findUserBoundaryMatch(currentHistory, refreshed, Math.max(0, currentHistory.length - refreshed.length)) ?? 0,
      currentTurnStart,
    );

  const mergedPrefix = mergeCoreSessionHistory(
    currentHistory.slice(0, currentTurnStart),
    refreshed.slice(0, refreshedTurnStart),
  );
  currentHistory = [...mergedPrefix, ...currentHistory.slice(currentTurnStart)];
  currentTurnStart = mergedPrefix.length;

  const currentTurnEnd = currentHistory.findIndex((message, index) => (
    index > currentTurnStart && message.role === "user" && !message.isCompactionSummary
  ));
  const insertionIndex = currentTurnEnd < 0 ? currentHistory.length : currentTurnEnd;
  const currentAssistantIndexes: number[] = [];
  for (let index = currentTurnStart + 1; index < insertionIndex; index += 1) {
    if (isCoreAssistantMessage(currentHistory[index])) currentAssistantIndexes.push(index);
  }
  const refreshedAssistants = refreshed
    .slice(refreshedTurnStart + 1)
    .filter(isCoreAssistantMessage);
  const refreshedRevision = refreshed.find((message) => message.executionTrace)?.executionTrace?.revision;
  const merged = currentHistory.map((message) => message.executionTrace && refreshedRevision
    ? {
        ...message,
        executionTrace: { ...message.executionTrace, revision: refreshedRevision },
      }
    : message);
  merged[currentTurnStart] = {
    ...merged[currentTurnStart],
    ...(persistedUserIndex >= 0 && refreshedSegment ? { id: refreshedUser.id } : {}),
    presentation: mergeRunResultPresentation(merged[currentTurnStart].presentation, refreshedUser.presentation),
  };
  if (confirmsSend) {
    merged[currentTurnStart] = {
      ...merged[currentTurnStart],
      id: refreshedUser.id.startsWith("history-message.v1.")
        ? refreshedUser.id
        : merged[currentTurnStart].id,
      sendState: undefined,
      awaitingHistory: undefined,
    };
  }
  const refreshedTrace = refreshed
    .slice(refreshedTurnStart + 1)
    .find((message) => message.executionTrace && (!refreshedSegment || message.executionTrace.turnId === refreshedSegment.turnId));
  const currentTraceIndex = currentHistory.findIndex((message, index) => (
    index > currentTurnStart
    && index < insertionIndex
    && message.executionTrace?.turnId === refreshedTrace?.executionTrace?.turnId
  ));
  if (refreshedTrace && currentTraceIndex >= 0) {
    const currentTrace = currentHistory[currentTraceIndex].executionTrace;
    merged[currentTraceIndex] = {
      ...refreshedTrace,
      id: currentTrace?.segmentIndex === refreshedTrace.executionTrace?.segmentIndex
        ? currentHistory[currentTraceIndex].id : refreshedTrace.id,
      timestamp: currentHistory[currentTraceIndex].timestamp,
      executionTrace: {
        ...refreshedTrace.executionTrace!,
        ...(currentTrace?.historyItemKeys ? { historyItemKeys: currentTrace.historyItemKeys } : {}),
        ...(currentTrace?.liveMessages ? { liveMessages: currentTrace.liveMessages } : {}),
      },
    };
  }
  const shared = Math.min(currentAssistantIndexes.length, refreshedAssistants.length);

  for (let index = 0; index < shared; index += 1) {
    const currentIndex = currentAssistantIndexes[index];
    const previous = merged[currentIndex];
    const next = refreshedAssistants[index];
    merged[currentIndex] = {
      ...previous,
      ...next,
      id: next.presentation?.nativeMessageId ?? (next.id.startsWith("history-message.v1.") ? next.id : previous.id),
      timestamp: previous.timestamp,
      images: next.images ?? previous.images,
      presentation: mergeRunResultPresentation(previous.presentation, next.presentation),
    };
  }

  if (refreshedAssistants.length > shared) {
    merged.splice(insertionIndex, 0, ...refreshedAssistants.slice(shared));
  }
  // The input can be visible before its first event. Keep its native segment
  // so a trace refresh can move replayed items out of the preceding segment.
  if (refreshedSegment && refreshedTrace && currentTraceIndex < 0) {
    merged.splice(currentTurnStart + 1, 0, refreshedTrace);
  }
  return [...merged, ...queued];
}

function isCoreAssistantMessage(message: ChatMessage): boolean {
  const presentation = message.presentation;
  // Legacy native history can store the completed answer and its reasoning on
  // one row. Keep that answer in the merge so it can replace a live fragment.
  const completedAnswer = Boolean(message.content.trim()
    && (presentation?.agentMessagePhase === "final_answer" || presentation?.forkPoint));
  return message.role === "assistant"
    && !message.executionTrace
    && !message.toolCalls?.length
    && !message.askUser
    && !message.isCompactionSummary
    && presentation?.agentMessagePhase !== "commentary"
    && (!presentation?.reasoning?.length || completedAnswer);
}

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

export function shouldDeferLiveHistoryRefresh(
  agentType: AgentType | undefined,
  sessionId: string,
  runningSessionId: string | null,
  ownsLiveStream = true,
): boolean {
  return (agentType === "deepseek-harness" || agentType === "codex")
    && sessionId === runningSessionId && ownsLiveStream;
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
      insertAt: (toolCallId && questionAnchorAt.get(toolCallId)) ?? Number.MAX_SAFE_INTEGER,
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

/** Native snapshots can omit resolved interactions before a transcript card exists. */
export function retainAnsweredSessionQuestions(
  current: readonly ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  let merged = refreshed;
  const matched = new Set<string>();
  const aliases = new Map<string, string>();
  const anchorIndex = (message: ChatMessage): number => {
    const id = aliases.get(message.id) ?? message.id;
    const identity = merged.findIndex(candidate => candidate.id === id
      || Boolean(message.askUser && candidate.askUser?.questionId === message.askUser.questionId));
    if (identity >= 0) return identity;
    if (message.askUser || message.isQueued) return -1;
    const candidates = merged.flatMap((candidate, index) => !candidate.askUser && !candidate.isQueued
      && sessionHistoryMessagesAlign(message, candidate, sessionHistoryMessageMatchKey(candidate)) ? [index] : []);
    return candidates.length === 1 ? candidates[0] : -1;
  };
  current.forEach((message, index) => {
    const question = message.askUser;
    if (!question?.answered || message.isQueued) return;
    let target = merged.findIndex(candidate => candidate.askUser?.questionId === question.questionId);
    let before = -1;
    let after = -1;
    if (target < 0) {
      for (let cursor = index - 1; cursor >= 0 && before < 0; cursor -= 1) before = anchorIndex(current[cursor]);
      for (let cursor = index + 1; cursor < current.length && after < 0; cursor += 1) after = anchorIndex(current[cursor]);
      // A native transcript can assign a new question ID. Reconcile only one
      // settled occurrence inside the same surrounding message anchors.
      if (before >= 0 || after >= 0) target = merged.findIndex((candidate, candidateIndex) => (
        candidateIndex > before && (after < 0 || candidateIndex < after)
        && !matched.has(candidate.id) && candidate.presentation?.question?.status === "answered"
        && candidate.askUser?.answered && candidate.askUser.question === question.question
        && candidate.askUser.answer === question.answer
        && JSON.stringify(candidate.askUser.options) === JSON.stringify(question.options)
        && JSON.stringify(candidate.askUser.fields) === JSON.stringify(question.fields)
        && Boolean(candidate.askUser.multiSelect) === Boolean(question.multiSelect)
      ));
    }
    if (target >= 0) {
      const native = merged[target];
      matched.add(native.id);
      aliases.set(message.id, native.id);
      if (native.askUser?.answered && native.askUser.answer && native.askUser.answer !== "已处理") return;
      merged = merged.slice();
      merged[target] = {
        ...native,
        askUser: { ...native.askUser, ...question, questionId: native.askUser!.questionId, cancelled: false },
        ...(native.presentation?.question ? { presentation: { ...native.presentation,
          question: { ...native.presentation.question, status: "answered", answer: question.answer },
        } } : {}),
      };
      return;
    }
    const insertionIndex = after >= 0 ? after : before >= 0 ? before + 1 : Math.min(index, merged.length);
    merged = [...merged.slice(0, insertionIndex), message, ...merged.slice(insertionIndex)];
    matched.add(message.id);
  });
  return merged;
}

export function mergeRefreshedSessionHistory(
  current: ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  if (refreshed.length === 0) return current;
  if (current.length === 0) return refreshed;

  const currentKeys = current.map(sessionHistoryMessageMatchKey);
  const refreshedKeys = refreshed.map(sessionHistoryMessageMatchKey);
  const expectedStart = Math.max(0, current.length - refreshed.length);
  const userBoundaryStart = findUserBoundaryMatch(
    current,
    refreshed,
    expectedStart,
  );
  let best = { currentStart: expectedStart, length: 0, distance: Infinity };

  for (let currentIndex = 0; currentIndex < currentKeys.length; currentIndex++) {
    for (let refreshedIndex = 0; refreshedIndex < refreshedKeys.length; refreshedIndex++) {
      if (currentKeys[currentIndex] !== refreshedKeys[refreshedIndex]) continue;
      const currentStart = currentIndex - refreshedIndex;
      if (currentStart < 0) continue;
      let length = 0;
      while (
        currentIndex + length < currentKeys.length
        && refreshedIndex + length < refreshedKeys.length
        && currentKeys[currentIndex + length] === refreshedKeys[refreshedIndex + length]
      ) {
        length += 1;
      }
      const distance = Math.abs(currentStart - expectedStart);
      if (length > best.length || (length === best.length && distance < best.distance)) {
        best = { currentStart, length, distance };
      }
    }
  }

  const replacementStart = userBoundaryStart ?? (best.length > 0 ? best.currentStart : expectedStart);
  const nativeRows = new Map(current.flatMap(message => message.presentation?.nativeMessageId
    ? [[message.presentation.nativeMessageId, message] as const] : []));
  const stableRefreshed = refreshed.map((message, index) => {
    const previous = nativeRows.get(message.presentation?.nativeMessageId ?? "") ?? current[replacementStart + index];
    if (!previous || !sessionHistoryMessagesAlign(previous, message, refreshedKeys[index])) return message;
    const hasPersistedImage = message.presentation?.attachments?.some((attachment) => attachment.imageId || attachment.dataUrl);
    const toolCalls = message.toolCalls?.map((toolCall) => {
      const previousToolCall = previous.toolCalls?.find((candidate) => candidate.id === toolCall.id);
      return previousToolCall?.result === undefined
        ? toolCall
        : { ...toolCall, result: previousToolCall.result, isError: previousToolCall.isError };
    });
    const carried = carryOverOmittedAttachmentImages(previous, message);
    return {
      ...carried,
      content: message.role === "assistant" && message.presentation?.nativeMessageId
        && message.presentation.nativeMessageId === previous.presentation?.nativeMessageId
        && !message.presentation.forkPoint && previous.content.startsWith(message.content)
        ? previous.content : carried.content,
      id: message.presentation?.nativeMessageId && message.role === "assistant"
        ? message.presentation.nativeMessageId
        : message.id.startsWith("history-message.v1.") ? message.id : previous.id,
      timestamp: previous.timestamp,
      images: hasPersistedImage ? undefined : message.images ?? previous.images,
      presentation: mergeRunResultPresentation(previous.presentation, carried.presentation),
      ...(previous.isGoal && !previous.isQueued && message.role === "user"
        && (message.id === previous.id || (previous.awaitingHistory && !message.isSteered
          && (!message.presentation?.executionTrace || message.presentation.isGoal))) ? {
        isGoal: true, sourceMessageId: previous.sourceMessageId ?? previous.id,
      } : {}),
      ...(previous.isSteered ? { isSteered: true, sourceMessageId: previous.sourceMessageId ?? previous.id } : {}),
      ...(toolCalls ? { toolCalls } : {}),
    };
  });
  const queued = current.filter((message) => message.isQueued);
  const currentTail = current.slice(replacementStart).filter((message) => !message.isQueued);
  let reconciledRefreshed = preserveTrailingAssistantSuffix(currentTail, stableRefreshed);
  // A snapshot can trail live delivery. Keep an identified, still-pending
  // part inside its known native parent, even if another input is visible.
  const savedIds = new Set(reconciledRefreshed.flatMap(row => row.presentation?.nativeMessageId ?? []));
  for (const row of currentTail) {
    const id = row.presentation?.nativeMessageId;
    const parent = row.presentation?.nativeParentMessageId;
    if (row.role !== "assistant" || !row.awaitingHistory || !id || !parent || savedIds.has(id) || !savedIds.has(parent)) continue;
    reconciledRefreshed = insertNativeMessage(reconciledRefreshed, row);
    savedIds.add(id);
  }
  // Queue admission and steering can acknowledge several inputs before the
  // native transcript catches up. Retain each unconfirmed turn independently.
  const optimisticTurn: ChatMessage[] = [];
  let retainTurn = false;
  current.forEach((message, index) => {
    if (message.isQueued) return;
    if (message.role === "user" && !message.isCompactionSummary) {
      retainTurn = index >= replacementStart
        && Boolean(message.awaitingHistory || message.sendState)
        && !refreshedHistoryConfirmsOptimisticUser(current, stableRefreshed, replacementStart, index);
    }
    if (retainTurn) optimisticTurn.push(message);
  });
  return retainAnsweredSessionQuestions(current, [
    ...current.slice(0, replacementStart).filter((message) => !message.isQueued),
    ...reconciledRefreshed,
    ...optimisticTurn,
    ...queued,
  ]);
}

function refreshedHistoryConfirmsOptimisticUser(
  current: ChatMessage[],
  refreshed: ChatMessage[],
  replacementStart: number,
  currentIndex: number,
): boolean {
  const pending = current[currentIndex];
  if (!pending || pending.role !== "user") return false;
  if (refreshed.some((candidate) => candidate.id === pending.id)) return true;

  const boundaryKey = sessionHistoryUserBoundaryKey(pending);
  const currentOccurrence = current
    .slice(replacementStart, currentIndex + 1)
    .filter((message) => (
      message.role === "user"
      && !message.isQueued
      && sessionHistoryUserBoundaryKey(message) === boundaryKey
    )).length;
  const refreshedOccurrences = refreshed.filter((message) => (
    message.role === "user"
    && sessionHistoryUserBoundaryKey(message) === boundaryKey
  )).length;
  return refreshedOccurrences >= currentOccurrence;
}

/**
 * Core pages withhold image payloads beyond a server-side inline budget.
 * When a refreshed message reports an omitted attachment that the current
 * view already loaded, keep the loaded data URL instead of dropping the
 * visible image.
 */
function carryOverOmittedAttachmentImages(
  previous: ChatMessage | undefined,
  refreshed: ChatMessage,
): ChatMessage {
  const refreshedAttachments = refreshed.presentation?.attachments;
  const previousAttachments = previous?.presentation?.attachments;
  if (!refreshedAttachments?.length || !previousAttachments?.length) return refreshed;
  if (refreshedAttachments.every((attachment) => attachment.imageId || attachment.dataUrl || attachment.unavailable)) {
    return refreshed;
  }
  const carried = refreshedAttachments.map((attachment) => {
    if (attachment.imageId || attachment.dataUrl || attachment.unavailable || !attachment.omitted) return attachment;
    const match = previousAttachments.find((candidate) => (
      candidate.name === attachment.name && (candidate.imageId || candidate.dataUrl)
    ));
    return match ? { ...attachment, dataUrl: match.dataUrl, imageId: match.imageId, omitted: undefined } : attachment;
  });
  return { ...refreshed, presentation: { ...refreshed.presentation, attachments: carried } };
}

function preserveTrailingAssistantSuffix(
  current: ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  const refreshedTurnStart = refreshed.findLastIndex((message) => message.role === "user" && !message.isQueued);
  if (refreshedTurnStart < 0) return refreshed;

  const boundaryKey = sessionHistoryUserBoundaryKey(refreshed[refreshedTurnStart]);
  let currentTurnStart = -1;
  let closestDistance = Infinity;
  for (let index = 0; index < current.length; index += 1) {
    const message = current[index];
    if (message.role !== "user" || message.isQueued) continue;
    if (sessionHistoryUserBoundaryKey(message) !== boundaryKey) continue;
    const distance = Math.abs(index - refreshedTurnStart);
    if (distance < closestDistance) {
      currentTurnStart = index;
      closestDistance = distance;
    }
  }
  if (currentTurnStart < 0) return refreshed;

  const nextCurrentTurnStart = current.findIndex((message, index) => (
    index > currentTurnStart && message.role === "user" && !message.isQueued
  ));
  const currentTurn = current.slice(
    currentTurnStart + 1,
    nextCurrentTurnStart < 0 ? current.length : nextCurrentTurnStart,
  );
  const refreshedTurn = refreshed.slice(refreshedTurnStart + 1);
  // The native identity determines which part may have advanced since the
  // snapshot. Concatenating every assistant row can move an older delta.
  if (currentTurn.some(row => row.presentation?.nativeMessageId) && refreshedTurn.some(row => row.presentation?.nativeMessageId)) {
    const currentParts = new Map(currentTurn.flatMap(row => row.presentation?.nativeMessageId
      ? [[row.presentation.nativeMessageId, row] as const] : []));
    const savedParts = refreshedTurn.flatMap(row => row.presentation?.nativeMessageId ?? []);
    const result = refreshed.map(row => {
      const live = currentParts.get(row.presentation?.nativeMessageId ?? "");
      return live && !row.presentation?.forkPoint && live.content.length > row.content.length && live.content.startsWith(row.content)
        ? { ...row, content: live.content } : row;
    });
    const liveParts = currentTurn.filter(row => row.presentation?.nativeMessageId);
    if (savedParts.every((id, index) => liveParts[index]?.presentation?.nativeMessageId === id)
      && !refreshedTurn.some(row => row.presentation?.forkPoint)) {
      result.push(...liveParts.slice(savedParts.length));
    }
    return result;
  }
  const currentText = assistantText(currentTurn);
  const refreshedText = assistantText(refreshedTurn);
  if (currentText.length <= refreshedText.length || !currentText.startsWith(refreshedText)) return refreshed;

  const suffix = currentText.slice(refreshedText.length);
  const mergeIndex = refreshed.findLastIndex((message, index) => (
    index > refreshedTurnStart
    && message.role === "assistant"
    && !message.toolCalls?.length
    && !message.askUser
    && !message.isCompactionSummary
  ));
  if (mergeIndex >= 0) {
    return refreshed.map((message, index) => index === mergeIndex
      ? { ...message, content: message.content + suffix }
      : message);
  }

  const suffixSource = currentTurn.findLast((message) => (
    message.role === "assistant"
    && Boolean(message.content)
    && !message.isCompactionSummary
  ));
  return [...refreshed, {
    id: suffixSource?.id ?? crypto.randomUUID(),
    role: "assistant",
    content: suffix,
    timestamp: suffixSource?.timestamp ?? Date.now(),
  }];
}

function assistantText(messages: ChatMessage[]): string {
  return messages
    .filter((message) => message.role === "assistant" && !message.isCompactionSummary)
    .map((message) => message.content)
    .join("");
}

function findUserBoundaryMatch(
  current: ChatMessage[],
  refreshed: ChatMessage[],
  expectedStart: number,
): number | null {
  const refreshedBoundary = refreshed[0];
  if (refreshedBoundary?.role !== "user") return null;
  const sameIdentity = current.findIndex(message => message.role === "user"
    && !message.isQueued && (refreshedBoundary.presentation?.nativeMessageId && message.presentation?.nativeMessageId
      ? message.presentation.nativeMessageId === refreshedBoundary.presentation.nativeMessageId
      : message.id === refreshedBoundary.id));
  if (sameIdentity >= 0) return sameIdentity;
  const refreshedKey = sessionHistoryUserBoundaryKey(refreshedBoundary);
  let best: { start: number; distance: number } | null = null;
  for (let currentIndex = 0; currentIndex < current.length; currentIndex += 1) {
    if (current[currentIndex].role !== "user" || current[currentIndex].isQueued) continue;
    if (refreshedBoundary.presentation?.nativeMessageId && current[currentIndex].presentation?.nativeMessageId) continue;
    if (sessionHistoryUserBoundaryKey(current[currentIndex]) !== refreshedKey) continue;
    const distance = Math.abs(currentIndex - expectedStart);
    if (!best || distance < best.distance) best = { start: currentIndex, distance };
  }
  return best?.start ?? null;
}

function sessionHistoryMessagesAlign(
  current: ChatMessage,
  refreshed: ChatMessage,
  refreshedKey: string,
): boolean {
  if (current.askUser || refreshed.askUser) {
    return Boolean(current.askUser && current.askUser.questionId === refreshed.askUser?.questionId);
  }
  if (current.presentation?.nativeMessageId && refreshed.presentation?.nativeMessageId) {
    return current.role === refreshed.role && current.presentation.nativeMessageId === refreshed.presentation.nativeMessageId;
  }
  if (sessionHistoryMessageMatchKey(current) === refreshedKey) return true;
  if (
    current.role === "assistant"
    && refreshed.role === "assistant"
    && current.content === refreshed.content
    && JSON.stringify(current.toolCalls?.map((toolCall) => toolCall.id) ?? [])
      === JSON.stringify(refreshed.toolCalls?.map((toolCall) => toolCall.id) ?? [])
  ) return true;
  return current.role === "user"
    && refreshed.role === "user"
    && sessionHistoryUserBoundaryKey(current) === sessionHistoryUserBoundaryKey(refreshed);
}

function sessionHistoryUserBoundaryKey(message: ChatMessage): string {
  return JSON.stringify({
    role: message.role,
    content: message.content,
    name: message.name === CA_STEERING_MESSAGE_NAME || message.name?.startsWith("__native_") ? undefined : message.name,
    agentName: message.agentName,
    isCompactionSummary: message.isCompactionSummary,
  });
}

function sessionHistoryMessageMatchKey(message: ChatMessage): string {
  return JSON.stringify({
    role: message.role,
    content: message.content,
    toolCalls: message.toolCalls,
    toolCallId: message.toolCallId,
    toolResultRef: message.toolResultRef,
    name: message.name,
    agentName: message.agentName,
    presentation: message.role === "user" ? undefined : message.presentation,
    questionId: message.askUser?.questionId,
    isCompactionSummary: message.isCompactionSummary,
  });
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
  const projected = separateMemoryReference({ ...message, content: message.content ?? "" });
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
      && (event.messagePhase === "commentary" || (event.messagePhase === "final_answer" && event.itemId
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
