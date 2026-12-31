import type { AgentType, SessionHistoryQuery } from "@agent/core";
import type { ChatMessage, SessionHistoryWindow } from "../../stores/agentStore";
import { uniqueSessionMessages } from "./session-message-identity";
import { attachCodexContinuationTraces, codexReplyTurnId, removeCodexRepliesFromLiveTrace } from "../session-execution/codex-execution-trace";
import { CONTEXT_COMPACTION_PROGRESS_ID } from "../session-execution/native-runtime-progress";
import {
  type SessionHistoryDetail,
  type ProgressiveHistoryPhase,
  type SessionHistoryApi,
  isFullHistory,
  usesLazyCurrentTrace,
} from "./history-detail.js";
import {
  mergeCodexCompactionMarkers,
  removeMisplacedCodexAnswers,
  mergeCoreSessionHistory,
  retainAnsweredSessionQuestions,
  mergeRefreshedSessionHistory,
} from "./history-merge.js";
import { restoreSessionHistoryPage } from "./history-restore.js";
export {
  type PersistedHistoryEvent,
  type SessionHistoryDetail,
  type ProgressiveHistoryPhase,
  type SessionHistorySeed,
} from "./history-detail.js";
export { restoreSessionHistoryPage, restoreCodexExecutionTrace, ensureCodexExecutionTraceCarrier } from "./history-restore.js";
export { retainAnsweredSessionQuestions, mergeRefreshedSessionHistory } from "./history-merge.js";

export const SESSION_HISTORY_PAGE_SIZE = 50;
/** Paging retains the complete latest user turn, including its tools and answer. */
export const LATEST_SESSION_HISTORY_PAGE_SIZE = 1;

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

export function shouldDeferLiveHistoryRefresh(
  agentType: AgentType | undefined,
  sessionId: string,
  runningSessionId: string | null,
  ownsLiveStream = true,
): boolean {
  return (agentType === "deepseek-harness" || agentType === "codex")
    && sessionId === runningSessionId && ownsLiveStream;
}

export function shouldRefreshHistoryAfterDone(agentType: AgentType | undefined, serverConversation: boolean): boolean {
  return agentType === "codex" || agentType === "deepseek-harness"
    || (serverConversation && agentType === "customer-agent");
}
