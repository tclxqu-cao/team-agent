import type { WorkspaceCatalog } from "./use-workspace-catalog";
import { isPageActive } from "../connection/page-activity";
import { useEffect } from "react";
import { visibleWorkspaceIds } from "@agent/core/browser";
import { refreshableWorkspaceIds } from "../session-history/visible-session-refresh";

interface WorkspaceVisibility {
  allSessionsLayout: boolean;
  mobileDrawer: boolean;
  sidebarDrawerOpen: boolean;
  webShell: boolean;
}

export function useWorkspaceRefresh(
  catalog: WorkspaceCatalog,
  { allSessionsLayout, mobileDrawer, sidebarDrawerOpen, webShell }: WorkspaceVisibility,
) {
  const {
    selectedProjectId, expandedProjects, invalidProjectsRef, loadingProjectIdsRef, loadSessions,
    loadedProjectIdsRef, activeAgent,
  } = catalog;
  useEffect(() => {
    if (!window.agentApi || allSessionsLayout) return;
    let cancelled = false;
    const refresh = () => {
      if (cancelled || !isPageActive()) return;
      const visibleProjectIds = visibleWorkspaceIds(selectedProjectId, expandedProjects);
      const refreshProjectIds = refreshableWorkspaceIds(
        visibleProjectIds,
        invalidProjectsRef.current,
        loadingProjectIdsRef.current,
      );
      for (const projectId of refreshProjectIds) {
        void loadSessions(projectId, {
          refresh: true,
          background: loadedProjectIdsRef.current.has(projectId),
        });
      }
    };
    const handleVisibilityChange = () => {
      if (isPageActive()) refresh();
    };
    // The phone keeps the iframe mounted while its drawer is closed. Read
    // native recency when opening it instead of waiting for the next poll.
    if (mobileDrawer && sidebarDrawerOpen) refresh();
    const timer = window.setInterval(refresh, 10_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const parent = webShell && window.parent !== window ? window.parent : null;
    parent?.addEventListener("focus", refresh);
    parent?.addEventListener("pageshow", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      parent?.removeEventListener("focus", refresh);
      parent?.removeEventListener("pageshow", refresh);
    };
    // Visible workspaces are refreshed together so collapsed cached summaries
    // cannot leave a completed native session appearing active indefinitely.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAgent, allSessionsLayout, expandedProjects, selectedProjectId, mobileDrawer, sidebarDrawerOpen, webShell]);
}
