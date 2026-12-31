import type { AgentApi } from "../../../contracts/agent-api";
import { useConversationMotion } from "../../../motion/selection";
import { reducedMotion } from "../../../motion/presence";
import { HistoryPullGesture, shouldLoadOlderHistoryFromScroll } from "./history-pull-gesture";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type SessionToolResultBody, type SessionToolResultRef } from "@agent/core";
import { sessionPlanSnapshot } from "../session-execution/session-plan";
import { type AgentStore, type ChatMessage, type TodoItem } from "../../stores/agentStore";
import {
  activeCodexExecutionTrace, mergePaginatedSessionHistory, loadCodexExecutionTracePage,
  loadProgressiveSessionHistoryPage, SESSION_HISTORY_PAGE_SIZE, LATEST_SESSION_HISTORY_PAGE_SIZE,
  resolveOlderHistoryCursor, recoverCodexTraceInputs, restoreCodexExecutionTrace,
  restoreSessionHistoryPage, ensureCodexExecutionTraceCarrier, type SessionHistoryDetail,
  type SessionHistorySeed,
} from "./session-history";
import { SinglePageHistoryPrefetch } from "./session-history-prefetch";
import { SessionHistoryRequests } from "./session-history-requests";
import type { SessionQueryIndex, SessionQueryIndexEntry } from "../../../contracts/agent-api";
import { createChatAutoFollowController } from "../chat/chat-auto-follow";
import { resolveSessionAgentType } from "./session-event-routing";
import { reconcileCodexExecutionSegments } from "../session-execution/codex-execution-trace";
import type { AgentType, UnifiedSessionSummary } from "../../../contracts/agent-api";

// Codex pages carry inline image attachments. Load only the requested turn,
// including its complete answer, instead of downloading unrelated screenshots.
const CODEX_NAVIGATION_HISTORY_PAGE_SIZE = 1;
const JUMP_TO_BOTTOM_THRESHOLD_PX = 160;

export interface HistorySession {
  conversationApi: AgentApi;
  agentStore: AgentStore;
  selectedSessionId: string | null;
  selectedSessionIdRef: React.MutableRefObject<string | null>;
  sessionSummary?: UnifiedSessionSummary;
  viewSessionId: string | null;
  isWorkspaceWelcome: boolean;
}

interface HistoryWindowOptions extends HistorySession {
  sessionNavigationPending: boolean;
  visibleMessages: readonly ChatMessage[];
  input: string;
  composerDraftRef: React.MutableRefObject<{ text: string }>;
  rememberSessionPlan(id: string, plan: TodoItem[]): void;
  setError(message: string | null): void;
}

