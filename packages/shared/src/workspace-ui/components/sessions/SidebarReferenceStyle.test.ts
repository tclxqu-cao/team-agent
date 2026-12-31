import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const directory = readFileSync(new URL("../workspaces/WorkspaceDirectoryList.tsx", import.meta.url), "utf8");
const catalog = readFileSync(new URL("../../lib/workspaces/use-workspace-catalog.ts", import.meta.url), "utf8");
const searchState = readFileSync(new URL("../../lib/workspaces/use-workspace-search.ts", import.meta.url), "utf8");
const removal = readFileSync(new URL("../../lib/workspaces/use-session-removal.ts", import.meta.url), "utf8");
const toasts = readFileSync(new URL("../notifications/SessionToasts.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../../styles/global.css", import.meta.url), "utf8");
const uiStore = readFileSync(new URL("../../stores/uiStore.ts", import.meta.url), "utf8");
const sessionRow = readFileSync(new URL("./SidebarSessionRow.tsx", import.meta.url), "utf8");
const sessionDisclosure = readFileSync(new URL("./SessionDisclosureButton.tsx", import.meta.url), "utf8");
const deleteConfirmation = readFileSync(new URL("./SidebarDeleteConfirmation.tsx", import.meta.url), "utf8");
const sessionDeletion = readFileSync(new URL("../../lib/sessions/session-deletion.ts", import.meta.url), "utf8");

