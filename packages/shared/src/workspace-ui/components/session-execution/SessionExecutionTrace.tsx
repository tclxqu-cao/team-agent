import type { ReactNode } from "react";
import type { NativeSubagentActivity, RuntimeProgress, SessionToolResultRef } from "@agent/core";
import type { ExecutionBoundary, SessionExecutionGroup } from "../../lib/session-execution/session-execution-trace";
import ExecutionTrace, { ExecutionTraceContent, useExecutionTraceDisclosure } from "./ExecutionTrace";

interface SessionExecutionTraceProps {
  group: SessionExecutionGroup;
  sessionId?: string | null;
  boundary?: ExecutionBoundary;
  showWorkDuration: boolean;
  active?: boolean;
  showLiveReasoning?: boolean;
  expandWhileRunning?: boolean;
  renderContent: (text: string) => ReactNode;
  runtimeProgress: RuntimeProgress[];
  nativeSubagents: Record<string, NativeSubagentActivity>;
  onLoadResult: (ref: SessionToolResultRef) => Promise<void>;
  onSelectSession?: (sessionId: string) => void;
  workspacePath?: string | null;
  onOpenArtifact?: (path: string) => void;
}

export default function SessionExecutionTrace({ group, sessionId, boundary, showWorkDuration,
  active = group.isRunning, expandWhileRunning, ...contentProps }: SessionExecutionTraceProps) {
  const { expanded, setExpanded } = useExecutionTraceDisclosure(group.id, group.isRunning, expandWhileRunning);
  return (
    <ExecutionTrace
      messageId={group.id}
      turnId={group.turnId}
      nativeTurn={!!group.nativeTurnId}
      sessionId={sessionId}
      segmentIndex={group.segmentIndex}
      boundary={boundary}
      isRunning={group.isRunning}
      durationMs={group.durationMs}
      summaryLabel={showWorkDuration ? undefined : "执行过程"}
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
    >
      <ExecutionTraceContent messages={group.messages} active={active && group.isRunning} {...contentProps} />
    </ExecutionTrace>
  );
}
