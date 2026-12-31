import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { NativeSubagentActivity, RuntimeProgress, SessionToolResultRef } from "@agent/core";
import { ChevronRight, MonitorCheck } from "lucide-react";
import type { ExecutionBoundary } from "../../lib/session-execution/session-execution-trace";
import type { ChatMessage } from "../../stores/agentStore";
import { executionActivityRows, latestExecutionSummary } from "../../lib/session-execution/execution-activity-blocks";
import { toolRuntimeProgress } from "../../lib/session-execution/native-runtime-progress";
import { formatSessionWorkDuration } from "../../lib/session-execution/session-execution-summary";
import { ToolCallActivity, type ToolCallGroupItem } from "../messages/ToolCallCard";
import CompactionBanner from "../chat/CompactionBanner";

export function useExecutionTraceDisclosure(scope: string, isRunning: boolean, expandWhileRunning = true) {
  const defaultExpanded = isRunning && expandWhileRunning;
  const [expanded, setExpanded] = useState(defaultExpanded);
  // Completion closes once; message refreshes preserve manual reopening.
  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded, isRunning, scope]);
  return { expanded, setExpanded };
}

interface ExecutionTraceProps {
  messageId?: string;
  sessionId?: string | null;
  turnId?: string;
  segmentIndex?: number;
  boundary?: ExecutionBoundary;
  nativeTurn?: boolean;
  isRunning: boolean;
  durationMs?: number;
  runStartedAt?: number;
  summaryLabel?: string;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}

const fallbackClocks = new Map<string, number>();

function readClock(key: string): number | undefined {
  if (fallbackClocks.has(key)) return fallbackClocks.get(key);
  try {
    const raw = window.sessionStorage.getItem(key);
    const value = Number(raw);
    if (raw && Number.isFinite(value) && value >= 0) return value;
  } catch { /* Storage is optional. */ }
}

function saveClock(key: string, value: number) {
  try {
    window.sessionStorage.setItem(key, String(value));
    fallbackClocks.delete(key);
  } catch {
    // Keep continuity across segments even if session storage is blocked or full.
    fallbackClocks.set(key, value);
    if (fallbackClocks.size > 256) fallbackClocks.delete(fallbackClocks.keys().next().value!);
  }
}

/** A turn shares one start time. Only a segment observed live can leave a split time. */
function WorkDuration({ scope, segmentIndex, running, boundary, durationMs, nativeTurn, runStartedAt }: {
  scope: string;
  segmentIndex: number;
  running: boolean;
  boundary?: ExecutionBoundary;
  nativeTurn?: boolean;
  durationMs?: number;
  runStartedAt?: number;
}) {
  const startKey = `agentroam.execution-clock:${scope}`;
  const splitKey = `agentroam.execution-split:${scope}:${segmentIndex}`;
  const startedAt = useRef<number>();
  const [elapsed, setElapsed] = useState<number | undefined>(() => {
    if (!running) return boundary ? readClock(splitKey) : undefined;
    const now = Date.now();
    const saved = validClockStart(runStartedAt, now) ?? readClock(startKey);
    return saved && saved <= now ? now - saved : 0;
  });
  useEffect(() => {
    if (!running) {
      if (startedAt.current !== undefined) {
        const split = Math.max(0, Date.now() - startedAt.current);
        if (boundary) saveClock(splitKey, split);
        setElapsed(split);
        startedAt.current = undefined;
      }
      return;
    }
    const now = Date.now();
    const saved = validClockStart(runStartedAt, now) ?? readClock(startKey);
    const start = saved && saved <= now ? saved : now;
    startedAt.current = start;
    saveClock(startKey, start);
    setElapsed(now - start);
    const timer = window.setInterval(() => setElapsed(Math.max(0, Date.now() - start)), 1000);
    return () => window.clearInterval(timer);
  }, [running, boundary, startKey, splitKey, runStartedAt]);

  if (running) {
    const now = Date.now();
    const authoritativeStart = validClockStart(runStartedAt, now);
    const duration = authoritativeStart !== undefined ? now - authoritativeStart : elapsed ?? 0;
    return <span className="execution-trace__duration">{formatSessionWorkDuration(duration, true)}</span>;
  }
  // Codex attaches the whole turn's duration to every input. A restored
  // segment preceding a steer has no independent timing unless observed live.
  if (nativeTurn && boundary === "steer" && elapsed === undefined) return <>执行过程</>;
  const duration = boundary === "steer" ? elapsed ?? durationMs : durationMs ?? (boundary ? elapsed : undefined);
  return <>{formatSessionWorkDuration(duration)}</>;
}

