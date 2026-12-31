import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  NativeSubagentActivity,
  RuntimeProgress,
  SessionToolResultBody,
  SessionToolResultRef,
} from "@agent/core";
import { CircleAlert, LoaderCircle, Workflow } from "lucide-react";
import type { ChatMessage } from "../../stores/agentStore";
import type { ExecutionBoundary } from "../../lib/session-execution/session-execution-trace";
import { executionActivityRows } from "../../lib/session-execution/execution-activity-blocks";
import { CONTEXT_COMPACTION_PROGRESS_ID } from "../../lib/session-execution/native-runtime-progress";
import {
  applyCodexExecutionToolResult,
  CODEX_NOTICE_PREFIX,
  codexExecutionSegmentMessages,
  mergeCodexExecutionMessages,
} from "../../lib/session-execution/codex-execution-trace";
import ExecutionTrace, { ExecutionActivityPlaceholder, ExecutionTraceContent, useExecutionTraceDisclosure } from "./ExecutionTrace";
import { BotCompactions } from "../agents/BotRunFeedback";
import type { SessionExecutionMessage } from "../../lib/session-execution/session-execution-trace";

type NoticeNodes = ReadonlyMap<string, ReactNode>;

/** A notice keeps the normal chat bubble, actions and original transcript index.
 * Only hand it to a trace that has actually reported its native position. */
export function renderWithCodexNotices(
  messages: readonly SessionExecutionMessage[],
  inline: boolean,
  render: (message: SessionExecutionMessage, index: number, notices?: NoticeNodes) => ReactNode,
): ReactNode[] {
  const owners = new Map<string, number>();
  if (inline) messages.forEach(({ executionTrace }, index) => {
    if (!executionTrace) return;
    for (const key of executionTrace.historyItemKeys ?? []) {
      if (key.startsWith(CODEX_NOTICE_PREFIX)) owners.set(key, index);
    }
    for (const row of executionTrace.liveMessages ?? []) {
      if (row.id.startsWith(CODEX_NOTICE_PREFIX) && !owners.has(row.id)) owners.set(row.id, index);
    }
  });
  if (!owners.size) return messages.map((message, index) => render(message, index));
  const byTrace = new Map<number, Map<string, ReactNode>>();
  const moved = new Set<number>();
  messages.forEach((message, index) => {
    if (message.role !== "assistant" || message.presentation?.agentMessagePhase || message.presentation?.forkPoint) return;
    const key = CODEX_NOTICE_PREFIX + message.id;
    const owner = owners.get(key);
    if (owner === undefined) return;
    const notices = byTrace.get(owner) ?? new Map<string, ReactNode>();
    notices.set(key, render(message, index));
    byTrace.set(owner, notices);
    moved.add(index);
  });
  return messages.map((message, index) => moved.has(index) ? null : render(message, index, byTrace.get(index)));
}

interface CodexExecutionTraceProps {
  notices?: NoticeNodes;
  botView?: "chat" | "execution";
  trace: NonNullable<ChatMessage["executionTrace"]>;
  loadTrace: (trace: NonNullable<ChatMessage["executionTrace"]>) => Promise<ChatMessage[] | null>;
  loadToolResult: (ref: SessionToolResultRef) => Promise<SessionToolResultBody>;
  renderContent: (text: string) => ReactNode;
  runtimeProgress: RuntimeProgress[];
  nativeSubagents: Record<string, NativeSubagentActivity>;
  onSelectSession?: (sessionId: string) => void;
  workspacePath?: string | null;
  onOpenArtifact?: (path: string) => void;
  refreshSignal?: number;
  onActiveTraceLoaded?: () => void;
  autoLoad?: boolean;
  isRunning?: boolean;
  active?: boolean;
  expandWhileRunning?: boolean;
  durationMs?: number;
  runStartedAt?: number;
  boundary?: ExecutionBoundary;
}

