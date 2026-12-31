import type { useWorkspaceSearch } from "../../lib/workspaces/use-workspace-search";
import type { WorkspaceCatalog } from "../../lib/workspaces/use-workspace-catalog";
import { type MouseEvent as ReactMouseEvent } from "react";
import { History, Plus } from "lucide-react";
import SidebarScrollArea from "../sessions/SidebarScrollArea";
import SidebarSessionPagination from "../sessions/SidebarSessionPagination";
import { sortRunningSessionsFirst } from "../../lib/workspaces/sidebar-session-sort";
import type { AgentType, RuntimeHealth } from "../../../contracts/agent-api";
import { type Project, type Session } from "../../lib/workspaces/workspace-session-state";

function SidebarDeleteIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M19 6l-1 14H6L5 6" />
      <path d="M10 11v5M14 11v5" />
    </svg>
  );
}

function blurActiveTextEntry(): void {
  const activeElement = document.activeElement;
  if (
    activeElement instanceof HTMLElement
    && (activeElement.matches("input, textarea, select") || activeElement.isContentEditable)
  ) {
    activeElement.blur();
  }
}

interface DirectoryListProps {
  catalog: Pick<WorkspaceCatalog,
    "sidebarScrollRef" |
    "workspaceNextCursor" |
    "workspaceLoading" |
    "loadProjects" |
    "activeAgent" |
    "expandedProjects" |
    "sessionNextCursors" |
    "loadingProjectIdsRef" |
    "loadSessions" |
    "selectedProjectId" |
    "selectedSessionId" |
    "loadedProjectIds" |
    "loadingProjectIds" |
    "projectSessionErrors" |
    "invalidProjectIds" |
    "staleProjectIds" |
    "workspaceError" |
    "workspaceStale">;
  search: Pick<ReturnType<typeof useWorkspaceSearch>, "pinnedRootSessions" | "displaySessionsByProject">;
  orderedSidebarProjects: Project[];
  pinnedSessionIdSet: ReadonlySet<string>;
  runningFirst: boolean;
  runtimeHealth: RuntimeHealth[];
  mobileDrawer: boolean;
  webShell: boolean;
  isSessionRunning(session: Session): boolean;
  renderProjectSession(session: Session, projectId: string): React.ReactNode;
  handleProjectContextMenu(event: ReactMouseEvent<HTMLElement>, project: Project, invalid: boolean): void;
  handleToggleProject(projectId: string): void;
  handleDeleteProject(projectId: string): Promise<void>;
  requestInvalidWorkspaceDelete(project: Project, anchor: HTMLElement): void;
  handleNewRuntimeSession(projectId: string, agentType: AgentType): void;
}

