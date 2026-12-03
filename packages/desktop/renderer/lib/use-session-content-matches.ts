import { useEffect, useState } from "react";
import type { AgentType } from "../../../shared/src/contracts/agent-api";
import { collaborationRequest } from "../components/collaboration/client";

export function useSessionContentMatches(enabled: boolean, query: string, agentType?: AgentType) {
  const [result, setResult] = useState<{ query: string; agentType: AgentType; ids: Set<string>; indexing: boolean } | null>(null);
  const canSearch = enabled && !!query && !!agentType
    && typeof window !== "undefined" && !!window.agentApi?.collaboration;

  useEffect(() => {
    if (!canSearch || !agentType) return;
    const controller = new AbortController();
    let timer: number;
    const request = () => {
      const complete = ({ ids, indexing = false }: { ids: string[]; indexing?: boolean }) => {
        if (controller.signal.aborted) return;
        setResult({ query, agentType, ids: new Set(ids), indexing });
        if (indexing) timer = window.setTimeout(request, 2000);
      };
      void collaborationRequest<{ ids: string[]; indexing?: boolean }>({
        action: "sessionContentMatches", query, agentType,
      }, { signal: controller.signal }).then(complete, () => complete({ ids: [] }));
    };
    timer = window.setTimeout(request, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [agentType, canSearch, query]);

  const matchingResult = canSearch && result?.query === query && result.agentType === agentType ? result : null;
  return { matches: matchingResult?.ids, loading: canSearch && !matchingResult, indexing: matchingResult?.indexing };
}