export default function CodexExecutionTrace({
  notices,
  botView,
  trace,
  loadTrace,
  loadToolResult,
  renderContent,
  runtimeProgress,
  nativeSubagents,
  onSelectSession,
  workspacePath,
  onOpenArtifact,
  refreshSignal = 0,
  onActiveTraceLoaded,
  autoLoad = false,
  isRunning = false,
  active = isRunning,
  expandWhileRunning,
  durationMs,
  runStartedAt,
  boundary,
}: CodexExecutionTraceProps) {
  const segmentIndex = trace.segmentIndex ?? 0;
  const scope = `${trace.turnId}:${segmentIndex}`;
  const scopeRef = useRef(scope);
  const revisionRef = useRef(trace.revision);
  const liveScopeRef = useRef<string | null>(trace.revision.startsWith("live:") ? scope : null);
  const handledRefreshSignalRef = useRef(refreshSignal);
  const autoLoadAttemptRef = useRef<string | null>(null);
  const pendingRef = useRef<Promise<ChatMessage[] | null> | null>(null);
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [loadedRevision, setLoadedRevision] = useState<string | null>(null);
  const [loadedToolResults, setLoadedToolResults] = useState<Record<string, SessionToolResultBody>>({});
  const [error, setError] = useState<string | null>(null);
  const { expanded, setExpanded } = useExecutionTraceDisclosure(scope, isRunning, expandWhileRunning);

  // A restored turn can fill the transcript after the parent has already
  // positioned the core messages. Notify it once the extra rows are mounted.
  const hasHistory = messages !== null;
  useEffect(() => {
    if (hasHistory && autoLoad && isRunning && expanded) onActiveTraceLoaded?.();
  }, [hasHistory, autoLoad, isRunning, expanded, onActiveTraceLoaded]);

  useEffect(() => {
    scopeRef.current = scope;
    pendingRef.current = null;
    setLoading(false);
    setMessages(null);
    setLoadedRevision(null);
    setLoadedToolResults({});
    setError(null);
    handledRefreshSignalRef.current = refreshSignal;
    autoLoadAttemptRef.current = null;
  }, [scope]);

  useEffect(() => {
    revisionRef.current = trace.revision;
    autoLoadAttemptRef.current = null;
    pendingRef.current = null;
    setLoading(false);
    setError(null);
    setMessages((current) => current?.map((message) => ({
      ...message,
      toolCalls: message.toolCalls?.map((toolCall) => toolCall.resultRef
        ? { ...toolCall, resultRef: { ...toolCall.resultRef, revision: trace.revision } }
        : toolCall),
    })) ?? null);
  }, [trace.revision]);

  useEffect(() => {
    if (trace.revision.startsWith("live:")) liveScopeRef.current = scope;
  }, [scope, trace.revision]);

  // A resumed stream starts at the run's beginning. Wait for native ownership
  // before showing replayed items beneath a later input in the same turn.
  const liveMessages = messages === null && segmentIndex > 0
    && trace.historyItemKeys === undefined && !trace.revision.startsWith("live:")
    ? [] : trace.liveMessages ?? [];
  const persistedMessages = useMemo(
    () => codexExecutionSegmentMessages(messages ?? [], segmentIndex),
    [messages, segmentIndex],
  );
  const mergedMessages = useMemo(() => Object.entries(loadedToolResults).reduce(
    (current, [itemId, body]) => applyCodexExecutionToolResult(current, itemId, body.content, body.isError),
    mergeCodexExecutionMessages(persistedMessages, liveMessages),
  ), [liveMessages, loadedToolResults, persistedMessages]);
  // Native history and live replay may describe the same checkpoint.
  const displayMessages = useMemo(() => botView
    ? mergedMessages.filter(message => !message.isCompactionSummary)
    : mergedMessages, [botView, mergedMessages]);
  const checkpoints = useMemo(() => {
    if (botView !== "execution") return 0;
    const ids = new Set(trace.historyItemKeys?.filter(key => key.startsWith(`${CONTEXT_COMPACTION_PROGRESS_ID}:`)));
    for (const message of mergedMessages) if (message.isCompactionSummary) ids.add(message.id);
    return ids.size;
  }, [botView, trace.historyItemKeys, mergedMessages]);
  const hasActivity = useMemo(() => executionActivityRows(displayMessages).length > 0, [displayMessages]);
  const hasMessages = messages !== null || liveMessages.length > 0;
  const needsHistory = expanded && (autoLoad || !isRunning)
    && (messages === null || (!isRunning && loadedRevision !== trace.revision))
    && !trace.revision.startsWith("live:");

  const ensureLoaded = useCallback(async (force = false) => {
    if (!force && messages) return messages;
    if (!force && liveMessages.length > 0) return liveMessages;
    if (pendingRef.current) return pendingRef.current;
    const requestedScope = scope;
    const requestedRevision = trace.revision;
    setLoading(true);
    setError(null);
    const pending = loadTrace(trace);
    pendingRef.current = pending;
    try {
      const loaded = await pending;
      if (scopeRef.current === requestedScope && revisionRef.current === requestedRevision) {
        // An unavailable trace is not an authoritative empty turn.
        setMessages(current => loaded ?? current ?? []);
        setLoadedRevision(requestedRevision);
      }
      return loaded;
    } catch (loadError) {
      if (scopeRef.current === requestedScope && revisionRef.current === requestedRevision) {
        setError(loadError instanceof Error ? loadError.message : "执行过程加载失败");
      }
      throw loadError;
    } finally {
      if (scopeRef.current === requestedScope && revisionRef.current === requestedRevision) {
        pendingRef.current = null;
        setLoading(false);
      }
    }
  }, [liveMessages, loadTrace, messages, scope, trace]);

  useEffect(() => {
    if (!needsHistory) return;
    const attempt = `${scope}:${trace.revision}`;
    if (autoLoadAttemptRef.current === attempt) return;
    autoLoadAttemptRef.current = attempt;
    void ensureLoaded(true).catch(() => undefined);
  }, [ensureLoaded, needsHistory, scope, trace.revision]);

  useEffect(() => {
    if (!expanded || error || (!hasMessages && !autoLoad) || refreshSignal === 0) return;
    if (handledRefreshSignalRef.current === refreshSignal) return;
    handledRefreshSignalRef.current = refreshSignal;
    void ensureLoaded(true).catch(() => undefined);
  }, [autoLoad, ensureLoaded, error, expanded, hasMessages, refreshSignal]);

  const loadLocalToolResult = useCallback(async (ref: SessionToolResultRef) => {
    const body = await loadToolResult(ref);
    if (scopeRef.current !== scope) return;
    // Keep on-demand bodies separate from native snapshots: a live segment may
    // not have loaded persisted history yet, and later snapshots stay lazy.
    setLoadedToolResults((current) => ({ ...current, [ref.itemId]: body }));
  }, [loadToolResult, scope]);

  const loadLabel = loading
    ? "正在加载执行过程"
    : error
      ? "重新加载执行过程"
      : "查看执行过程";

  // Unknown native history stays lazy; hide only a completed, known-empty trace.
  const hasUnloadedHistory = messages === null && !trace.revision.startsWith("live:")
    && (trace.historyItemKeys === undefined
      || trace.historyItemKeys.some((key) => key.startsWith("agent:") || key.startsWith("tool:")
        || (!botView && key.startsWith(`${CONTEXT_COMPACTION_PROGRESS_ID}:`))));
  const compactions = checkpoints ? <BotCompactions count={checkpoints} /> : null;
  // Once live execution or a restored snapshot is visible, subsequent native
  // reconciliation stays in the background, including a live turn's first revision.
  const loadingHistory = (needsHistory || loading) && !error && !hasMessages
    && !(isRunning && liveScopeRef.current === scope);
  // A collapsed or still loading trace must never hide the core notice.
  if (!isRunning && !hasActivity && !hasUnloadedHistory && !error) {
    return <>{compactions}{notices && [...notices.values()]}</>;
  }
  const outside = notices && [...notices].filter(([key]) =>
    !expanded || !displayMessages.some(row => row.id === key)).map(([, node]) => node);

  const execution = (
    <ExecutionTrace
      turnId={trace.turnId}
      nativeTurn
      segmentIndex={segmentIndex}
      boundary={boundary}
      isRunning={isRunning}
      durationMs={durationMs}
      runStartedAt={runStartedAt}
      summaryLabel={botView === "execution" ? "执行过程"
        : !isRunning && durationMs === undefined && !boundary && !hasActivity && hasUnloadedHistory
          ? "执行过程"
          : undefined}
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
    >
      {loadingHistory && (
        <div className="execution-trace__status" role="status" aria-live="polite" aria-busy="true">
          <span className="execution-trace__icon" aria-hidden="true">
            <LoaderCircle size={14} strokeWidth={2} />
          </span>
          <span className="execution-trace__label">正在加载执行过程</span>
        </div>
      )}
      {hasMessages ? (
        <ExecutionTraceContent
          messages={displayMessages}
          notices={notices}
          active={active && isRunning}
          renderContent={renderContent}
          runtimeProgress={runtimeProgress}
          nativeSubagents={nativeSubagents}
          onSelectSession={onSelectSession}
          workspacePath={workspacePath}
          onOpenArtifact={onOpenArtifact}
          onLoadResult={loadLocalToolResult}
        />
      ) : loadingHistory ? null : active && isRunning && !error ? (
        <ExecutionActivityPlaceholder />
      ) : (
        <button
          type="button"
          className="execution-trace__load"
          aria-busy={loading || undefined}
          disabled={loading}
          onClick={() => void ensureLoaded().catch(() => undefined)}
        >
          <span className="execution-trace__icon" aria-hidden="true">
            {loading
              ? <LoaderCircle size={14} strokeWidth={2} />
              : error
                ? <CircleAlert size={14} strokeWidth={2} />
                : <Workflow size={14} strokeWidth={1.8} />}
          </span>
          <span className="execution-trace__label">{loadLabel}</span>
          {error && <span className="execution-trace__error">加载失败</span>}
        </button>
      )}
    </ExecutionTrace>
  );
  return <>{execution}{compactions}{outside}</>;
}
