import type { WorkspaceCatalog } from "./use-workspace-catalog";
import { useEffect, useMemo, useState } from "react";
import { activeThreadSession, foldEngineThreadSessions } from "../sessions/engine-thread-index";
import { orderSessionsForAgent, sortPinnedSessionsFirst, sortRunningSessionsFirst } from "./sidebar-session-sort";
import { isPersonalAgentSessionId } from "../../../contracts/personal-agent";
import type { AgentType } from "../../../contracts/agent-api";
import { mergeSearchSessions } from "../session-history/session-search";
import { useSessionContentMatches } from "../session-history/use-session-content-matches";
import { buildSessionTree, includeSessionAncestors } from "../sessions/session-tree";
import { type Session } from "./workspace-session-state";

export function useWorkspaceSearch(
  catalog: WorkspaceCatalog,
  pinnedSessionIdSet: ReadonlySet<string>,
  runningFirst: boolean,
  isSessionRunning: (session: Session) => boolean,
) {
  const {
    activeAgent, sessionsByProject, childSessionsByParent, projects, supersededSessionIds,
    engineThreadIndex, selectedSessionId, createdSessionReceipt,
  } = catalog;
  const [sessionQuery, setSessionQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [catalogSearchOpen, setCatalogSearchOpen] = useState(false);
  const [searchSnapshot, setSearchSnapshot] = useState<{ agentType: AgentType; sessions: Session[] } | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const sessionQueryTrim = sessionQuery.trim().toLowerCase();
  const { matches: bodyMatches, loading: bodySearchLoading, indexing: bodySearchIndexing } = useSessionContentMatches(searchOpen, sessionQueryTrim, activeAgent);
  useEffect(() => {
    if (!searchOpen || !window.agentApi) return;
    let cancelled = false;
    setSearchLoading(true);
    setSearchError(null);
    void window.agentApi.listSessions().then(sessions => {
      if (!cancelled) setSearchSnapshot({ agentType: activeAgent, sessions: sessions as Session[] });
    }).catch(error => {
      if (!cancelled) setSearchError(error instanceof Error ? error.message : "会话搜索加载失败");
    }).finally(() => {
      if (!cancelled) setSearchLoading(false);
    });
    return () => { cancelled = true; };
  }, [searchOpen, activeAgent]);
  const [searchListLimit, setSearchListLimit] = useState(10);

  const allVisibleSessions = [
    ...Object.values(sessionsByProject).flat(),
    ...Object.values(childSessionsByParent).flat(),
  ];
  const searchSessions = mergeSearchSessions(
    searchSnapshot?.agentType === activeAgent ? searchSnapshot.sessions : [],
    allVisibleSessions,
    activeAgent,
  ).map(session => ({ ...session, projectId: session.projectId ?? projects.find(project => project.description === session.cwd)?.id }));
  const orderedVisibleSessions = sortPinnedSessionsFirst(
    searchSessions.filter((session) => !isPersonalAgentSessionId(session.id) && !supersededSessionIds.has(session.id)),
    (session) => pinnedSessionIdSet.has(session.id),
  );
  const collectedPinnedRootSessions = Object.entries(sessionsByProject).flatMap(
    ([projectId, sessions]) => sessions
      .filter((session) => !isPersonalAgentSessionId(session.id) && !supersededSessionIds.has(session.id) && pinnedSessionIdSet.has(session.id))
      .map((session) => ({ projectId, session, created: session.created })),
  );
  const orderedPinnedRootSessions = orderSessionsForAgent(collectedPinnedRootSessions, activeAgent);
  const pinnedRootSessions = runningFirst
    ? sortRunningSessionsFirst(
        orderedPinnedRootSessions,
        ({ session }) => isSessionRunning(session),
      )
    : orderedPinnedRootSessions;
  const allKnownSessions = searchSessions;

  const displaySessionsByProject = useMemo(() => Object.fromEntries(
    Object.entries(sessionsByProject).map(([projectId, sessions]) => [projectId,
      foldEngineThreadSessions(sessions.filter((session) => !isPersonalAgentSessionId(session.id)), engineThreadIndex),
    ]),
  ), [sessionsByProject, engineThreadIndex]);
  const searchResults = sessionQueryTrim
    ? orderedVisibleSessions.filter(session => session.title.toLowerCase().includes(sessionQueryTrim) || bodyMatches?.has(session.id))
    : null;
  const searchTree = searchOpen
    ? buildSessionTree(searchResults ? includeSessionAncestors(searchResults, orderedVisibleSessions) : orderedVisibleSessions)
    : [];
  const selectedSession = selectedSessionId
    ? allKnownSessions.find((session) => session.id === selectedSessionId)
      ?? (createdSessionReceipt?.id === selectedSessionId ? createdSessionReceipt : undefined)
      ?? (engineThreadIndex?.get(selectedSessionId)
        ? activeThreadSession(engineThreadIndex.get(selectedSessionId)!) as Session | undefined : undefined)
    : undefined;

  return {
    selectedSession, setSessionQuery, setSearchOpen, catalogSearchOpen, searchOpen,
    setCatalogSearchOpen, setSearchListLimit, pinnedRootSessions, displaySessionsByProject,
    sessionQuery, searchLoading, searchError, sessionQueryTrim, searchResults, bodySearchIndexing,
    bodySearchLoading, searchTree, searchListLimit,
  };
}
