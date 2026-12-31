import type { HistorySession, useHistoryWindow } from "./use-history-window";
import { normalizePermissionMode } from "../composer/session-permissions";
import { isPageActive } from "../connection/page-activity";
import { useCallback, useEffect, useRef, useState } from "react";
import { type AgentEvent } from "@agent/core";
import { latestSessionRunError } from "../session-execution/session-run-error";
import { findLatestContextUsage, reduceNativeSubagentActivities } from "../../stores/agentStore";
import {
  loadProgressiveSessionHistoryPage, SESSION_HISTORY_PAGE_SIZE, LATEST_SESSION_HISTORY_PAGE_SIZE,
  restoreSessionHistoryPage, restoreLatestSessionHistoryWindow, shouldDeferLiveHistoryRefresh,
  type SessionHistoryDetail, type SessionHistorySeed,
} from "./session-history";
import { refreshSessionHistoryWhenReady, startSessionHistoryPolling } from "./session-history-polling";
import { describeSessionLoadError, loadSessionWithRetry } from "./session-load-recovery";
import { projectSessionGoals, reconcileDurableQueuedMessages } from "../chat/queued-message-order";
import { reduceRuntimeProgressEvents } from "../session-execution/native-runtime-progress";
import { historyThreadRedirect } from "../sessions/engine-thread-index";
import {
  isActiveNativeSession, type NativeSessionViewState, shouldFollowNativeHistory,
  shouldPollNativeHistoryFallback, prefersNativeHistoryPolling, shouldRestoreCustomerAgentRun,
  shouldRestoreLocalNativeRun,
} from "../sessions/native-session-view-state";
import { shouldSkipVoiceSessionReload } from "../voice/voice-command";
import { areToolCallsComplete } from "../messages/tool-call-status";
import type { AgentType, SessionGoalState, ToolPermissionMode, UnifiedSessionSummary } from "../../../contracts/agent-api";

// Live events remain immediate; full-turn snapshots only repair missed events.
const CODEX_TRACE_REFRESH_MIN_INTERVAL_MS = 5_000;

interface HistorySyncOptions extends HistorySession {
  historySync: ReturnType<typeof useHistoryWindow>["sync"];
  initialSessionHistory?: SessionHistorySeed;
  activeAgentType: AgentType;
  serverConversation: boolean;
  pageActive: boolean;
  pollDeepSeekOccupancy: boolean;
  sessionReloadGeneration: number;
  runningSessionId: string | null;
  runningSessionRef: React.MutableRefObject<string | null>;
  sessionIdRef: React.MutableRefObject<string | null>;
  managedRunSessionsRef: React.MutableRefObject<Set<string>>;
  onSessionNotFoundRef: React.MutableRefObject<((sessionId: string) => void) | undefined>;
  selectSessionRef: React.MutableRefObject<((id: string, summary: UnifiedSessionSummary) => void) | undefined>;
  setSettledSessionHistory(history: { sessionId: string; seed?: SessionHistorySeed }): void;
  setError(error: string | null): void;
  setRestoredRunError(error: { sessionId: string; message: string } | null): void;
  setSessionLoadError(error: string | null): void;
  setDirectCompatibilitySessionId(sessionId: string | null): void;
  setCompatibilityFailure(message: string | null): void;
  setPermissionMode(mode: ToolPermissionMode): void;
  setNativePermissions(permissions: UnifiedSessionSummary["nativePermissions"]): void;
  setEngineRecovery(value: {
    viewedSessionId: string; recovery: NonNullable<SessionHistoryDetail["engineSwitchRecovery"]>;
  } | null): void;
  observeNativeRun(id: string, detail: NativeSessionViewState | null | undefined): void;
  restoreSessionPlan(id: string, detail: SessionHistoryDetail | null): void;
  setGoalState(state: SessionGoalState): void;
  updateAgentActivity(next: "idle" | "thinking" | "tools"): void;
}

