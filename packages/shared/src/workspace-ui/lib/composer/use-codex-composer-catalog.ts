import { useConversationApi } from "../connection/ConversationApiContext";
import { useEffect, useState } from "react";
import type { NativeComposerCatalog } from "../../../contracts/agent-api";

const EMPTY_CATALOG: NativeComposerCatalog = { skills: [], files: [] };

function useCatalogRequest(cwd: string, active: boolean, query?: string, loadForHistory = false): NativeComposerCatalog {
  const conversationApi = useConversationApi();
  const key = JSON.stringify([cwd, query]);
  const [result, setResult] = useState<{ key: string; catalog: NativeComposerCatalog }>();
  const ready = result?.key === key;
  const load = active || (loadForHistory && !ready);
  useEffect(() => {
    const api = conversationApi;
    if (!api?.getCodexComposerCatalog || !load) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api.getCodexComposerCatalog!(cwd, query, controller.signal)
        .then(catalog => {
          if (!controller.signal.aborted) setResult({ key, catalog });
        }).catch(() => undefined);
    }, query ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [cwd, query, key, load]);
  return ready && (active || loadForHistory) ? result.catalog : EMPTY_CATALOG;
}

export function useCodexComposerCatalog(
  cwd: string, showSkills: boolean, fileQuery: string | null, loadForHistory = false,
): NativeComposerCatalog {
  // A file search must not cancel or replace the skills used to render history.
  const { skills } = useCatalogRequest(cwd, showSkills, undefined, loadForHistory);
  const query = fileQuery?.trim();
  const { files } = useCatalogRequest(cwd, Boolean(!showSkills && cwd && query !== undefined), query);
  return { skills, files };
}