/** Owns the visible page, query anchors, prefetch and scroll position for one conversation pane. */
export function useHistoryWindow({
  conversationApi, agentStore, selectedSessionId, selectedSessionIdRef, sessionSummary,
  viewSessionId, isWorkspaceWelcome, input, sessionNavigationPending, visibleMessages,
  rememberSessionPlan, composerDraftRef, setError,
}: HistoryWindowOptions) {
  const { getMessagesForSession, setMessages, updateToolResult } = agentStore.getState();
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const historyScrollTimerRef = useRef<number | null>(null);
  const historyScrollPositionRef = useRef<{ container: HTMLDivElement; top: number } | null>(null);
  const loadOlderHistoryRef = useRef<() => void>(() => undefined);
  const historyPullGestureRef = useRef(new HistoryPullGesture());
  const loadNewerHistoryRef = useRef<() => void>(() => undefined);
  const historyCursorRef = useRef<string | null>(null);
  const historyPrefetchRef = useRef<SinglePageHistoryPrefetch<SessionHistoryDetail | null> | null>(null);
  const sessionNavigationPendingRef = useRef(sessionNavigationPending);
  sessionNavigationPendingRef.current = sessionNavigationPending;
  if (!historyPrefetchRef.current) {
    historyPrefetchRef.current = new SinglePageHistoryPrefetch<SessionHistoryDetail | null>();
  }
  const historySessionIdRef = useRef<string | null>(null);
  const historyWindowModeRef = useRef<"latest" | "anchored">("latest");
  const anchoredNewerCursorRef = useRef<string | null>(null);
  const isLoadingNewerHistoryRef = useRef(false);
  const queryIndexRef = useRef<SessionQueryIndex | null>(null);
  const queryIndexGenerationRef = useRef(0);
  const anchorRequestGenerationRef = useRef(0);
  const pendingQueryScrollRef = useRef<string | null>(null);
  const pendingLatestScrollRef = useRef(false);
  const isReturningLatestHistoryRef = useRef(false);

  const toolResultScopeRef = useRef<string | null>(null);
  const toolResultLoadsRef = useRef<Map<string, Promise<Awaited<ReturnType<NonNullable<typeof conversationApi>["getSessionToolResult"]>>>>>(new Map());

  const isLoadingOlderHistoryRef = useRef(false);
  const prependScrollAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const nextAutoScrollRef = useRef<"instant" | "skip" | null>(null);
  const historyRequestsRef = useRef(new SessionHistoryRequests());
  const autoFollowRef = useRef(createChatAutoFollowController(JUMP_TO_BOTTOM_THRESHOLD_PX));
  const [isLoadingOlderHistory, setIsLoadingOlderHistory] = useState(false);
  const [olderHistoryError, setOlderHistoryError] = useState<string | null>(null);
  const [queryIndex, setQueryIndex] = useState<SessionQueryIndex | null>(null);
  const [historyWindowMode, setHistoryWindowMode] = useState<"latest" | "anchored">("latest");

  const [activeQueryMessageId, setActiveQueryMessageId] = useState<string | null>(null);
  const [loadingQueryMessageId, setLoadingQueryMessageId] = useState<string | null>(null);
  const [hasLatestHistoryUpdates, setHasLatestHistoryUpdates] = useState(false);
  const [isLoadingNewerHistory, setIsLoadingNewerHistory] = useState(false);
  const [isReturningLatestHistory, setIsReturningLatestHistory] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [isInitialHistoryLoading, setIsInitialHistoryLoading] = useState(false);
  const initialHistoryLoadingSessionRef = useRef<string | null>(null);
  const [showInitialHistoryLoading, setShowInitialHistoryLoading] = useState(false);
  useConversationMotion(messagesScrollRef, viewSessionId ?? "new-session",
    !sessionNavigationPending && !isInitialHistoryLoading &&
    (isWorkspaceWelcome || visibleMessages.length > 0 || !viewSessionId));

  const sessionLoadGenerationRef = useRef(0);
  const consumedNavigationHistoryRef = useRef<SessionHistorySeed | undefined>();
  const codexTraceLoadsRef = useRef(new Map<string, Promise<ChatMessage[] | null>>());

  const historyAgentType = useCallback((targetSid: string): AgentType | undefined => resolveSessionAgentType(
    targetSid, selectedSessionIdRef.current, sessionSummary?.agentType,
  ), [sessionSummary?.agentType]);
  const syncToolResultScope = useCallback((targetSid: string, revision?: string) => {
    if (!revision) return;
    const scope = `${targetSid}:${revision}`;
    if (toolResultScopeRef.current === scope) return;
    toolResultScopeRef.current = scope;
    toolResultLoadsRef.current.clear();
  }, []);
  const fetchToolResult = useCallback(async (ref: SessionToolResultRef): Promise<SessionToolResultBody> => {
    const agentApi = conversationApi;
    const targetSid = selectedSessionIdRef.current;
    if (!agentApi || !targetSid) throw new Error("当前会话不可用");
    syncToolResultScope(targetSid, ref.revision);
    const key = `${ref.turnId}:${ref.itemId}`;
    let pending = toolResultLoadsRef.current.get(key);
    if (!pending) {
      pending = agentApi.getSessionToolResult(targetSid, ref);
      toolResultLoadsRef.current.set(key, pending);
      void pending.catch(() => {
        if (toolResultLoadsRef.current.get(key) === pending) toolResultLoadsRef.current.delete(key);
      });
    }
    const body = await pending;
    if (
      selectedSessionIdRef.current !== targetSid
      || toolResultScopeRef.current !== `${targetSid}:${ref.revision}`
    ) return body;
    return body;
  }, [syncToolResultScope]);

  const loadToolResult = useCallback(async (ref: SessionToolResultRef) => {
    const targetSid = selectedSessionIdRef.current;
    if (!targetSid) throw new Error("当前会话不可用");
    const body = await fetchToolResult(ref);
    if (selectedSessionIdRef.current !== targetSid) return;
    updateToolResult(ref.itemId, body.content, body.isError, targetSid);
  }, [fetchToolResult, updateToolResult]);

  const prefetchOlderHistory = useCallback((targetSid: string, cursor: string | null) => {
    const agentApi = conversationApi;
    if (!cursor || !agentApi || sessionNavigationPendingRef.current || !composerDraftRef.current.text.trim()) return;
    const start = () => {
      if (selectedSessionIdRef.current !== targetSid || sessionNavigationPendingRef.current || !composerDraftRef.current.text.trim()) return;
      void historyPrefetchRef.current!
        .prefetch(targetSid, cursor, signal => agentApi.getSession(targetSid, {
          before: cursor,
          limit: historyAgentType(targetSid) === "codex" ? CODEX_NAVIGATION_HISTORY_PAGE_SIZE : SESSION_HISTORY_PAGE_SIZE,
          ...(historyAgentType(targetSid) === "codex" ? { view: "core" as const } : {}),
        }, { signal }) as Promise<SessionHistoryDetail | null>)
        .catch((prefetchError) => {
          if (prefetchError instanceof Error && prefetchError.name === "AbortError") return;
          console.warn("[chat] failed to prefetch older history", { sessionId: targetSid, error: prefetchError });
        });
    };
    const pendingTraces = [...codexTraceLoadsRef.current.values()];
    if (pendingTraces.length) void Promise.allSettled(pendingTraces).then(start);
    else start();
  }, [historyAgentType]);

  const hasPrefetchInput = input.trim().length > 0;
  useEffect(() => {
    if (sessionNavigationPending || !hasPrefetchInput) historyPrefetchRef.current?.invalidate();
    else if (selectedSessionId && historySessionIdRef.current === selectedSessionId) {
      prefetchOlderHistory(selectedSessionId, historyCursorRef.current);
    }
  }, [hasPrefetchInput, prefetchOlderHistory, selectedSessionId, sessionNavigationPending]);

  const loadCodexExecutionTrace = useCallback(async (
    trace: NonNullable<import("../../stores/agentStore").ChatMessage["executionTrace"]>,
  ) => {
    const agentApi = conversationApi;
    const targetSid = selectedSessionIdRef.current;
    if (!agentApi || !targetSid) throw new Error("当前会话不可用");
    // Multiple visible segments can share one native turn. Read that turn once.
    const key = JSON.stringify([targetSid, trace.turnId, trace.revision]);
    const existing = codexTraceLoadsRef.current.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const loaded = await loadCodexExecutionTracePage(
        agentApi,
        targetSid,
        trace,
        LATEST_SESSION_HISTORY_PAGE_SIZE,
      );
      const detail = loaded.detail;
      if (selectedSessionIdRef.current !== targetSid) {
        throw new DOMException("Session selection changed", "AbortError");
      }
      if (!detail) return null;
      if (detail.history?.revision !== loaded.revision) {
        throw new Error("会话内容已更新，请重新展开执行过程");
      }
      syncToolResultScope(targetSid, loaded.revision);
      const restoredTrace = restoreCodexExecutionTrace(detail);
      const tracePlan = sessionPlanSnapshot(restoredTrace);
      if (tracePlan) rememberSessionPlan(targetSid, tracePlan);
      const current = getMessagesForSession(targetSid);
      // The requested turn can have left the visible window during the read.
      if (!current.some(message => message.executionTrace?.turnId === trace.turnId)) return restoredTrace;
      const recovered = loaded.core && historyWindowModeRef.current === "latest"
        ? recoverCodexTraceInputs(current, trace.turnId, loaded.core)
        : current;
      const messages = loaded.recovered ? recovered.map(message => message.executionTrace
        ? { ...message, executionTrace: { ...message.executionTrace, revision: loaded.revision } }
        : message) : recovered;
      const reconciled = reconcileCodexExecutionSegments(messages, restoredTrace);
      if (reconciled.some((message, index) => message !== current[index]) || reconciled.length !== current.length) setMessages(reconciled, targetSid);
      void prefetchOlderHistory(targetSid, historyCursorRef.current);
      return restoredTrace;
    })();
    codexTraceLoadsRef.current.set(key, pending);
    void pending.finally(() => {
      if (codexTraceLoadsRef.current.get(key) === pending) codexTraceLoadsRef.current.delete(key);
    }).catch(() => undefined);
    return pending;
  }, [getMessagesForSession, prefetchOlderHistory, rememberSessionPlan, setMessages, syncToolResultScope]);

  const hydrateActiveCodexRun = useCallback((targetSid: string, detail: SessionHistoryDetail | null | undefined) => {
    const trace = activeCodexExecutionTrace(detail);
    if (!trace) return;
    const current = getMessagesForSession(targetSid);
    const seeded = ensureCodexExecutionTraceCarrier(current, trace.turnId, trace.revision);
    if (seeded === current) return;
    setMessages(seeded, targetSid);
    if (seeded.length === current.length) return;
    void loadCodexExecutionTrace(trace).catch(error => {
      if (error instanceof DOMException && error.name === "AbortError") return;
      console.warn("[chat] failed to restore active Codex trace", { sessionId: targetSid, error });
    });
  }, [getMessagesForSession, loadCodexExecutionTrace, setMessages]);

  useEffect(() => {
    toolResultScopeRef.current = null;
    toolResultLoadsRef.current.clear();
  }, [selectedSessionId]);

  const setHistoryMode = useCallback((mode: "latest" | "anchored") => {
    historyWindowModeRef.current = mode;
    setHistoryWindowMode(mode);
  }, []);

  const resetHistoryWindow = useCallback((targetSid: string | null) => {
    setOlderHistoryError(null);
    historyPrefetchRef.current?.invalidate();
    anchorRequestGenerationRef.current += 1;
    historyCursorRef.current = null;
    anchoredNewerCursorRef.current = null;
    setHistoryMode("latest");
    setHasLatestHistoryUpdates(false);
    setActiveQueryMessageId(null);
    setLoadingQueryMessageId(null);
    isReturningLatestHistoryRef.current = false;
    setIsReturningLatestHistory(false);
    if (queryIndexRef.current?.sessionId !== targetSid) {
      queryIndexGenerationRef.current += 1;
      queryIndexRef.current = null;
      setQueryIndex(null);
    }
    historySessionIdRef.current = targetSid;
  }, [setHistoryMode]);

  const handleHistoryScroll = () => {
    const container = messagesScrollRef.current;
    if (!container) return;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    const previous = historyScrollPositionRef.current;
    const previousTop = previous?.container === container ? previous.top : null;
    historyScrollPositionRef.current = { container, top: container.scrollTop };
    if (shouldLoadOlderHistoryFromScroll(previousTop, container.scrollTop)) loadOlderHistoryRef.current();
    if (
      historyWindowModeRef.current === "anchored"
      && distanceFromBottom <= 240
    ) {
      loadNewerHistoryRef.current();
    }
    setShowJumpToBottom(autoFollowRef.current.onScroll(distanceFromBottom));
    container.classList.add("is-scrolling");
    if (historyScrollTimerRef.current !== null) {
      window.clearTimeout(historyScrollTimerRef.current);
    }
    historyScrollTimerRef.current = window.setTimeout(() => {
      container.classList.remove("is-scrolling");
      historyScrollTimerRef.current = null;
    }, 700);
  };

  useEffect(() => () => {
    if (historyScrollTimerRef.current !== null) {
      window.clearTimeout(historyScrollTimerRef.current);
    }
  }, []);

  const followRestoredTrace = useCallback(() => {
    if (historyWindowModeRef.current !== "latest" || nextAutoScrollRef.current === "skip"
      || !autoFollowRef.current.isFollowing()) return;
    const container = messagesScrollRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, []);

  const scrollToLatestMessages = useCallback(() => {
    const container = messagesScrollRef.current;
    if (!container) return;
    autoFollowRef.current.requestReturn();
    const reduceMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({ top: container.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
  }, []);

  useEffect(() => {
    autoFollowRef.current.reset();
    setShowJumpToBottom(false);
  }, [selectedSessionId]);

  useLayoutEffect(() => {
    const anchor = prependScrollAnchorRef.current;
    const container = messagesScrollRef.current;
    if (!anchor || !container) return;
    container.scrollTop = anchor.scrollTop + (container.scrollHeight - anchor.scrollHeight);
    prependScrollAnchorRef.current = null;
  }, [visibleMessages]);

  useLayoutEffect(() => {
    const messageId = pendingQueryScrollRef.current;
    const container = messagesScrollRef.current;
    if (!messageId || !container) return;
    const target = Array.from(container.querySelectorAll<HTMLElement>("[data-message-id]"))
      .find((element) => element.dataset.messageId === messageId);
    if (!target) return;
    scrollMessageToCenter(container, target);
    pendingQueryScrollRef.current = null;
    setActiveQueryMessageId(messageId);
  }, [visibleMessages]);

  useLayoutEffect(() => {
    const container = messagesScrollRef.current;
    if (!pendingLatestScrollRef.current || !container || historyWindowMode !== "latest") return;
    pendingLatestScrollRef.current = false;
    container.scrollTop = container.scrollHeight;
  }, [historyWindowMode, visibleMessages]);

  // Auto-follow mode scrolls to the bottom right after this effect, so the
  // arrow only needs recomputing when auto-scroll is suppressed ("skip").
  useLayoutEffect(() => {
    if (nextAutoScrollRef.current !== "skip") return;
    const container = messagesScrollRef.current;
    if (!container) return;
    setShowJumpToBottom(
      container.scrollHeight - container.scrollTop - container.clientHeight > JUMP_TO_BOTTOM_THRESHOLD_PX,
    );
  }, [visibleMessages]);

  useEffect(() => {
    const mode = nextAutoScrollRef.current;
    nextAutoScrollRef.current = null;
    if (!autoFollowRef.current.shouldFollow(mode)) return;
    // Streaming updates must not leave an in-flight smooth animation that can
    // fight a reader who starts scrolling upward.
    // Scroll only the transcript. scrollIntoView can move clipped workspace
    // ancestors and, in embedded browsers, the surrounding page as well.
    const container = messagesScrollRef.current;
    container?.scrollTo({ top: container.scrollHeight, behavior: "auto" });
  }, [visibleMessages]);

  const loadSessionQueryIndex = useCallback(async (targetSid: string) => {
    const agentApi = conversationApi;
    if (!agentApi?.getSessionQueryIndex) return null;
    const generation = ++queryIndexGenerationRef.current;
    try {
      const loaded = await agentApi.getSessionQueryIndex(targetSid);
      if (
        queryIndexGenerationRef.current !== generation
        || selectedSessionIdRef.current !== targetSid
        || loaded.sessionId !== targetSid
      ) return null;
      queryIndexRef.current = loaded;
      setQueryIndex(loaded);
      return loaded;
    } catch (indexError) {
      if (queryIndexGenerationRef.current === generation) {
        console.warn("[chat] failed to load query index", { sessionId: targetSid, error: indexError });
      }
      return null;
    }
  }, []);

  const loadOlderHistory = useCallback(async () => {
    const targetSid = historySessionIdRef.current;
    const cursor = historyCursorRef.current;
    const agentApi = conversationApi;
    if (!agentApi || !targetSid || !cursor || isInitialHistoryLoading || isLoadingOlderHistoryRef.current) return;

    const loadGeneration = sessionLoadGenerationRef.current;
    const windowGeneration = anchorRequestGenerationRef.current;
    const isCurrentPage = () => (
      historySessionIdRef.current === targetSid
      && selectedSessionIdRef.current === targetSid
      && sessionLoadGenerationRef.current === loadGeneration
      && anchorRequestGenerationRef.current === windowGeneration
      && historyCursorRef.current === cursor
    );

    isLoadingOlderHistoryRef.current = true;
    setOlderHistoryError(null);
    const slowLoadingTimer = window.setTimeout(() => {
      if (isCurrentPage() && isLoadingOlderHistoryRef.current) {
        setIsLoadingOlderHistory(true);
      }
    }, 500);
    try {
      await loadProgressiveSessionHistoryPage(
        agentApi,
        targetSid,
        historyAgentType(targetSid),
        { before: cursor, limit: historyAgentType(targetSid) === "codex" ? CODEX_NAVIGATION_HISTORY_PAGE_SIZE : SESSION_HISTORY_PAGE_SIZE },
        (detail, phase) => {
          const olderMessages = restoreSessionHistoryPage(detail);
          const currentMessages = getMessagesForSession(targetSid);
          const currentIds = new Set(currentMessages.map((message) => message.id));
          const addedCount = olderMessages.filter((message) => !currentIds.has(message.id)).length;
          const merged = mergePaginatedSessionHistory(currentMessages, olderMessages, "older");
          const container = messagesScrollRef.current;
          if (phase !== "trace" && container && addedCount > 0) {
            prependScrollAnchorRef.current = {
              scrollHeight: container.scrollHeight,
              scrollTop: container.scrollTop,
            };
            nextAutoScrollRef.current = "skip";
          }
          const nextCursor = resolveOlderHistoryCursor(cursor, detail, addedCount);
          historyCursorRef.current = nextCursor;
          syncToolResultScope(targetSid, detail?.history?.revision);
          setMessages(merged, targetSid, { kind: historyWindowModeRef.current, olderCursor: nextCursor });
          if (phase !== "trace") prefetchOlderHistory(targetSid, nextCursor);
        },
        isCurrentPage,
        () => historyPrefetchRef.current!.consume(
          targetSid,
          cursor,
          signal => agentApi.getSession(targetSid, {
            before: cursor,
            limit: historyAgentType(targetSid) === "codex" ? CODEX_NAVIGATION_HISTORY_PAGE_SIZE : SESSION_HISTORY_PAGE_SIZE,
            ...(historyAgentType(targetSid) === "codex" ? { view: "core" as const } : {}),
          }, { signal }) as Promise<SessionHistoryDetail | null>,
        ),
      );
    } catch (loadError) {
      if (!isCurrentPage()) return;
      console.error("[chat] failed to load older history", { sessionId: targetSid, error: loadError });
      setOlderHistoryError(loadError instanceof Error ? loadError.message : "历史消息加载失败");
    } finally {
      window.clearTimeout(slowLoadingTimer);
      isLoadingOlderHistoryRef.current = false;
      if (historySessionIdRef.current === targetSid) setIsLoadingOlderHistory(false);
    }
  }, [getMessagesForSession, historyAgentType, isInitialHistoryLoading, prefetchOlderHistory, setMessages, syncToolResultScope]);

  useEffect(() => {
    loadOlderHistoryRef.current = () => { void loadOlderHistory(); };
  }, [loadOlderHistory]);

  const loadNewerHistory = useCallback(async () => {
    const targetSid = historySessionIdRef.current;
    const cursor = anchoredNewerCursorRef.current;
    if (
      !conversationApi
      || !targetSid
      || !cursor
      || historyWindowModeRef.current !== "anchored"
      || isLoadingNewerHistoryRef.current
    ) return;

    const loadGeneration = sessionLoadGenerationRef.current;
    const windowGeneration = anchorRequestGenerationRef.current;
    const isCurrentPage = () => (
      selectedSessionIdRef.current === targetSid
      && historySessionIdRef.current === targetSid
      && historyWindowModeRef.current === "anchored"
      && sessionLoadGenerationRef.current === loadGeneration
      && anchorRequestGenerationRef.current === windowGeneration
      && anchoredNewerCursorRef.current === cursor
    );
    isLoadingNewerHistoryRef.current = true;
    setIsLoadingNewerHistory(true);
    try {
      await loadProgressiveSessionHistoryPage(
        conversationApi,
        targetSid,
        historyAgentType(targetSid),
        { after: cursor, limit: historyAgentType(targetSid) === "codex" ? CODEX_NAVIGATION_HISTORY_PAGE_SIZE : SESSION_HISTORY_PAGE_SIZE },
        (detail) => {
          const current = getMessagesForSession(targetSid);
          const merged = mergePaginatedSessionHistory(current, restoreSessionHistoryPage(detail), "newer");
          anchoredNewerCursorRef.current = detail?.history?.newerCursor ?? null;
          syncToolResultScope(targetSid, detail?.history?.revision);
          if (merged !== current) {
            nextAutoScrollRef.current = "skip";
            setMessages(merged, targetSid, { kind: "anchored", olderCursor: historyCursorRef.current });
          }
        },
        isCurrentPage,
      );
    } catch (loadError) {
      if (!isCurrentPage()) return;
      console.error("[chat] failed to load newer anchored history", {
        sessionId: targetSid,
        error: loadError,
      });
    } finally {
      isLoadingNewerHistoryRef.current = false;
      setIsLoadingNewerHistory(false);
    }
  }, [getMessagesForSession, historyAgentType, setMessages, syncToolResultScope]);

  useEffect(() => {
    loadNewerHistoryRef.current = () => { void loadNewerHistory(); };
  }, [loadNewerHistory]);

  const returnToLatestHistory = useCallback(async () => {
    const targetSid = selectedSessionIdRef.current;
    if (!conversationApi || !targetSid || isReturningLatestHistoryRef.current) return false;
    const requestGeneration = ++anchorRequestGenerationRef.current;
    isReturningLatestHistoryRef.current = true;
    setIsReturningLatestHistory(true);
    setLoadingQueryMessageId(null);
    try {
      let applied = false;
      await loadProgressiveSessionHistoryPage(
        conversationApi,
        targetSid,
        historyAgentType(targetSid),
        {
          limit: LATEST_SESSION_HISTORY_PAGE_SIZE,
        },
        (detail, phase) => {
          applied = true;
          const restored = restoreSessionHistoryPage(detail);
          const cursor = detail?.history?.nextCursor ?? null;
          if (phase !== "trace") historyPrefetchRef.current?.invalidate();
          historyCursorRef.current = cursor;
          anchoredNewerCursorRef.current = null;
          syncToolResultScope(targetSid, detail?.history?.revision);
          setHistoryMode("latest");
          setHasLatestHistoryUpdates(false);
          setActiveQueryMessageId(queryIndexRef.current?.entries.at(-1)?.messageId ?? null);
          pendingLatestScrollRef.current = true;
          nextAutoScrollRef.current = "skip";
          setMessages(restored, targetSid, { kind: "latest", olderCursor: cursor });
          if (phase !== "trace") prefetchOlderHistory(targetSid, cursor);
          if (detail?.history?.revision !== queryIndexRef.current?.revision) {
            void loadSessionQueryIndex(targetSid);
          }
        },
        () => (
          anchorRequestGenerationRef.current === requestGeneration
          && selectedSessionIdRef.current === targetSid
        ),
      );
      return applied;
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "返回最新消息失败");
      return false;
    } finally {
      isReturningLatestHistoryRef.current = false;
      setIsReturningLatestHistory(false);
    }
  }, [historyAgentType, loadSessionQueryIndex, prefetchOlderHistory, setHistoryMode, setMessages, syncToolResultScope]);

  const activateQuery = useCallback(async (
    entry: SessionQueryIndexEntry,
    retryOnStale = true,
  ): Promise<void> => {
    const targetSid = selectedSessionIdRef.current;
    const container = messagesScrollRef.current;
    if (!conversationApi || !targetSid || !container) return;
    const requestGeneration = ++anchorRequestGenerationRef.current;
    setActiveQueryMessageId(entry.messageId);
    const rendered = Array.from(container.querySelectorAll<HTMLElement>("[data-message-id]"))
      .find((element) => element.dataset.messageId === entry.messageId);
    if (rendered) {
      setLoadingQueryMessageId(null);
      scrollMessageToCenter(container, rendered, "smooth");
      return;
    }

    setLoadingQueryMessageId(entry.messageId);
    historyPrefetchRef.current?.invalidate();
    try {
      await loadProgressiveSessionHistoryPage(
        conversationApi,
        targetSid,
        historyAgentType(targetSid),
        { anchor: entry.pageToken, limit: historyAgentType(targetSid) === "codex" ? CODEX_NAVIGATION_HISTORY_PAGE_SIZE : SESSION_HISTORY_PAGE_SIZE },
        (detail, phase) => {
          if (queryIndexRef.current?.revision !== detail?.history?.revision) return;
          const restored = restoreSessionHistoryPage(detail);
          const olderCursor = detail?.history?.olderCursor ?? detail?.history?.nextCursor ?? null;
          historyCursorRef.current = olderCursor;
          anchoredNewerCursorRef.current = detail?.history?.newerCursor ?? null;
          syncToolResultScope(targetSid, detail?.history?.revision);
          setHistoryMode("anchored");
          setHasLatestHistoryUpdates(false);
          pendingQueryScrollRef.current = entry.messageId;
          nextAutoScrollRef.current = "skip";
          setMessages(restored, targetSid, { kind: "anchored", olderCursor });
          if (phase !== "trace") {
            window.requestAnimationFrame(() => {
              if (
                anchorRequestGenerationRef.current !== requestGeneration
                || selectedSessionIdRef.current !== targetSid
              ) return;
              const currentContainer = messagesScrollRef.current;
              const target = Array.from(currentContainer?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])
                .find((element) => element.dataset.messageId === entry.messageId);
              if (!currentContainer || !target) return;
              scrollMessageToCenter(currentContainer, target);
              pendingQueryScrollRef.current = null;
              setActiveQueryMessageId(entry.messageId);
            });
            prefetchOlderHistory(targetSid, olderCursor);
          }
        },
        () => (
          anchorRequestGenerationRef.current === requestGeneration
          && selectedSessionIdRef.current === targetSid
        ),
      );
    } catch (anchorError) {
      const stale = (anchorError as { code?: string }).code === "STALE_SESSION_ANCHOR";
      if (stale && retryOnStale) {
        const refreshed = await loadSessionQueryIndex(targetSid);
        const replacement = refreshed?.entries.find((candidate) => candidate.ordinal === entry.ordinal);
        if (replacement) await activateQuery(replacement, false);
        return;
      }
      console.error("[chat] failed to open indexed query", { sessionId: targetSid, error: anchorError });
      setError(anchorError instanceof Error ? anchorError.message : "无法打开这条消息");
    } finally {
      if (anchorRequestGenerationRef.current === requestGeneration) {
        setLoadingQueryMessageId(null);
      }
    }
  }, [historyAgentType, loadSessionQueryIndex, prefetchOlderHistory, setHistoryMode, setMessages, syncToolResultScope]);

  return {
    historyWindowModeRef, historyWindowMode, isInitialHistoryLoading, sessionLoadGenerationRef,
    setHasLatestHistoryUpdates, historyRequestsRef, historyAgentType, nextAutoScrollRef,
    messagesScrollRef, returnToLatestHistory, autoFollowRef, fetchToolResult, handleHistoryScroll,
    loadOlderHistoryRef, historyPullGestureRef, isLoadingOlderHistory, olderHistoryError,
    loadOlderHistory, loadNewerHistory, showInitialHistoryLoading, loadToolResult, loadCodexExecutionTrace,
    followRestoredTrace, queryIndex, activateQuery, activeQueryMessageId, loadingQueryMessageId,
    hasLatestHistoryUpdates, isLoadingNewerHistory, isReturningLatestHistory, showJumpToBottom,
    scrollToLatestMessages,
    sync: {
      historyWindowModeRef, isInitialHistoryLoading, sessionLoadGenerationRef, historyPrefetchRef,
      historyCursorRef, anchoredNewerCursorRef, queryIndexRef, setHasLatestHistoryUpdates,
      setIsInitialHistoryLoading, setShowInitialHistoryLoading, historySessionIdRef,
      anchorRequestGenerationRef, initialHistoryLoadingSessionRef, historyRequestsRef,
      consumedNavigationHistoryRef, historyAgentType, syncToolResultScope, nextAutoScrollRef,
      hydrateActiveCodexRun, prefetchOlderHistory, loadSessionQueryIndex, codexTraceLoadsRef,
      messagesScrollRef, resetHistoryWindow,
    },
  };
}

function scrollMessageToCenter(
  container: HTMLElement,
  target: HTMLElement,
  behavior: ScrollBehavior = "auto",
): void {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const top = container.scrollTop
    + targetRect.top
    - containerRect.top
    - Math.max(0, (container.clientHeight - targetRect.height) / 2);
  const reduced = reducedMotion();
  container.scrollTo({ top: Math.max(0, top), behavior: reduced ? "auto" : behavior });
  if (!reduced) {
    target.animate?.([
      { backgroundColor: "color-mix(in srgb, var(--accent) 14%, transparent)" },
      { backgroundColor: "transparent" },
    ], { duration: 650, easing: "ease-out" });
  }
}
