import type { WorkspaceCatalog } from "./use-workspace-catalog";
import { useState } from "react";
import { removeSessionsFromAllSessionsCache } from "../sessions/all-sessions-cache";
import { EMPTY_SIDEBAR_SELECTION } from "./sidebar-selection";
import { removeSessionIdsFromWorkspacePartition, removeSessionFromCollections } from "../sessions/session-deletion";
import { type SidebarDeleteAnchor } from "../../components/sessions/SidebarSessionRow";
import { type AppActionNoticeValue } from "../../components/notifications/AppActionNotice";
import type { AgentType } from "../../../contracts/agent-api";
import { writeAgentWorkspaceCache } from "./agent-workspace-cache";
import { useUIStore } from "../../stores/uiStore";
import { type Project, type Session } from "./workspace-session-state";

/** Removing a session also invalidates pending list requests and cached descendants. */
export function useSessionRemoval(
  catalog: WorkspaceCatalog,
  setNotice: (notice: AppActionNoticeValue) => void,
) {
  const {
    activeAgentRef, selectedProjectIdRef, applySidebarSelection, loadProjects,
    invalidateProjectSessions, sessionsByProjectRef, childSessionsByParentRef, setSessionsByProject,
    setChildSessionsByParent, workspaceCacheRef, selectedSessionIdRef, refreshEngineThreadIndex,
    setAllSessionsRevision, loadSessions,
  } = catalog;
  const [sessionDeleteRequest, setSessionDeleteRequest] = useState<{
    session: Pick<Session, "id" | "agentType" | "projectId" | "title">;
    anchor: SidebarDeleteAnchor;
  } | null>(null);
  const [sessionDeletePending, setSessionDeletePending] = useState(false);
  const [invalidWorkspaceDeleteRequest, setInvalidWorkspaceDeleteRequest] = useState<{
    project: Project;
    agentType: AgentType;
    anchor: SidebarDeleteAnchor;
  } | null>(null);
  const [invalidWorkspaceDeletePending, setInvalidWorkspaceDeletePending] = useState(false);

  const [deletedSessionIds, setDeletedSessionIds] = useState<string[]>([]);

  const removePinnedSessions = useUIStore((s) => s.removePinnedSessions);

  const requestDeleteSession = (session: Pick<Session, "id" | "agentType" | "projectId" | "title">, anchor: SidebarDeleteAnchor) => {
    setSessionDeleteRequest({ session, anchor });
  };

  const requestInvalidWorkspaceDelete = (project: Project, anchorElement: HTMLElement) => {
    const rect = anchorElement.getBoundingClientRect();
    setInvalidWorkspaceDeleteRequest({
      project,
      agentType: activeAgentRef.current,
      anchor: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
    });
  };

  const confirmInvalidWorkspaceDelete = async () => {
    if (!window.agentApi || !invalidWorkspaceDeleteRequest || invalidWorkspaceDeletePending) return;
    const { project, agentType } = invalidWorkspaceDeleteRequest;
    setInvalidWorkspaceDeletePending(true);
    try {
      await window.agentApi.removeInvalidAgentWorkspace(agentType, project.id);
      if (activeAgentRef.current === agentType && selectedProjectIdRef.current === project.id) {
        applySidebarSelection(EMPTY_SIDEBAR_SELECTION);
      }
      setNotice({ message: `已移除失效目录「${project.name}」`, type: "success" });
      if (activeAgentRef.current === agentType) await loadProjects(agentType, { refresh: true });
    } catch (err) {
      setNotice({ message: err instanceof Error ? err.message : "目录删除失败", type: "error" });
    } finally {
      setInvalidWorkspaceDeletePending(false);
      setInvalidWorkspaceDeleteRequest(null);
    }
  };

  const removeUnavailableSession = (sessionId: string, projectId: string | undefined, agentType: AgentType) => {
    const ownerProjectId = projectId ?? selectedProjectIdRef.current;
    if (ownerProjectId) invalidateProjectSessions(agentType, ownerProjectId);
    const removal = removeSessionFromCollections(
      sessionsByProjectRef.current,
      childSessionsByParentRef.current,
      [],
      sessionId,
    );
    setDeletedSessionIds(previous => [...new Set([...previous, ...removal.removedIds])]);
    removeSessionsFromAllSessionsCache(removal.removedIds);
    sessionsByProjectRef.current = removal.sessionsByProject;
    childSessionsByParentRef.current = removal.childSessionsByParent;
    setSessionsByProject(removal.sessionsByProject);
    setChildSessionsByParent(removal.childSessionsByParent);
    removePinnedSessions(removal.removedIds);
    const partition = workspaceCacheRef.current.agents[agentType];
    if (partition) {
      const cache = {
        ...workspaceCacheRef.current,
        agents: {
          ...workspaceCacheRef.current.agents,
          [agentType]: removeSessionIdsFromWorkspacePartition(partition, removal.removedIds),
        },
      };
      workspaceCacheRef.current = cache;
      writeAgentWorkspaceCache(cache);
    }
    if (selectedSessionIdRef.current && removal.removedIds.includes(selectedSessionIdRef.current)) {
      applySidebarSelection({ projectId: selectedProjectIdRef.current, sessionId: null });
    }
    void refreshEngineThreadIndex();
    setAllSessionsRevision(revision => revision + 1);
    if (ownerProjectId && agentType === activeAgentRef.current) void loadSessions(ownerProjectId, { refresh: true, background: true });
  };

  const handleSessionNotFound = (sessionId: string) => {
    if (selectedSessionIdRef.current !== sessionId) return;
    const session = Object.values(sessionsByProjectRef.current).flat().find(item => item.id === sessionId);
    removeUnavailableSession(sessionId, session?.projectId, session?.agentType ?? activeAgentRef.current);
    setNotice({ message: "该会话已不存在，已从列表移除", type: "info" });
  };

  const confirmDeleteSession = async () => {
    if (!window.agentApi || !sessionDeleteRequest || sessionDeletePending) return;
    const { session } = sessionDeleteRequest;
    setSessionDeletePending(true);
    try {
      await window.agentApi.deleteSession(session.id);
      removeUnavailableSession(session.id, session.projectId, session.agentType);
      setNotice({ message: "会话删除成功", type: "success" });
      setSessionDeleteRequest(null);
    } catch (err) {
      setNotice({ message: err instanceof Error ? err.message : "会话删除失败", type: "error" });
    } finally {
      setSessionDeletePending(false);
    }
  };

  return {
    removeUnavailableSession, requestDeleteSession, deletedSessionIds,
    requestInvalidWorkspaceDelete, sessionDeleteRequest, sessionDeletePending,
    setSessionDeleteRequest, confirmDeleteSession, invalidWorkspaceDeleteRequest,
    invalidWorkspaceDeletePending, setInvalidWorkspaceDeleteRequest, confirmInvalidWorkspaceDelete,
    handleSessionNotFound,
  };
}