export default function WorkspaceDirectoryList({
  catalog, search, orderedSidebarProjects, pinnedSessionIdSet, runningFirst, runtimeHealth, mobileDrawer,
  webShell, isSessionRunning, renderProjectSession, handleProjectContextMenu, handleToggleProject,
  handleDeleteProject, requestInvalidWorkspaceDelete, handleNewRuntimeSession,
}: DirectoryListProps) {
  const {
    sidebarScrollRef, workspaceNextCursor, workspaceLoading, loadProjects, activeAgent,
    expandedProjects, sessionNextCursors, loadingProjectIdsRef, loadSessions, selectedProjectId,
    selectedSessionId, loadedProjectIds, loadingProjectIds, projectSessionErrors,
    invalidProjectIds, staleProjectIds, workspaceError, workspaceStale,
  } = catalog;
  const { pinnedRootSessions, displaySessionsByProject } = search;

  return (
    <SidebarScrollArea
      ref={sidebarScrollRef}
      onPointerDownCapture={blurActiveTextEntry}
      onScroll={(event) => {
        const element = event.currentTarget;
        const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
        if (nearBottom && workspaceNextCursor && !workspaceLoading) {
          void loadProjects(activeAgent, { cursor: workspaceNextCursor });
        }
        if (mobileDrawer) {
          const viewport = element.getBoundingClientRect();
          const projectBlocks = element.querySelectorAll<HTMLElement>("[data-sidebar-project-id]");
          for (const block of projectBlocks) {
            const projectId = block.dataset.sidebarProjectId;
            if (!projectId || !expandedProjects.has(projectId)) continue;
            const bounds = block.getBoundingClientRect();
            if (bounds.bottom < viewport.top || bounds.bottom > viewport.bottom + 120) continue;
            const nextCursor = sessionNextCursors[projectId];
            if (nextCursor && !loadingProjectIdsRef.current.has(projectId)) {
              void loadSessions(projectId, { cursor: nextCursor });
            }
          }
        }
      }}
      style={{ minHeight: 0, flex: 1, overflow: "auto", padding: "0 10px" }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 2, marginBottom: 12 }}>
        {pinnedRootSessions.length > 0 && (
          <section className="sidebar-pinned-section" aria-label="置顶会话">
            <div className="sidebar-pinned-heading">置顶</div>
            {pinnedRootSessions.map(({ projectId, session }) => renderProjectSession(session, projectId))}
          </section>
        )}
        {orderedSidebarProjects.map((project) => {
          const isSelected = selectedProjectId === project.id && selectedSessionId === null;
          const isExpanded = expandedProjects.has(project.id);
          const hasLoadedProject = loadedProjectIds.has(project.id);
          const isProjectLoading = loadingProjectIds.has(project.id);
          const projectSessionError = projectSessionErrors[project.id];
          const projectSessions = displaySessionsByProject[project.id] ?? [];
          const unpinnedProjectSessions = projectSessions.filter(
            (session) => !pinnedSessionIdSet.has(session.id),
          );
          const orderedProjectSessions = runningFirst
            ? sortRunningSessionsFirst(unpinnedProjectSessions, isSessionRunning)
            : unpinnedProjectSessions;
          const projSessions = orderedProjectSessions;
          const manySession = projSessions.length > 10;
          const isInvalid = invalidProjectIds.has(project.id);
          return (
            <div
              key={project.id}
              className="sidebar-project-block"
              data-sidebar-project-id={project.id}
              aria-busy={isProjectLoading}
            >
              {/* Project row */}
              <div
                className={`sidebar-row sidebar-project-row${isInvalid ? " sidebar-project-row--invalid" : ""} ${isSelected && !isInvalid ? "sidebar-row-active" : ""}`}
                onContextMenu={(event) => handleProjectContextMenu(event, project, isInvalid)}
                style={{ paddingRight: 4 }}
              >
                <button
                  className="sidebar-project-button"
                  onClick={() => {
                    if (isInvalid) return;
                    handleToggleProject(project.id);
                  }}
                  disabled={isInvalid}
                  aria-expanded={isExpanded}
                  aria-pressed={isSelected}
                  title={isInvalid ? `路径不存在：${project.description}` : project.name}
                  style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    minWidth: 0,
                    padding: "8px 10px",
                    border: "none",
                    background: "transparent",
                    color: isInvalid ? "var(--text-muted)" : (isSelected ? "var(--accent)" : "var(--text-secondary)"),
                    fontSize: 13,
                    fontWeight: isSelected && !isInvalid ? 600 : 400,
                    cursor: isInvalid ? "not-allowed" : "pointer",
                    textAlign: "left" as const,
                    transition: "color 0.15s",
                  }}
                >
                  {isInvalid ? (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.6 }}>
                      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
                    </svg>
                  ) : project.canCreateSession === false ? (
                    <History size={13} aria-hidden="true" style={{ flexShrink: 0, opacity: isSelected ? 1 : 0.5 }} />
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: isSelected ? 1 : 0.5 }}>
                      {isExpanded
                        ? <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6A2 2 0 0 1 18.46 20H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
                        : <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />}
                    </svg>
                  )}
                  <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {project.name}
                  </span>
                </button>
                {activeAgent === "customer-agent" && !webShell && !isInvalid && project.canCreateSession !== false ? (
                  <button
                    onClick={(e) => { e.stopPropagation(); void handleDeleteProject(project.id); }}
                    title="删除目录"
                    aria-label={`删除目录：${project.name}`}
                    className="sidebar-project-delete sidebar-row-action ui-icon-button ui-icon-button--small ui-icon-button--danger"
                    style={{
                      flexShrink: 0,
                    }}
                  >
                    <SidebarDeleteIcon />
                  </button>
                ) : isInvalid ? (
                  <button
                    onClick={(e) => { e.stopPropagation(); requestInvalidWorkspaceDelete(project, e.currentTarget); }}
                    title="删除失效目录"
                    aria-label={`删除失效目录：${project.name}`}
                    className="sidebar-project-delete sidebar-row-action ui-icon-button ui-icon-button--small ui-icon-button--danger"
                    style={{
                      flexShrink: 0,
                    }}
                  >
                    <SidebarDeleteIcon />
                  </button>
                ) : null}
                {!isInvalid && project.canCreateSession !== false && (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleNewRuntimeSession(project.id, activeAgent);
                    }}
                    title={`在 ${project.name} 中新建会话`}
                    aria-label={`在 ${project.name} 中新建会话`}
                    disabled={isInvalid || runtimeHealth.find(runtime => runtime.agentType === activeAgent)?.available === false}
                    className="sidebar-runtime-create sidebar-project-add-action ui-icon-button ui-icon-button--small"
                  >
                    <Plus size={13} aria-hidden="true" />
                  </button>
                )}
              </div>

              {/* Sessions under this project — collapsible, scrollable when > 10 */}
              <div style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr)",
                gridTemplateRows: isExpanded ? "minmax(0, 1fr)" : "minmax(0, 0fr)",
                overflow: "clip",
                opacity: isExpanded ? 1 : 0,
                transition: "grid-template-rows 0.45s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s ease",
              }}>
                <div
                  className="sidebar-project-sessions"
                  onScroll={(event) => {
                    const element = event.currentTarget;
                    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
                    const nextCursor = sessionNextCursors[project.id];
                    if (nearBottom && nextCursor && !isProjectLoading) {
                      void loadSessions(project.id, { cursor: nextCursor });
                    }
                  }}
                  style={{ display: "flex", flexDirection: "column", minHeight: 0, gap: 1, marginTop: 2, paddingLeft: 10, paddingBottom: 4, ...(manySession && !mobileDrawer ? { maxHeight: 280, overflowY: "auto" as const } : {}) }}
                >
                  {projSessions.map((session) => renderProjectSession(session, project.id))}
                  {isProjectLoading && !hasLoadedProject && (
                    <div style={{ color: "var(--text-muted)", fontSize: 11, padding: "4px 10px", opacity: 0.7 }}>
                      正在加载会话...
                    </div>
                  )}
                  {projectSessionError && !sessionNextCursors[project.id] && (
                    <div
                      title={projectSessionError}
                      style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--danger)", fontSize: 11, padding: "4px 10px" }}
                    >
                      <span style={{ flex: 1 }}>会话加载失败</span>
                      <button
                        type="button"
                        onClick={() => void loadSessions(project.id, { refresh: hasLoadedProject, background: hasLoadedProject })}
                        style={{ border: 0, background: "transparent", color: "inherit", fontSize: 11, cursor: "pointer", padding: 0 }}
                      >
                        重试
                      </button>
                    </div>
                  )}
                  {staleProjectIds.has(project.id) && !projectSessionError && (
                    <div className="sidebar-cache-state">显示缓存，会话将在下次刷新时更新</div>
                  )}
                  {projectSessions.length === 0 && hasLoadedProject && !isProjectLoading && !projectSessionError && (
                    <div style={{ color: "var(--text-muted)", fontSize: 11, padding: "4px 10px", opacity: 0.7 }}>
                      暂无会话
                    </div>
                  )}
                  <SidebarSessionPagination
                    cursor={sessionNextCursors[project.id] ?? null}
                    expanded={isExpanded && hasLoadedProject && !isInvalid}
                    loading={isProjectLoading}
                    error={projectSessionError}
                    nestedScroll={manySession && !mobileDrawer}
                    projectName={project.name}
                    onLoadMore={() => {
                      const cursor = sessionNextCursors[project.id];
                      if (cursor) void loadSessions(project.id, { cursor });
                    }}
                  />
                </div>
              </div>
            </div>
          );
        })}
        {orderedSidebarProjects.length === 0 && workspaceLoading && (
          <div className="sidebar-directory-skeleton" aria-hidden="true">
            {[0, 1, 2].map(row => <div key={row}><span /><span /></div>)}
          </div>
        )}
        {orderedSidebarProjects.length === 0 && !workspaceLoading && !workspaceError && (
          <div style={{
            color: "var(--text-muted)", fontSize: 12,
            padding: "24px 10px", textAlign: "center", opacity: 0.7,
          }}>
            暂无目录
          </div>
        )}
        {workspaceError && orderedSidebarProjects.length > 0 && (
          <div className="sidebar-cache-state sidebar-cache-state--action" role="status" title={workspaceError}>
            <span>当前显示缓存目录</span>
            {!workspaceLoading && (
              <button type="button" onClick={() => void loadProjects(activeAgent, { refresh: true })}>重试</button>
            )}
          </div>
        )}
        {workspaceStale && !workspaceError && (
          <div className="sidebar-cache-state">当前显示缓存目录</div>
        )}
        {workspaceError && orderedSidebarProjects.length === 0 && (
          <div className="sidebar-load-error" title={workspaceError}>
            <span>目录加载失败</span>
            <button type="button" onClick={() => void loadProjects(activeAgent, { refresh: false })}>重试</button>
          </div>
        )}
      </div>
    </SidebarScrollArea>
  );
}