function validClockStart(value: number | undefined, now: number): number | undefined {
  return value !== undefined && value > 0 && value <= now ? value : undefined;
}

export default function ExecutionTrace({
  messageId, sessionId, turnId, segmentIndex = 0, boundary, nativeTurn, isRunning, durationMs, runStartedAt, summaryLabel, expanded, onToggle, children,
}: ExecutionTraceProps) {
  const contentId = useId();
  // Ordinary history IDs can repeat for the same prompt at the same position in different sessions.
  const identity = turnId ?? messageId ?? contentId;
  const clockScope = sessionId ? JSON.stringify([sessionId, identity]) : identity;
  return (
    <div
      className={`execution-trace${isRunning ? "" : " execution-trace--completed"}`}
      data-message-id={messageId}
      data-turn-id={turnId}
    >
      <button
          type="button"
          className="execution-trace__summary"
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-busy={isRunning || undefined}
          onClick={onToggle}
        >
          <span>
            {summaryLabel ?? <WorkDuration key={`${clockScope}:${segmentIndex}`} scope={clockScope}
              segmentIndex={segmentIndex} running={isRunning} boundary={boundary} durationMs={durationMs} nativeTurn={nativeTurn}
              runStartedAt={runStartedAt} />}
          </span>
          <ChevronRight className="execution-trace__chevron" size={14} aria-hidden="true" />
      </button>
      {expanded && <div id={contentId}>{children}</div>}
    </div>
  );
}

interface ExecutionTraceContentProps {
  messages: ChatMessage[];
  notices?: ReadonlyMap<string, ReactNode>;
  active?: boolean;
  showLiveReasoning?: boolean;
  renderContent: (text: string) => ReactNode;
  runtimeProgress: RuntimeProgress[];
  nativeSubagents: Record<string, NativeSubagentActivity>;
  onSelectSession?: (sessionId: string) => void;
  workspacePath?: string | null;
  onOpenArtifact?: (path: string) => void;
  onLoadResult: (ref: SessionToolResultRef) => Promise<void>;
}

interface ExecutionActivityBlockProps extends Omit<ExecutionTraceContentProps, "messages" | "renderContent" | "runtimeProgress" | "nativeSubagents"> {
  id: string;
  summary?: string;
  items: ToolCallGroupItem[];
}

function ExecutionActivityPreview({ summary, active }: { summary: string; active: boolean }) {
  return <span className={`execution-activity-block__preview${active ? " execution-activity-block__preview--active" : ""}`}>{summary}</span>;
}

export function ExecutionActivityPlaceholder({ summary = "正在处理这条消息", active = true }: { summary?: string; active?: boolean }) {
  return <div className="execution-activity-block">
    <div className="execution-activity-block__summary" role="status" aria-busy={active || undefined} aria-label={active ? `${summary}，执行中` : summary}>
      <ExecutionActivityPreview summary={summary} active={active} />
    </div>
  </div>;
}

