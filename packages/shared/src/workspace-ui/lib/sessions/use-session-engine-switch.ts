import { requestEngineSwitch } from "../../../infrastructure/http/engine-switch";
import { AGENT_LABELS } from "../agents/agent-catalog";
import { useCallback, useRef, useState } from "react";
import type { AgentType, UnifiedSessionSummary } from "../../../contracts/agent-api";

interface EngineSwitchOptions {
  sessionSummary?: UnifiedSessionSummary;
  viewSessionId: string | null;
  viewSessionIdRef: React.RefObject<string | null>;
  onSelectSession?(id: string, session: UnifiedSessionSummary, switchInfo?: { threadKey: string; sourceId: string }): void;
  setError(error: string): void;
}

export function switchedSessionSummary(
  target: UnifiedSessionSummary, targetAgentType: AgentType, sessionSummary?: UnifiedSessionSummary,
): UnifiedSessionSummary {
  return {
    ...target,
    agentType: target.agentType ?? targetAgentType,
    nativeSessionId: target.nativeSessionId ?? target.id,
    title: target.title || (AGENT_LABELS[targetAgentType] ?? targetAgentType),
    cwd: target.cwd || sessionSummary?.cwd || "",
    ...((target.projectId ?? sessionSummary?.projectId) ? { projectId: target.projectId ?? sessionSummary?.projectId } : {}),
    created: target.created ?? new Date().toISOString(),
    updated: target.updated ?? new Date().toISOString(),
    sourceLabel: AGENT_LABELS[targetAgentType] ?? targetAgentType,
  };
}

export function useSessionEngineSwitch({
  sessionSummary, viewSessionId, viewSessionIdRef, onSelectSession, setError,
}: EngineSwitchOptions) {
  const [switchingEngine, setSwitchingEngine] = useState(false);
  const switchingEngineRef = useRef(false);

  const [sessionReloadGeneration, setSessionReloadGeneration] = useState(0);

  const switchEngine = useCallback(async (targetAgentType: AgentType, missingSourceId?: string) => {
    const sessionId = missingSourceId ?? sessionSummary?.id ?? viewSessionId;
    if (!sessionId || switchingEngineRef.current) return;
    switchingEngineRef.current = true;
    setSwitchingEngine(true);
    try {
      const { target, threadKey } = await requestEngineSwitch(sessionId, targetAgentType, Boolean(missingSourceId));
      if (missingSourceId && viewSessionIdRef.current !== viewSessionId) return;
      const summary = switchedSessionSummary(target, targetAgentType, sessionSummary);
      onSelectSession?.(summary.id, summary, threadKey ? { threadKey, sourceId: sessionId } : undefined);
      if (missingSourceId && summary.id === viewSessionId) setSessionReloadGeneration(version => version + 1);
    } catch (switchError) {
      if (!missingSourceId || viewSessionIdRef.current === viewSessionId) {
        setError(switchError instanceof Error ? switchError.message : "切换引擎失败");
      }
    } finally {
      switchingEngineRef.current = false;
      setSwitchingEngine(false);
    }
  }, [sessionSummary?.id, sessionSummary?.cwd, sessionSummary?.projectId, viewSessionId, viewSessionIdRef, onSelectSession, setError]);
  return { switchEngine, switchingEngine, sessionReloadGeneration, setSessionReloadGeneration };
}