describe("AgentRoam reference sidebar", () => {
  it("keeps the requested brand, Agent switcher, directory toolbar, and hierarchy", () => {
    expect(app).toContain('className="sidebar-brand-name">AgentRoam');
    expect(app).toContain("<AgentWorkspaceSwitcher");
    expect(app).toContain('aria-label="搜索会话"');
    expect(app).not.toContain('className="sidebar-agent-group"');
    expect(app).toContain("<SidebarSessionRow");
    expect(app).toContain('className="sidebar-footer"');
    expect(css).toContain("grid-template-columns: repeat(4, minmax(38px, 1fr))");
    expect(css).toContain(".agent-workspace-switcher button.is-active");
    expect(css).toContain("border-color: transparent");
  });

  it("uses the same uncounted workspace heading in both individual-Agent layouts", () => {
    expect(app).toContain('className="sidebar-project-title">工作区</span>');
    expect(app).not.toContain('className="sidebar-project-count"');
  });

  it("gives the project section more vertical breathing room", () => {
    expect(css).toContain("margin: 6px 14px 6px");
    expect(css).toContain("margin-bottom: 7px");
  });

  it("keeps redundant brand actions out of the sidebar", () => {
    expect(app).toContain('className="ui-icon-button sidebar-search-trigger"');
    expect(app).not.toContain("会话 · {allVisibleSessions.length}");
    expect(app).not.toContain('className="app-sidebar-section"');
    expect(app).not.toContain('className="ui-icon-button sidebar-brand-action"');
  });

  it("overlays the resize hit area without creating a visible layout gutter", () => {
    const start = app.indexOf('className={`app-sidebar-resizer');
    const end = app.indexOf("<WorkspaceSearchDialog ", start);
    const resizer = app.slice(start, end);
    const cssStart = css.indexOf(".app-sidebar-resizer {");
    const cssEnd = css.indexOf("/* ── AgentRoam conversation drawer ── */", cssStart);
    const resizerCss = css.slice(cssStart, cssEnd);

    expect(start).toBeGreaterThan(-1);
    expect(resizer).toContain("left: sidebarCollapsed ? 0 : sidebarWidth");
    expect(resizer).not.toContain("width: 4");
    expect(resizerCss).toContain("width: 8px");
    expect(resizerCss).toContain(".app-sidebar-resizer::after");
    expect(resizerCss).toContain("width: 1px");
    expect(resizerCss).toContain("background: var(--accent)");
  });

  it("opens new conversations directly from the sidebar and offers the terminal from the title menu", () => {
    const sidebar = app.slice(app.indexOf('className="sidebar-primary-actions"'), app.indexOf("{allSessionsLayout ? <AllSessionsSidebar"));
    expect(sidebar).toContain("onClick={handleBottomNewSession}");
    expect(sidebar).not.toContain("终端");
    const titleMenu = app.slice(app.indexOf("const createInConversation"), app.indexOf("const openAutomation"));
    expect(titleMenu).toContain('panelLabel="新建内容"');
    expect(titleMenu).toContain("onClick={openNewTerminal}");
    expect(app).toContain("{mainConversationVisible && createInConversation}");
    expect(app).toContain("onOpenArtifact={openArtifact}");
  });

  it("places search before the directory toolbar and preserves toolbar action order", () => {
    const search = app.indexOf('className="ui-icon-button sidebar-search-trigger"');
    const toolbarStart = app.indexOf('className="sidebar-project-toolbar"');
    const toolbar = app.slice(
      toolbarStart,
      app.indexOf("{/* Project + session list */}"),
    );
    const collapse = toolbar.indexOf('aria-label={allProjectsCollapsed ? "展开全部目录" : "折叠全部目录"}');
    const sorting = toolbar.indexOf('aria-label={runningFirst ? "按新建时间排序" : "进行中会话优先"}');
    const importProject = toolbar.indexOf('aria-label="导入目录"');
    expect(search).toBeGreaterThan(-1);
    expect(search).toBeLessThan(toolbarStart);
    expect(app.indexOf("<span>自动化</span>")).toBeLessThan(app.indexOf("<span>新建会话</span>"));
    expect(app.indexOf("<span>新建会话</span>")).toBeLessThan(toolbarStart);
    expect(toolbar).not.toContain('aria-label="搜索会话"');
    expect(toolbar).not.toContain("会话按 Agent 分组");
    expect(collapse).toBeGreaterThan(-1);
    expect(sorting).toBeGreaterThan(collapse);
    expect(importProject).toBeGreaterThan(sorting);
    expect(toolbar).toContain("aria-pressed={runningFirst}");
    expect(toolbar).toContain("aria-pressed={allProjectsCollapsed}");
    expect(toolbar).toContain('sidebar-collapse-all${allProjectsCollapsed ? " is-active" : ""}');
    expect(toolbar).not.toContain('activeAgent === "customer-agent"');
    expect(app).toContain("window.agentApi.importAgentWorkspace(");
    expect(app).toContain('"该文件夹已在当前 Agent 的目录中"');
  });

  it("keeps session selection stable across repeated clicks and project disclosure", () => {
    expect(app).toContain("applySidebarSelection(selectProject(projectId))");
    expect(app).toContain("applySidebarSelection(selectSession(projectId, session.id))");
    expect(app).toContain("children.map(item => renderProjectSession(item, projectId))");
    expect(app).not.toContain("toggleProjectSelection(");
    expect(app).not.toContain("toggleSessionSelection(");
    expect(app).not.toContain("const nextSelection = active");
    expect(directory).toContain("aria-pressed={isSelected}");
    expect(app).toContain("active: isActiveSession");
    expect(sessionRow).toContain("aria-pressed={session.active}");
  });

  it("shows Codex compatibility state in every sidebar session path", () => {
    expect(app.match(/compatibility: session\.compatibility/g)).toHaveLength(2);
    expect(sessionRow).toContain('session.compatibility?.status === "checking"');
    expect(sessionRow).toContain('session.compatibility?.status === "incompatible"');
    expect(sessionRow).toContain('aria-label="Codex 版本不兼容"');
  });

  it("only highlights the active session while viewing a project session", () => {
    expect(directory).toContain(
      "const isSelected = selectedProjectId === project.id && selectedSessionId === null;",
    );
    expect(directory).not.toContain("const isSelected = selectedProjectId === project.id;");
  });

  it("uses the base fill for project and session rows", () => {
    const activeRowsCss = css.match(/\.sidebar-session-row\.sidebar-row-active,\s*\.sidebar-project-row\.sidebar-row-active\s*\{([^}]+)\}/)?.[1];
    expect(activeRowsCss).toContain("background: var(--control-active)");
    expect(activeRowsCss).not.toContain("border-color");
  });

  it("uses the normal session label and draws no edge marker when selected", () => {
    const shared = readFileSync(new URL("../../styles/controls.css", import.meta.url), "utf8");
    const navigation = readFileSync(new URL("../../styles/sidebar-navigation.css", import.meta.url), "utf8");
    expect(shared).toMatch(/\.sidebar-session-row \.sidebar-session-button\s*\{[^}]*font-size: 14px[^}]*font-weight: 400;/);
    for (const stylesheet of [css, shared, navigation]) {
      expect(stylesheet).not.toMatch(/\.sidebar-row-active[^,{}]*\.sidebar-session-button\s*\{/);
      expect(stylesheet).not.toContain(".sidebar-row-active::before");
    }
  });

  it("uses a flat search affordance and avoids sticky touch hover states", () => {
    const searchStart = css.indexOf(".sidebar-search-field {");
    const searchEnd = css.indexOf(".sidebar-project-toolbar", searchStart);
    const searchCss = css.slice(searchStart, searchEnd);
    expect(searchCss).toContain("border: 1px solid transparent");
    expect(searchCss).toContain("background: transparent");
    expect(searchCss).toContain(".sidebar-search-field kbd");
    expect(searchCss).toContain("border: 0");
    expect(css).toContain("@media (hover: hover) and (pointer: fine)");
  });

  it("does not retain mouse-focus highlighting after toolbar toggles are cleared", () => {
    expect(css).not.toContain(".sidebar-row:hover,\n.sidebar-row:focus-within {");
    expect(css).not.toContain(".sidebar-row:focus-within .sidebar-row-action");
    expect(css).not.toContain(".sidebar-row:has(button:focus-visible)");
    expect(css).toContain(".sidebar-row-action:focus-visible");
    expect(app).not.toContain("groupByBot");
    expect(app).toContain("blurDeactivatedPointerToggle(event, allProjectsCollapsed)");
    expect(app).toContain("blurDeactivatedPointerToggle(event, runningFirst)");
  });

  it("releases the message input before project and session pointer actions", () => {
    expect(directory).toContain("function blurActiveTextEntry(): void");
    expect(directory).toContain('activeElement.matches("input, textarea, select")');
    expect(directory).toContain("onPointerDownCapture={blurActiveTextEntry}");
  });

  it("shows only the active Agent's workspace sessions and reveals row actions on demand", () => {
    expect(searchState).toContain("...Object.values(sessionsByProject).flat()");
    expect(searchState).toContain("...Object.values(childSessionsByParent).flat()");
    expect(app).not.toContain("其他本机会话");
    expect(css).toContain('.sidebar-project-add-action[aria-expanded="true"]');
    expect(css).toContain(".sidebar-row:hover .sidebar-row-action");
  });

  it("loads workspace sessions on demand with an Agent-partitioned stale-while-revalidate cache", () => {
    const bootstrap = catalog.slice(catalog.indexOf("useEffect(() => {"), catalog.indexOf("  return {", catalog.indexOf("void loadProjects(activeAgentRef.current")));
    expect(bootstrap).toContain("void loadProjects(activeAgentRef.current");
    expect(bootstrap).not.toContain("listSessions()");
    expect(catalog).toContain("const [initialWorkspaceCache] = useState(readAgentWorkspaceCache)");
    expect(catalog).toContain("writeAgentWorkspaceCache(cache)");
    expect(sessionDeletion).toContain("确定归档 Codex 会话");
    expect(catalog).toContain("workspaceCacheRef.current.agents[agentType]");
    expect(catalog).toContain("sidebarScrollTop: sidebarScrollRef.current?.scrollTop");
    expect(catalog).toContain("const activeSessionId = selectedSessionIdRef.current");
    expect(catalog).toContain("const activeProjectId = selectedProjectIdRef.current");
    expect(catalog).toContain("const cachedProjectIds = new Set(");
    expect(catalog).toContain("cachedProjectIds.add(restoredProjectId)");
    expect(catalog).toContain("invalid.has(projectId) || loadingProjectIdsRef.current.has(projectId)");
    expect(catalog).toContain("void loadSessions(projectId, { refresh: true, background: true })");
    expect(app).toContain('agentType === "codex"');
    expect(app).toContain("project?.canCreateSession !== false");
    expect(app).toContain("const shouldRefresh = shouldRefreshWorkspaceSessions(");
    expect(app).toContain("refresh: shouldRefresh, background: hasCache");
    expect(app).toContain("loadSessions(projectId, { refresh: true, background: true })");
    expect(directory).toContain("正在加载会话...");
    expect(directory).toContain("会话加载失败");
    expect(directory).toContain("workspaceNextCursor && !workspaceLoading");
    expect(directory).toContain("nextCursor && !isProjectLoading");
    expect(catalog).toContain("limit: 20");
    expect(directory).toContain("project.canCreateSession === false");
    expect(directory).toContain("<History size={13}");
    expect(directory).toContain("project.canCreateSession !== false && (");
    expect(directory).toContain("manySession && !mobileDrawer");
    expect(directory).toContain('data-sidebar-project-id={project.id}');
    expect(directory).toContain("if (mobileDrawer) {");
    expect(directory).toContain("loadSessions(projectId, { cursor: nextCursor })");
  });

  it("lets expanded session trees grow vertically while keeping row actions within the sidebar", () => {
    const disclosure = directory.slice(directory.indexOf("{/* Sessions under this project"), directory.indexOf('className="sidebar-project-sessions"'));
    expect(disclosure).toContain('gridTemplateColumns: "minmax(0, 1fr)"');
    expect(disclosure).toContain('gridTemplateRows: isExpanded ? "minmax(0, 1fr)" : "minmax(0, 0fr)"');
    expect(disclosure).toContain('overflow: "clip"');
    expect(disclosure).not.toContain("maxHeight");
  });

  it("expands all projects without expanding their child sessions", () => {
    expect(app).toContain("const handleCollapseAllSessions = () =>");
    expect(app).toContain("setExpandedProjects(new Set())");
    expect(app).toContain("projectSessionDisclosure.collapseAll()");
    expect(app).toContain("const handleExpandAllSessions = () =>");
    expect(app).toContain("setExpandedProjects(new Set(projectIds))");
    expect(app).toContain('title={allProjectsCollapsed ? "展开全部目录" : "折叠全部目录"}');
    expect(app).toContain("disabled={collapsibleProjectIds.length === 0}");
    expect(directory).toContain("aria-expanded={isExpanded}");
    expect(app).toContain('d="m17 11-5-5-5 5"');
    expect(app).toContain('d="m7 13 5 5 5-5"');
    expect(app).not.toContain('["全部折叠", handleCollapseAllBotGroups');
    expect(app).not.toContain('["逐层展开", handleExpandNextBotGroup');
    expect(app).not.toContain('["全部展开", handleExpandAllBotGroups');
  });

  it("removes Agent grouping and redundant runtime marks from the workspace tree", () => {
    expect(directory).toContain('className="sidebar-project-sessions"');
    expect(app).not.toContain("groupByBot");
    expect(app).not.toContain("sidebar-agent-group");
    expect(app).not.toContain("sidebar-runtime-mark");
    expect(css).not.toContain("sidebar-project-sessions.is-grouped");
    expect(css).not.toContain(".sidebar-agent-group");
  });

  it("keeps session pinning and deletion beside the session title", () => {
    const sessionButton = sessionRow.indexOf('className="sidebar-session-button"');
    const pinButton = sessionRow.indexOf('className={`sidebar-session-pin sidebar-row-action', sessionButton);
    const deleteButton = sessionRow.indexOf('className="sidebar-session-delete sidebar-row-action', sessionButton);
    expect(pinButton).toBeGreaterThan(sessionButton);
    expect(deleteButton).toBeGreaterThan(-1);
    expect(deleteButton).toBeGreaterThan(pinButton);
    expect(sessionRow).toContain("<Pin");
    expect(sessionRow).toContain("<Trash2");
    expect(app.match(/onPin=/g)).toHaveLength(3);
    expect(app).toContain("onPin={child ? undefined : () => togglePinnedSession(session.id)}");
    expect(app).toContain("onPin={session.parentSessionId ? undefined : () => togglePinnedSession(session.id)}");
    expect(directory.indexOf('className="sidebar-pinned-section"')).toBeLessThan(directory.indexOf("{orderedSidebarProjects.map((project) =>"));
    expect(directory).toContain("pinnedRootSessions.map(({ projectId, session }) => renderProjectSession(session, projectId))");
    expect(directory).toContain("(session) => !pinnedSessionIdSet.has(session.id)");
    expect(directory).toContain("projSessions.map((session) => renderProjectSession(session, project.id))");
    expect(searchState).toContain("sortPinnedSessionsFirst(");
    expect(removal).toContain("removePinnedSessions(removal.removedIds)");
    expect(app).not.toContain("window.confirm(");
    expect(app).toContain("sessionDeletionConfirmation(sessionDeleteRequest.session)");
    expect(removal).toContain("const confirmDeleteSession = async () =>");
    expect(removal).toContain("removeSessionFromCollections(");
    expect(removal).toContain("removeSessionIdsFromWorkspacePartition(partition, removal.removedIds)");
    expect(removal).toContain("sessionsByProjectRef.current");
    expect(removal).toContain("childSessionsByParentRef.current");
    expect(removal).toContain("invalidateProjectSessions(agentType, ownerProjectId)");
    expect(catalog).toContain("writeAgentWorkspaceCache(cache)");
    expect(app).toContain("requestDeleteSession(session, anchor)");
    expect(app).toContain('deleteLabel={child ? "删除子会话" : undefined}');
    expect(app).toContain("<SidebarDeleteConfirmation");
    expect(deleteConfirmation).toContain('role="alertdialog"');
    expect(css).toContain(".sidebar-session-pin,");
    expect(css).toContain('.sidebar-session-pin[aria-pressed="true"]');
    expect(css).toContain(".sidebar-pinned-section");
    expect(css).toContain(".sidebar-session-delete");
    expect(css).not.toContain(".sidebar-session-row > .sidebar-runtime-mark");
  });

  it("keeps project deletion desktop-only for valid rows and offers invalid-workspace deletion everywhere", () => {
    const projectDeleteStart = directory.indexOf('{activeAgent === "customer-agent" && !webShell && !isInvalid && project.canCreateSession !== false ? (');
    const projectDeleteEnd = directory.indexOf('className="sidebar-runtime-create', projectDeleteStart);
    const projectDeleteButton = directory.slice(projectDeleteStart, projectDeleteEnd);

    expect(projectDeleteStart).toBeGreaterThan(-1);
    expect(projectDeleteButton).toContain('activeAgent === "customer-agent"');
    expect(projectDeleteButton).toContain("project.canCreateSession !== false");
    expect(projectDeleteButton).toContain('aria-label={`删除目录：${project.name}`}');
    expect(projectDeleteButton).toContain("sidebar-project-delete");
    expect(projectDeleteButton).toContain("<SidebarDeleteIcon />");
    expect(projectDeleteButton).toContain("isInvalid ? (");
    expect(projectDeleteButton).toContain("requestInvalidWorkspaceDelete(project, e.currentTarget)");
    expect(projectDeleteButton).toContain('aria-label={`删除失效目录：${project.name}`}');
    expect(projectDeleteButton).not.toContain(">×</button>");
    expect(removal).toContain("const confirmInvalidWorkspaceDelete = async () =>");
    expect(css).toContain(".sidebar-project-row .sidebar-row-action {");
    expect(css).toContain(".sidebar-project-row .sidebar-project-delete svg {");
  });

  it("sinks invalid directories to the end of the sidebar list", () => {
    expect(app).toContain("const orderedSidebarProjects = [");
    expect(directory).toContain("{orderedSidebarProjects.map((project) => {");
    expect(app).toContain("...sidebarProjects.filter((project) => !invalidProjectIds.has(project.id)),");
    expect(app.indexOf("orderedSidebarProjects={orderedSidebarProjects}")).toBeGreaterThan(
      app.indexOf("const orderedSidebarProjects = ["),
    );
  });

  it("shows external occupancy and semantic status markers in detail mode", () => {
    expect(app).not.toContain("sidebar-runtime-mark--${session.agentType}");
    expect(sessionRow).toContain("<LockKeyhole");
    expect(sessionRow).toContain('aria-label="原客户端正在使用，只读"');
    expect(sessionRow).not.toContain(">占用</span>");
    expect(app).not.toContain(">外部占用</span>");
    expect(app).toContain("message.askUser && !message.askUser.answered");
    expect(app).toContain("getSidebarSessionVisualState");
    expect(sessionRow).toContain("<SessionStatusDot session={session}");
    expect(css).toContain(".sidebar-status-dot.is-needs-input");
    expect(css).toContain(".sidebar-status-dot.is-running");
    expect(css).toContain(".sidebar-status-dot.is-completed");
    expect(css).toContain(".sidebar-status-dot.is-error");
    expect(css).toContain("@keyframes sidebarStatusBlink");
    expect(css).toContain("--sidebar-status-color: var(--danger)");
    expect(css).toContain("--sidebar-status-color: var(--success)");
    expect(css).toContain("--sidebar-status-color: var(--accent)");
    expect(css).toContain("--sidebar-status-color: var(--status-error)");
    expect(css).not.toContain(".sidebar-status-dot.is-selected");
  });

  it("keeps disclosure chevrons in message history and out of project rows", () => {
    const projectButton = directory.slice(
      directory.indexOf('className="sidebar-project-button"'),
      directory.indexOf('{activeAgent === "customer-agent" && !webShell && ('),
    );
    expect(projectButton).not.toContain("sidebar-tree-disclosure");
    expect(projectButton).not.toContain('d="m9 18 6-6-6-6"');
    expect(projectButton).toContain('d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20');
    expect(projectButton).toContain('d="M22 19a2 2 0 0 1-2 2H4');
    expect(app).not.toContain('className="sidebar-agent-group"');
    expect(sessionRow).toContain("SessionDisclosureButton");
    expect(sessionDisclosure).toContain("<ChevronRight");
    expect(app).not.toContain('<line x1="9" y1="14" x2="15" y2="14"/>');
    expect(css).toContain(".sidebar-session-disclosure.is-expanded");
  });

  it("derives sidebar colors from the active skin and removes the grouped preference", () => {
    const start = css.indexOf("/* ── AgentRoam conversation drawer ── */");
    const end = css.indexOf("/* ── Settings and appearance ── */", start);
    const sidebarCss = css.slice(start, end);
    expect(sidebarCss).toContain("var(--bg-surface)");
    expect(sidebarCss).toContain("var(--accent)");
    expect(sidebarCss).toContain("var(--warning)");
    expect(sidebarCss).not.toMatch(/#[0-9a-f]{3,8}/i);
    expect(uiStore).not.toContain("groupByBot");
    expect(uiStore).toContain("UI_PREFERENCES_VERSION = 4");
    expect(uiStore).toContain("version: UI_PREFERENCES_VERSION");
  });

  it("keeps directory paths and session metadata out of the visible rows", () => {
    const projectButton = directory.slice(
      directory.indexOf('className="sidebar-project-button"'),
      directory.indexOf('{activeAgent === "customer-agent"'),
    );
    expect(projectButton).toContain("{project.name}");
    expect(projectButton).toContain("project.description}");
    expect(projectButton).not.toContain(">{project.description}<");
    expect(app).not.toContain("sidebar-project-session-count");
    expect(app).not.toContain("projectSessions.length} 个会话");
    expect(sessionRow).not.toContain("sourceLabel");
    expect(sessionRow).not.toContain("created");
    expect(sessionRow).not.toContain("updated");
    expect(sessionRow).not.toContain("messageCount");
    expect(sessionRow).not.toContain("sidebar-session-meta");
  });



  it("offers directory refresh feedback before importing a directory", () => {
    const refresh = app.indexOf('<SidebarRefreshButton');
    expect(refresh).toBeGreaterThan(-1);
    expect(refresh).toBeLessThan(app.indexOf('aria-label="导入目录"'));
    expect(app).toContain('onRefresh={() => void loadProjects(activeAgent, { refresh: true })}');
    expect(app).toContain('loading={workspaceLoading}');
  });


  it("renders sidebar action feedback as a page-level toast portal without shifting the list", () => {
    const sidebarStart = app.indexOf('<aside\n        className="app-sidebar"');
    const sidebarEnd = app.indexOf("</aside>", sidebarStart);
    const notice = app.indexOf("<SessionToasts ");
    expect(notice).toBeGreaterThan(sidebarEnd);
    expect(toasts).toContain("position: \"fixed\"");
    expect(toasts).toContain("{toasts.map((toast) => (");
    expect(toasts).toContain("toast.type === 'success'");
    expect(css).toContain(".app-action-notice.is-error");
  });
});