export function ExecutionActivityBlock({ id, summary = "执行操作", items, active = false, ...handlers }: ExecutionActivityBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const errors = items.filter(({ toolCall }) => toolCall.isError).length;
  return <div className="execution-activity-block" data-activity-id={id}>
    <button type="button" className="execution-activity-block__summary"
      aria-expanded={expanded} aria-controls={contentId} aria-busy={active || undefined}
      aria-label={`${summary}，${items.length} 项${active ? "，执行中" : ""}，${expanded ? "收起" : "展开"}`} title={summary}
      onClick={() => setExpanded((value) => !value)}>
      <ExecutionActivityPreview summary={summary} active={active} />
      {errors > 0 && <span className="execution-activity-block__error">{errors} 项失败</span>}
      <ChevronRight size={12} className="execution-activity-block__chevron" aria-hidden="true" />
    </button>
    {expanded && <div className="execution-activity-block__items" id={contentId}>
      {items.map((item) => <ToolCallActivity key={item.toolCall.id} {...item} {...handlers} />)}
    </div>}
  </div>;
}

export function ExecutionTraceContent({
  messages,
  notices,
  active = false,
  showLiveReasoning = false,
  renderContent,
  runtimeProgress,
  nativeSubagents,
  onSelectSession,
  workspacePath,
  onOpenArtifact,
  onLoadResult,
}: ExecutionTraceContentProps) {
  const orderedReasoning = active && showLiveReasoning;
  const rows = useMemo(() => {
    const previousReadResults = new Map<string, string>();
    return executionActivityRows(messages, orderedReasoning, notices).map((row) => {
      if (row.kind !== "activity") return row;
      const items = row.toolCalls.map((toolCall) => {
        const filePath = typeof toolCall.arguments.file_path === "string"
          ? toolCall.arguments.file_path
          : undefined;
        const beforeContent = toolCall.name === "write_file" && filePath
          ? previousReadResults.get(filePath)
          : undefined;
        if (toolCall.name === "read_file" && filePath && toolCall.result !== undefined && !toolCall.isError) {
          previousReadResults.set(filePath, toolCall.result);
        }
        return {
          toolCall,
          beforeContent,
          progress: toolRuntimeProgress(runtimeProgress, toolCall.id),
          nativeSubagent: nativeSubagents[toolCall.id],
        };
      });
      return { ...row, items };
    });
  }, [messages, nativeSubagents, runtimeProgress, orderedReasoning, notices]);

  const lastRow = rows.at(-1);
  const pendingSummary = active && lastRow?.kind !== "activity" && lastRow?.kind !== "reasoning"
    && (!orderedReasoning || lastRow?.kind !== "commentary");
  const summaryStart = lastRow ? messages.findIndex((message) => message.id === lastRow.id) : 0;
  if (rows.length === 0) {
    return active
      ? <ExecutionActivityPlaceholder summary={latestExecutionSummary(messages)} />
      : <div className="execution-trace__empty">这一轮没有可显示的执行过程</div>;
  }

  return (
    <div className="execution-trace__timeline">
      {rows.map((row) => <div key={`${row.kind}:${row.id}`} className="execution-trace__item">
        {row.kind === "notice" && notices?.get(row.id)}
        {row.kind === "compaction" && <CompactionBanner />}
        {row.kind === "computer-completed" && <span className="execution-trace__computer-completed"
          role="img" aria-label="电脑操作已完成" title={`电脑操作已完成 · ${row.title}`}>
          <MonitorCheck size={15} aria-hidden="true" />
        </span>}
        {row.kind === "reasoning" && <ExecutionActivityPlaceholder summary={row.summary} active={active && row === lastRow} />}
        {row.kind === "commentary"
          ? <div className="execution-trace__commentary">{renderContent(row.content)}</div>
          : row.kind === "activity" && <ExecutionActivityBlock id={row.id} summary={row.summary} items={row.items} active={active && row === lastRow}
              onSelectSession={onSelectSession} workspacePath={workspacePath} onOpenArtifact={onOpenArtifact} onLoadResult={onLoadResult} />}
      </div>)}
      {pendingSummary && <ExecutionActivityPlaceholder summary={latestExecutionSummary(messages.slice(Math.max(0, summaryStart)))} />}
    </div>
  );
}