/** Initial selection and background reconciliation share the same request generation. */
export function useSessionHistorySync({
  conversationApi, agentStore, selectedSessionId, selectedSessionIdRef, sessionSummary,
  viewSessionId, isWorkspaceWelcome, runningSessionRef, sessionIdRef, setSettledSessionHistory,
  initialSessionHistory, setError, setRestoredRunError, setSessionLoadError,
  setDirectCompatibilitySessionId, setCompatibilityFailure, setPermissionMode,
  onSessionNotFoundRef, selectSessionRef, setEngineRecovery, observeNativeRun, restoreSessionPlan,
  setNativePermissions, managedRunSessionsRef, updateAgentActivity, activeAgentType,
  sessionReloadGeneration, serverConversation, setGoalState, runningSessionId, pageActive,
  pollDeepSeekOccupancy, historySync,
}: HistorySyncOptions) {
  const {
    getMessagesForSession, getSessionHistoryWindow, setMessages, setSessionId, setRuntimeProgress,
    setNativeSubagentActivities, setRunningSession, setContextUsage,
  } = agentStore.getState();
  const {
    historyWindowModeRef, isInitialHistoryLoading, sessionLoadGenerationRef, historyPrefetchRef,
    historyCursorRef, anchoredNewerCursorRef, queryIndexRef, setHasLatestHistoryUpdates,
    setIsInitialHistoryLoading, setShowInitialHistoryLoading, historySessionIdRef,
    anchorRequestGenerationRef, initialHistoryLoadingSessionRef, historyRequestsRef,
    consumedNavigationHistoryRef, historyAgentType, syncToolResultScope, nextAutoScrollRef,
    hydrateActiveCodexRun, prefetchOlderHistory, loadSessionQueryIndex, codexTraceLoadsRef,
    messagesScrollRef, resetHistoryWindow,
  } = historySync;
  const [codexTraceRefreshSignal, setCodexTraceRefreshSignal] = useState(0);

  const historyRefreshSessionRef = useRef<string | null>(null);
  const historyRefreshInFlightRef = useRef(false);
  const historyRefreshPendingRef = useRef(false);
  const historyFollowStateRef = useRef<{ sessionId: string | null; suspended: boolean } | null>(null);
  const codexTraceRefreshTimerRef = useRef<number | null>(null);
  const codexTraceRefreshSessionRef = useRef<string | null>(null);
  const codexTraceLastRefreshAtRef = useRef(0);

  useEffect(() => {
    const loadGeneration = ++sessionLoadGenerationRef.current;
    const loadController = new AbortController();
    const targetSid = selectedSessionId;
    const isCurrentLoad = () => (
      sessionLoadGenerationRef.current === loadGeneration
      && selectedSessionIdRef.current === targetSid
    );

    const loadSelectedSession = async () => {
      const agentApi = conversationApi;
      if (!agentApi) return;
      // Capture at call time — used to detect stale responses from fast session switching.
      if (shouldSkipVoiceSessionReload(runningSessionRef.current, sessionIdRef.current, targetSid, !isWorkspaceWelcome && viewSessionId !== null)) {
        if (targetSid && isCurrentLoad()) setSettledSessionHistory({ sessionId: targetSid, seed: initialSessionHistory });
        return;
      }
      setError(null);
      setRestoredRunError(null);
      setSessionLoadError(null);
      setDirectCompatibilitySessionId(null);
      setCompatibilityFailure(null);
      if (!targetSid) {
        if (!isCurrentLoad()) return;
        resetHistoryWindow(null);
        setIsInitialHistoryLoading(false);
        setShowInitialHistoryLoading(false);
        sessionIdRef.current = null;
        setSessionId("");
        setPermissionMode("full-access");
        return;
      }
      // Don't reload from DB while agent is streaming FOR THIS SESSION — messages are in-memory.
      // But only skip if the store already has this session loaded; if the user navigated away
      // and back, sessionId won't match and we must reload.

      resetHistoryWindow(targetSid);
      setIsInitialHistoryLoading(true);
      setShowInitialHistoryLoading(true);
      sessionIdRef.current = targetSid;
      setSessionId(targetSid);
      const cachedMessages = getMessagesForSession(targetSid);
      setMessages(cachedMessages, targetSid);
      initialHistoryLoadingSessionRef.current = targetSid;
      try {
        await loadSessionWithRetry(async () => {
          if (!isCurrentLoad()) throw new DOMException("Session selection changed", "AbortError");
          const isCurrentSnapshot = historyRequestsRef.current.capture(targetSid);
          const seed = initialSessionHistory?.sessionId === targetSid
            && consumedNavigationHistoryRef.current !== initialSessionHistory
            ? initialSessionHistory : undefined;
          await loadProgressiveSessionHistoryPage(
            { getSession: (id, query) => agentApi.getSession(id, query, { signal: loadController.signal }) },
            targetSid,
            historyAgentType(targetSid),
            {
              limit: LATEST_SESSION_HISTORY_PAGE_SIZE,
            },
            (detail, phase) => {
              if (!isCurrentLoad() || !isCurrentSnapshot()) return;
              if (detail === null && onSessionNotFoundRef.current) {
                onSessionNotFoundRef.current(targetSid);
                return;
              }
              const redirect = historyThreadRedirect(detail, targetSid);
              if (redirect) { selectSessionRef.current?.(redirect.id, redirect); return; }
              const recovery = detail?.engineSwitchRecovery;
              setEngineRecovery(recovery ? { viewedSessionId: targetSid, recovery } : null);
              if (!recovery) observeNativeRun(targetSid, detail);
              const permissionDetail = detail as (SessionHistoryDetail & {
                permissionMode?: unknown;
                nativePermissions?: UnifiedSessionSummary["nativePermissions"];
                metadata?: Record<string, unknown>;
              }) | null;
              const restoredContextUsage = findLatestContextUsage(detail?.events ?? []);
              const restoredRuntimeProgress = reduceRuntimeProgressEvents((detail?.events ?? []) as AgentEvent[]);
              const restoredNativeSubagents = reduceNativeSubagentActivities((detail?.events ?? []) as AgentEvent[]);
              const restored = restoreSessionHistoryPage(detail);
              restoreSessionPlan(targetSid, detail);
              syncToolResultScope(targetSid, detail?.history?.revision);
              if (sessionSummary?.compatibility) setDirectCompatibilitySessionId(targetSid);
              setPermissionMode(normalizePermissionMode(
                permissionDetail?.permissionMode ?? permissionDetail?.metadata?.permissionMode,
              ));
              setNativePermissions(permissionDetail?.nativePermissions);
              anchoredNewerCursorRef.current = null;
              const liveMessages = getMessagesForSession(targetSid);
              const restoredWindow = restoreLatestSessionHistoryWindow(
                liveMessages,
                restored,
                phase,
                detail?.history,
                getSessionHistoryWindow(targetSid),
              );
              const nextMessages = detail?.goalState
                ? reconcileDurableQueuedMessages(restoredWindow.messages, detail.goalState)
                : restoredWindow.messages;
              historyCursorRef.current = restoredWindow.window.olderCursor;
              nextAutoScrollRef.current = "instant";
              setMessages(nextMessages, targetSid, restoredWindow.window);
              hydrateActiveCodexRun(targetSid, detail);
              // The latest running trace owns foreground hydration. Its
              // completion triggers the existing older-page prefetch.
              // Completed conversations can prefetch immediately.
              if (!(detail?.agentType === "codex" && detail.history?.delivery === "core" && isActiveNativeSession(detail))) {
                prefetchOlderHistory(targetSid, restoredWindow.window.olderCursor);
              }
              setRuntimeProgress(restoredRuntimeProgress, targetSid);
              setNativeSubagentActivities(restoredNativeSubagents, targetSid);
              // Broker snapshots track native runs independently of this pane's own submissions.
              if ((detail?.snapshotRunStatus === undefined && shouldRestoreLocalNativeRun(detail)) || shouldRestoreCustomerAgentRun(detail)) {
                runningSessionRef.current = targetSid;
                setRunningSession(targetSid);
              } else if (runningSessionRef.current === targetSid && !managedRunSessionsRef.current.has(targetSid)) {
                runningSessionRef.current = null;
                setRunningSession(null);
              }
              const restoredError = latestSessionRunError(detail);
              setRestoredRunError(restoredError ? { sessionId: targetSid, message: restoredError } : null);
              if (restoredContextUsage) setContextUsage(restoredContextUsage, targetSid);

              const lastMsg = nextMessages[nextMessages.length - 1];
              if (lastMsg?.role === "assistant" && lastMsg.toolCalls?.length) {
                updateAgentActivity(areToolCallsComplete(lastMsg.toolCalls) ? "thinking" : "tools");
              } else {
                updateAgentActivity(detail?.agentType !== "customer-agent" && detail?.status === "running"
                  ? "thinking"
                  : "idle");
              }
              setIsInitialHistoryLoading(false);
              setShowInitialHistoryLoading(false);
            },
            () => isCurrentLoad() && isCurrentSnapshot(),
            seed ? async () => {
              consumedNavigationHistoryRef.current = seed;
              return seed.detail;
            } : undefined,
            getSessionHistoryWindow(targetSid)?.kind === "anchored" ? [] : getMessagesForSession(targetSid),
          );
          return true;
        });
      } catch (error) {
        if (!isCurrentLoad()) return;
        console.error("[chat] failed to restore session", { sessionId: targetSid, error });
        const reason = describeSessionLoadError(error);
        setSessionLoadError(reason);
        if (sessionSummary?.compatibility) setCompatibilityFailure(reason);
      } finally {
        if (isCurrentLoad()) {
          initialHistoryLoadingSessionRef.current = null;
          setIsInitialHistoryLoading(false);
          setShowInitialHistoryLoading(false);
          setSettledSessionHistory({ sessionId: targetSid, seed: initialSessionHistory });
        }
      }
    };

    void loadSelectedSession();
    return () => {
      if (sessionLoadGenerationRef.current === loadGeneration) {
        sessionLoadGenerationRef.current += 1;
        initialHistoryLoadingSessionRef.current = null;
      }
      loadController.abort();
      historyPrefetchRef.current?.invalidate();
    };
  }, [activeAgentType, getMessagesForSession, getSessionHistoryWindow, historyAgentType, hydrateActiveCodexRun, initialSessionHistory, isWorkspaceWelcome, observeNativeRun, prefetchOlderHistory, selectedSessionId, sessionReloadGeneration, setContextUsage, resetHistoryWindow, setMessages, setSessionId, syncToolResultScope, updateAgentActivity]);

  const scheduleCodexTraceRefresh = useCallback((targetSid: string) => {
    if (!isPageActive()) return;
    if (codexTraceRefreshSessionRef.current !== targetSid) {
      if (codexTraceRefreshTimerRef.current !== null) {
        window.clearTimeout(codexTraceRefreshTimerRef.current);
      }
      codexTraceRefreshSessionRef.current = targetSid;
      codexTraceRefreshTimerRef.current = null;
      codexTraceLastRefreshAtRef.current = 0;
    }
    if (codexTraceRefreshTimerRef.current !== null) return;
    const delay = Math.max(
      0,
      CODEX_TRACE_REFRESH_MIN_INTERVAL_MS - (Date.now() - codexTraceLastRefreshAtRef.current),
    );
    codexTraceRefreshTimerRef.current = window.setTimeout(() => {
      codexTraceRefreshTimerRef.current = null;
      codexTraceLastRefreshAtRef.current = Date.now();
      if (isPageActive() && selectedSessionIdRef.current === targetSid) {
        setCodexTraceRefreshSignal((signal) => signal + 1);
      }
    }, delay);
  }, []);

  useEffect(() => {
    const targetSid = selectedSessionId;
    if (!targetSid || isInitialHistoryLoading || !conversationApi?.getSessionQueryIndex) return;
    let cancelled = false;
    const run = () => {
      const load = () => {
        if (!cancelled && selectedSessionIdRef.current === targetSid) void loadSessionQueryIndex(targetSid);
      };
      const pendingTraces = [...codexTraceLoadsRef.current.values()];
      if (pendingTraces.length) void Promise.allSettled(pendingTraces).then(load);
      else load();
    };
    const host: {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    } = window;
    const handle = host.requestIdleCallback
      ? host.requestIdleCallback(run, { timeout: 1_000 })
      : window.setTimeout(run, 0);
    return () => {
      cancelled = true;
      if (host.cancelIdleCallback && host.requestIdleCallback) host.cancelIdleCallback(handle);
      else window.clearTimeout(handle);
    };
  }, [isInitialHistoryLoading, loadSessionQueryIndex, selectedSessionId, sessionReloadGeneration]);

  const hydrateActiveCodexRunFromSnapshot = useCallback(async (targetSid: string) => {
    const agentApi = conversationApi;
    if (!agentApi || selectedSessionIdRef.current !== targetSid) return;
    try {
      const detail = await agentApi.getSession(targetSid, { view: "core", limit: 1 }) as SessionHistoryDetail | null;
      if (selectedSessionIdRef.current !== targetSid || detail?.history?.delivery !== "core") return;
      if (!detail.engineSwitchRecovery) observeNativeRun(targetSid, detail);
      hydrateActiveCodexRun(targetSid, detail);
      scheduleCodexTraceRefresh(targetSid);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      console.warn("[chat] failed to inspect active Codex snapshot", { sessionId: targetSid, error });
    }
  }, [hydrateActiveCodexRun, observeNativeRun, scheduleCodexTraceRefresh]);

  const refreshLatestHistory = useCallback(async (targetSid: string) => {
    if (!conversationApi || !isPageActive()) return;
    const deferLiveHistory = () => shouldDeferLiveHistoryRefresh(
      historyAgentType(targetSid), targetSid, agentStore.getState().runningSessionId,
      managedRunSessionsRef.current.has(targetSid),
    );
    if (deferLiveHistory() && historyAgentType(targetSid) !== "codex") return;
    if (!deferLiveHistory() && historyWindowModeRef.current === "anchored") {
      setHasLatestHistoryUpdates(true);
      return;
    }
    if (historyRefreshSessionRef.current !== targetSid) {
      historyRefreshSessionRef.current = targetSid;
      historyRefreshInFlightRef.current = false;
      historyRefreshPendingRef.current = false;
    }
    if (historyRefreshInFlightRef.current) {
      historyRefreshPendingRef.current = true;
      return;
    }

    const loadGeneration = sessionLoadGenerationRef.current;
    const windowGeneration = anchorRequestGenerationRef.current;
    historyRefreshInFlightRef.current = true;
    try {
      do {
        historyRefreshPendingRef.current = false;
        // Locally managed Codex turns still inspect native history, but share
        // the same single-flight refresh as ordinary history requests.
        if (deferLiveHistory()) {
          if (historyAgentType(targetSid) === "codex") await hydrateActiveCodexRunFromSnapshot(targetSid);
          continue;
        }
        if (historyWindowModeRef.current === "anchored") {
          setHasLatestHistoryUpdates(true);
          break;
        }
        const isCurrentSnapshot = historyRequestsRef.current.capture(targetSid);
        // The queue may finish before the stream reconnects. A latest-turn
        // page alone would skip the reply just before the queued input.
        const agentType = historyAgentType(targetSid);
        const catchUpQueue = agentType === "customer-agent"
          && getMessagesForSession(targetSid).some(message => message.isQueued);
        // A server-managed queued run can already be admitted by the time
        // the completed run's refresh arrives, even without a local queue row.
        const latestPageSize = serverConversation && agentType === "customer-agent"
          ? LATEST_SESSION_HISTORY_PAGE_SIZE + 1
          : LATEST_SESSION_HISTORY_PAGE_SIZE;
        await loadProgressiveSessionHistoryPage(
          conversationApi,
          targetSid,
          agentType,
          {
            limit: catchUpQueue ? SESSION_HISTORY_PAGE_SIZE : latestPageSize,
          },
          (detail, phase) => {
            if (!isCurrentSnapshot()) return;
            if (deferLiveHistory()) {
              if (historyAgentType(targetSid) === "codex" && detail?.history?.delivery === "core") {
                if (!detail.engineSwitchRecovery) observeNativeRun(targetSid, detail);
                hydrateActiveCodexRun(targetSid, detail);
                scheduleCodexTraceRefresh(targetSid);
              }
              return;
            }
            const recovery = detail?.engineSwitchRecovery;
            setEngineRecovery(recovery ? { viewedSessionId: targetSid, recovery } : null);
            if (!recovery) observeNativeRun(targetSid, detail);
            const refreshed = restoreSessionHistoryPage(detail);
            restoreSessionPlan(targetSid, detail);
            const current = getMessagesForSession(targetSid);
            const restoredWindow = restoreLatestSessionHistoryWindow(
              current,
              refreshed,
              phase,
              detail?.history,
              getSessionHistoryWindow(targetSid),
            );
            const merged = detail?.goalState
              ? reconcileDurableQueuedMessages(restoredWindow.messages, detail.goalState)
              : restoredWindow.messages;
            const container = messagesScrollRef.current;
            const isNearBottom = !container
              || container.scrollHeight - container.scrollTop - container.clientHeight < 80;
            nextAutoScrollRef.current = isNearBottom ? null : "skip";
            setMessages(merged, targetSid, restoredWindow.window);
            hydrateActiveCodexRun(targetSid, detail);
            if (detail?.history?.delivery === "core" && historyAgentType(targetSid) === "codex") {
              scheduleCodexTraceRefresh(targetSid);
            }
            syncToolResultScope(targetSid, detail?.history?.revision);
            setNativePermissions(detail?.nativePermissions);
            if (detail?.goalState) setGoalState(projectSessionGoals(detail.goalState) as SessionGoalState);

            if (historyCursorRef.current !== restoredWindow.window.olderCursor) {
              historyPrefetchRef.current?.invalidate();
              historyCursorRef.current = restoredWindow.window.olderCursor;
              prefetchOlderHistory(targetSid, restoredWindow.window.olderCursor);
            }
            if (
              detail?.history?.revision
              && detail.history.revision !== queryIndexRef.current?.revision
            ) {
              void loadSessionQueryIndex(targetSid);
            }
            const restoredContextUsage = findLatestContextUsage(detail?.events ?? []);
            setRuntimeProgress(reduceRuntimeProgressEvents((detail?.events ?? []) as AgentEvent[]), targetSid);
            setNativeSubagentActivities(
              reduceNativeSubagentActivities((detail?.events ?? []) as AgentEvent[]),
              targetSid,
            );
            if (restoredContextUsage) setContextUsage(restoredContextUsage, targetSid);

            if (runningSessionRef.current !== targetSid) {
              const restoredError = latestSessionRunError(detail);
              setRestoredRunError(restoredError ? { sessionId: targetSid, message: restoredError } : null);
            }

            const lastMessage = merged[merged.length - 1];
            if (lastMessage?.role === "assistant" && lastMessage.toolCalls?.length) {
              updateAgentActivity(areToolCallsComplete(lastMessage.toolCalls) ? "thinking" : "tools");
            } else {
              updateAgentActivity(isActiveNativeSession(detail) ? "thinking" : "idle");
            }
          },
          () => (
            selectedSessionIdRef.current === targetSid
            && historySessionIdRef.current === targetSid
            && sessionLoadGenerationRef.current === loadGeneration
            && anchorRequestGenerationRef.current === windowGeneration
            && historyWindowModeRef.current === "latest"
            && isCurrentSnapshot()
          ),
          undefined,
          getMessagesForSession(targetSid),
        );
      } while (historyRefreshPendingRef.current && historyRefreshSessionRef.current === targetSid
        && selectedSessionIdRef.current === targetSid && sessionLoadGenerationRef.current === loadGeneration);
    } catch (refreshError) {
      console.error("[chat] failed to refresh native session history", {
        sessionId: targetSid,
        error: refreshError,
      });
    } finally {
      if (historyRefreshSessionRef.current === targetSid) {
        historyRefreshInFlightRef.current = false;
      }
    }
  }, [getMessagesForSession, getSessionHistoryWindow, historyAgentType, hydrateActiveCodexRun, hydrateActiveCodexRunFromSnapshot, loadSessionQueryIndex, observeNativeRun, prefetchOlderHistory, scheduleCodexTraceRefresh, serverConversation, setContextUsage, setMessages, syncToolResultScope, updateAgentActivity]);

  useEffect(() => {
    const targetSid = selectedSessionId;
    const resumed = historyFollowStateRef.current?.sessionId === targetSid
      && historyFollowStateRef.current.suspended;
    const cloudHistoryPausedForRun = serverConversation && sessionSummary?.agentType === "customer-agent"
      && targetSid === runningSessionId;
    historyFollowStateRef.current = { sessionId: targetSid, suspended: !pageActive || cloudHistoryPausedForRun };
    const shouldFollow = sessionSummary?.agentType === "deepseek-harness"
      || shouldFollowNativeHistory(sessionSummary, targetSid, runningSessionId)
      || (sessionSummary?.agentType === "customer-agent" && targetSid !== runningSessionId);
    const observerAvailable = conversationApi?.sessionHistoryObservationMode !== "polling"
      && typeof conversationApi?.observeSession === "function";
    const shouldPollFallback = shouldPollNativeHistoryFallback(sessionSummary, observerAvailable);
    if (!pageActive || !targetSid || !shouldFollow || !conversationApi) return;

    let stopObserver: (() => void) | null = null;
    let stopPolling: (() => void) | null = null;
    let stopResumeRefresh: (() => void) | null = null;
    let disposed = false;

    const refresh = () => {
      if (!disposed && isPageActive()) {
        void refreshLatestHistory(targetSid);
      }
    };
    const stopTransport = () => {
      stopObserver?.();
      stopObserver = null;
      stopPolling?.();
      stopPolling = null;
    };
    const startPolling = () => {
      if (disposed || stopPolling !== null || !isPageActive()) return;
      stopPolling = startSessionHistoryPolling(refresh,
        () => initialHistoryLoadingSessionRef.current !== targetSid);
    };
    const startTransport = () => {
      if (disposed || !isPageActive()) return;
      if (pollDeepSeekOccupancy || prefersNativeHistoryPolling(sessionSummary) || !observerAvailable) {
        if (shouldPollFallback) startPolling();
        return;
      }
      try {
        stopObserver = conversationApi.observeSession!(targetSid, refresh, () => {
          stopObserver = null;
          startPolling();
        });
      } catch {
        startPolling();
      }
    };
    startTransport();
    if (resumed) {
      stopResumeRefresh = refreshSessionHistoryWhenReady(refresh,
        () => initialHistoryLoadingSessionRef.current !== targetSid);
    }
    return () => {
      disposed = true;
      stopResumeRefresh?.();
      stopTransport();
      if (historyRefreshSessionRef.current === targetSid) {
        historyRefreshSessionRef.current = null;
        historyRefreshPendingRef.current = false;
      }
      if (codexTraceRefreshSessionRef.current === targetSid) {
        if (codexTraceRefreshTimerRef.current !== null) {
          window.clearTimeout(codexTraceRefreshTimerRef.current);
        }
        codexTraceRefreshSessionRef.current = null;
        codexTraceRefreshTimerRef.current = null;
        codexTraceLastRefreshAtRef.current = 0;
      }
    };
  }, [
    pageActive,
    pollDeepSeekOccupancy,
    refreshLatestHistory,
    selectedSessionId,
    runningSessionId,
    serverConversation,
    sessionSummary?.agentType,
    sessionSummary?.occupancy,
    sessionSummary?.status,
  ]);

  return { refreshLatestHistory, codexTraceRefreshSignal };
}
