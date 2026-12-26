import { contextBridge, ipcRenderer } from "electron";

// Hidden WebRTC capture page signaling (desktop live real-time stream).
contextBridge.exposeInMainWorld("webrtcLiveApi", {
  send: (message: unknown) => ipcRenderer.send("webrtc-live:signal", message),
  onSignal: (callback: (message: unknown) => void): (() => void) => {
    const handler = (_event: unknown, message: unknown) => callback(message);
    ipcRenderer.on("webrtc-live:signal", handler);
    return () => ipcRenderer.removeListener("webrtc-live:signal", handler);
  },
});

// Persistent pub/sub for agent events — registered once at module load so
// listeners survive across user sends and receive cron-fired events too.
const agentEventBus = new Set<(event: unknown) => void>();
ipcRenderer.on("agent:event", (_ipcEvent, data) => {
  for (const fn of agentEventBus) fn(data);
});

contextBridge.exposeInMainWorld("desktopDeviceApi", {
  getUpdateStatus: () => ipcRenderer.invoke("update:get-status"),
  checkForUpdate: () => ipcRenderer.invoke("update:check"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  onUpdateStatus: (callback: (status: unknown) => void): (() => void) => {
    const handler = (_event: unknown, status: unknown) => callback(status);
    ipcRenderer.on("update:status", handler);
    return () => ipcRenderer.removeListener("update:status", handler);
  },
  // Window control (hide → background voice-wake mode, show → restore)
  hideWindow: () => ipcRenderer.invoke("window:hide"),
  showWindow: () => ipcRenderer.invoke("window:show"),
  isWindowVisible: () => ipcRenderer.invoke("window:isVisible"),
  openNewSessionWindow: (options: { agentType: string; workspacePath?: string }) => ipcRenderer.invoke("window:new-session", options),
  openVideoWindow: (options: unknown): Promise<void> => ipcRenderer.invoke("window:open-video", options),
  setNotificationVisible: (target: { sessionId?: string; taskId?: string }) => ipcRenderer.invoke("notification:visible", target),
  notificationRead: (id: string, scope?: { serviceId: string; ownerId: string }) => ipcRenderer.invoke("notification:read", id, scope),
  onNotificationOpen: (callback: (target: { sessionId?: string; taskId?: string; questionId?: string }) => void) => {
    const handler = (_event: unknown, target: { sessionId?: string; taskId?: string; questionId?: string }) => callback(target);
    ipcRenderer.on("notification:open", handler);
    return () => ipcRenderer.removeListener("notification:open", handler);
  },
  // 用系统浏览器打开链接
  openExternal: (url: string) => ipcRenderer.invoke("shell:open-external", url),
  showLinkContextMenu: (url: string): Promise<void> => ipcRenderer.invoke("link:show-context-menu", url),
  notifyTaskCompletion: (notification: unknown, preferences: unknown) =>
    ipcRenderer.invoke("task-notification:show", notification, preferences),

  // Native wake-word listener (macOS Speech framework; works without Google services)
  wakeStart: (wakeWord: string) => ipcRenderer.invoke("wake:start", wakeWord),
  wakeStop: () => ipcRenderer.invoke("wake:stop"),
  onWake: (callback: (heard: string) => void): (() => void) => {
    const handler = (_e: unknown, heard: string) => callback(heard);
    ipcRenderer.on("wake:trigger", handler);
    return () => ipcRenderer.removeListener("wake:trigger", handler);
  },
  // Voice command captured right after the wake word fired
  onWakeCommand: (callback: (payload: { text: string }) => void): (() => void) => {
    const handler = (_e: unknown, payload: { text: string }) => callback(payload);
    ipcRenderer.on("wake:command", handler);
    return () => ipcRenderer.removeListener("wake:command", handler);
  },
  // Two-way voice conversation: follow-up utterances become commands
  // without the wake word while conversation mode is on.
  wakeConversation: (on: boolean) => ipcRenderer.invoke("wake:conversation", on),

  // Native one-shot dictation for the chat input.
  dictationStart: () => ipcRenderer.invoke("dictation:start"),
  dictationStop: () => ipcRenderer.invoke("dictation:stop"),
  onDictation: (callback: (payload: { text: string; isFinal: boolean }) => void): (() => void) => {
    const handler = (_e: unknown, payload: { text: string; isFinal: boolean }) => callback(payload);
    ipcRenderer.on("dictation:result", handler);
    return () => ipcRenderer.removeListener("dictation:result", handler);
  },
  onDictationError: (callback: (message: string) => void): (() => void) => {
    const handler = (_e: unknown, message: string) => callback(message);
    ipcRenderer.on("dictation:error", handler);
    return () => ipcRenderer.removeListener("dictation:error", handler);
  },

  // Agent control
  run: (input: string, sessionId: string, agentIds?: string[], agentName?: string, images?: string[], nativeOptions?: unknown) =>
    ipcRenderer.invoke("agent:run", input, sessionId, agentIds, agentName, images, nativeOptions),
  listAgentModels: (agentType: string) => ipcRenderer.invoke("agent:list-models", agentType),
  steer: (input: string, sessionId: string, agentName?: string) =>
    ipcRenderer.invoke("agent:steer", input, sessionId, agentName),
  abort: (sessionId?: string) => ipcRenderer.invoke("agent:abort", sessionId),
  answerQuestion: (questionId: string, answer: string, selectedIndices?: number[]) =>
    ipcRenderer.invoke("agent:answer-question", questionId, answer, selectedIndices),
  onEvent: (callback: (event: unknown) => void): (() => void) => {
    agentEventBus.add(callback);
    return () => agentEventBus.delete(callback);
  },

  // Settings
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (settings: Record<string, unknown>) => ipcRenderer.invoke("settings:save", settings),
  setActiveProfile: (profileId: string) => ipcRenderer.invoke("settings:setActiveProfile", profileId),
  listToolPolicies: () => ipcRenderer.invoke("tool-policies:list"),
  saveToolPolicy: (policy: Record<string, unknown>, exists: boolean) => ipcRenderer.invoke("tool-policies:save", policy, exists),
  deleteToolPolicy: (policyId: string) => ipcRenderer.invoke("tool-policies:delete", policyId),

  // Projects
  listProjects: () => ipcRenderer.invoke("projects:list"),
  getProject: (id: string) => ipcRenderer.invoke("projects:get", id),
  createProject: (name: string, description?: string) => ipcRenderer.invoke("projects:create", { name, description }),
  updateProject: (id: string, update: Record<string, unknown>) => ipcRenderer.invoke("projects:update", id, update),
  deleteProject: (id: string) => ipcRenderer.invoke("projects:delete", id),
  checkProjectPath: (path: string) => ipcRenderer.invoke("projects:checkPath", path),
  listProjectRoots: async () => [],
  getProjectPickerLocation: async () => ({ roots: [], initialPath: "" }),
  listProjectDirectories: async (_path: string) => [],

  // Sessions
  listSessions: (projectId?: string) => ipcRenderer.invoke("sessions:list", projectId),
  listAgentWorkspaces: (agentType: string, query?: Record<string, unknown>) =>
    ipcRenderer.invoke("workspaces:list", agentType, query),
  importAgentWorkspace: (agentType: string, path: string, name?: string) =>
    ipcRenderer.invoke("workspaces:import", agentType, path, name),
  listAgentWorkspaceSessions: (agentType: string, workspaceId: string, query?: Record<string, unknown>) =>
    ipcRenderer.invoke("workspaces:listSessions", agentType, workspaceId, query),
  listChildSessions: (parentId: string) => ipcRenderer.invoke("sessions:listChildren", parentId),
  getSession: (id: string, query?: { before?: string; after?: string; anchor?: string; limit?: number; view?: "core" | "trace"; revision?: string; turnId?: string }) =>
    ipcRenderer.invoke("sessions:get", id, query),
  getSessionToolResult: (id: string, ref: { turnId: string; itemId: string; revision: string }) =>
    ipcRenderer.invoke("sessions:getToolResult", id, ref),
  getSessionQueryIndex: (id: string) => ipcRenderer.invoke("sessions:getQueryIndex", id),
  setSessionPermissionMode: (id: string, mode: "request-approval" | "auto-approval" | "full-access") =>
    ipcRenderer.invoke("sessions:setPermissionMode", id, mode),
  getSessionGoals: (id: string) => ipcRenderer.invoke("sessions:getGoals", id),
  enqueueSessionGoal: (id: string, objective: string, sourceMessageId?: string) =>
    ipcRenderer.invoke("sessions:enqueueGoal", id, objective, sourceMessageId),
  reorderSessionGoals: (id: string, orderedIds: string[]) =>
    ipcRenderer.invoke("sessions:reorderGoals", id, orderedIds),
  cancelSessionGoal: (id: string, goalId: string) =>
    ipcRenderer.invoke("sessions:cancelGoal", id, goalId),
  enqueueSessionMessage: (
    id: string,
    message: { sourceMessageId: string; content: string; images?: string[]; agentIds?: string[]; agentName?: string },
  ) => ipcRenderer.invoke("sessions:enqueueMessage", id, message),
  updateSessionMessage: (id: string, messageId: string, content: string) =>
    ipcRenderer.invoke("sessions:updateMessage", id, messageId, content),
  reorderSessionMessages: (id: string, orderedIds: string[]) =>
    ipcRenderer.invoke("sessions:reorderMessages", id, orderedIds),
  cancelSessionMessage: (id: string, messageId: string) =>
    ipcRenderer.invoke("sessions:cancelMessage", id, messageId),
  steerSessionMessage: (id: string, messageId: string) =>
    ipcRenderer.invoke("sessions:steerMessage", id, messageId),
  handoffSession: (id: string) => ipcRenderer.invoke("sessions:handoff", id),
  releaseCodexSession: (id: string) => ipcRenderer.invoke("sessions:releaseCodex", id),
  createSession: (title: string, projectId?: string, agentType = "customer-agent", cwd?: string, createWorktree?: boolean) =>
    ipcRenderer.invoke("sessions:create", title, projectId, agentType, cwd, createWorktree),
  forkSession: (id: string) => ipcRenderer.invoke("sessions:fork", id),
  deleteSession: (id: string) => ipcRenderer.invoke("sessions:delete", id),
  refreshSessions: (projectId?: string) => ipcRenderer.invoke("sessions:refresh", projectId),
  getRuntimeHealth: () => ipcRenderer.invoke("sessions:runtimeHealth"),

  // Memory
  listMemories: () => ipcRenderer.invoke("memory:list"),
  getMemory: (name: string) => ipcRenderer.invoke("memory:get", name),
  setMemory: (entry: Record<string, unknown>) => ipcRenderer.invoke("memory:set", entry),
  deleteMemory: (name: string, scope?: import("@agent/core").MemoryScopeRef) => ipcRenderer.invoke("memory:delete", name, scope),
  searchMemories: (query: string) => ipcRenderer.invoke("memory:search", query),

  // MCP Servers
  mcpList: () => ipcRenderer.invoke("mcp:list"),
  mcpSave: (server: Record<string, unknown>) => ipcRenderer.invoke("mcp:save", server),
  mcpDelete: (id: string) => ipcRenderer.invoke("mcp:delete", id),
  mcpSetEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke("mcp:setEnabled", id, enabled),
  mcpProbe: (server: Record<string, unknown>) => ipcRenderer.invoke("mcp:probe", server),

  // LSP Servers
  lspList: () => ipcRenderer.invoke("lsp:list"),
  lspSave: (config: Record<string, unknown>) => ipcRenderer.invoke("lsp:save", config),
  lspDelete: (id: string) => ipcRenderer.invoke("lsp:delete", id),
  lspSetEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke("lsp:setEnabled", id, enabled),

  // Skills
  listSkills: () => ipcRenderer.invoke("skills:list"),
  saveSkill: (skill: Record<string, unknown>) => ipcRenderer.invoke("skills:save", skill),
  deleteSkill: (name: string) => ipcRenderer.invoke("skills:delete", name),
  setSkillEnabled: (name: string, enabled: boolean) => ipcRenderer.invoke("skills:set-enabled", name, enabled),
  importSkill: () => ipcRenderer.invoke("skills:import"),

  // Upload
  listUploads: () => ipcRenderer.invoke("upload:list"),
  getUpload: (id: string) => ipcRenderer.invoke("upload:get", id),
  saveUpload: (entry: Record<string, unknown>) => ipcRenderer.invoke("upload:save", entry),
  deleteUpload: (id: string) => ipcRenderer.invoke("upload:delete", id),

  // File operations
  openFileDialog: () => ipcRenderer.invoke("file:dialog:open"),
  showDirectoryContextMenu: (path: string) => ipcRenderer.invoke("directory:show-context-menu", path),
  showFileContextMenu: (path: string, options?: { label?: string; line?: number }): Promise<{ shown: true }> => options === undefined
    ? ipcRenderer.invoke("file:show-context-menu", path)
    : ipcRenderer.invoke("file:show-context-menu", path, options),
  artifactFileAction: (path: string, action: "reveal" | "open-with" | "open-default"): Promise<void> =>
    ipcRenderer.invoke("file:artifact-action", path, action),
  fileWorkspaceRequest: (method: string, params?: Record<string, unknown>) =>
    ipcRenderer.invoke("file-workspace:request", method, params),
  getWorkspaceGitHead: (path: string, refresh?: boolean) =>
    ipcRenderer.invoke("file-workspace:git-head", path, refresh),
  onFileWorkspaceEvent: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on("file-workspace:event", handler);
    return () => ipcRenderer.removeListener("file-workspace:event", handler);
  },
  readFile: (path: string) => ipcRenderer.invoke("file:read", path),
  writeFile: (path: string, content: string) => ipcRenderer.invoke("file:write", path, content),
  setProjectWorkingDir: (path: string) => ipcRenderer.invoke("project:set-working-dir", path),

  // Agent Definitions
  listAgentDefs: () => ipcRenderer.invoke("agentdef:list"),
  getAgentDef: (id: string) => ipcRenderer.invoke("agentdef:get", id),
  createAgentDef: (data: Record<string, unknown>) => ipcRenderer.invoke("agentdef:create", data),
  updateAgentDef: (id: string, update: Record<string, unknown>) => ipcRenderer.invoke("agentdef:update", id, update),
  deleteAgentDef: (id: string) => ipcRenderer.invoke("agentdef:delete", id),
  setActiveAgentDef: (id: string) => ipcRenderer.invoke("agentdef:setActive", id),

  // Cron (scheduled tasks)
  cronCreate: (cron: string, prompt: string, options?: Record<string, unknown>) =>
    ipcRenderer.invoke("cron:create", cron, prompt, options),
  cronPause: (id: string) => ipcRenderer.invoke("cron:pause", id),
  cronResume: (id: string) => ipcRenderer.invoke("cron:resume", id),
  cronDelete: (id: string) => ipcRenderer.invoke("cron:delete", id),
  cronDeleteAll: () => ipcRenderer.invoke("cron:delete-all"),
  cronList: () => ipcRenderer.invoke("cron:list"),

  // AI Hub (embedded multi-AI web aggregation)
  hubGetConfig: () => ipcRenderer.invoke("hub:get-config"),
  hubSetConfig: (raw: unknown) => ipcRenderer.invoke("hub:set-config", raw),
  hubOpenSite: (siteId: string, conversationId?: string) => ipcRenderer.invoke("hub:open", siteId, conversationId),
  hubCloseSite: (siteId: string, conversationId?: string) => ipcRenderer.invoke("hub:close", siteId, conversationId),
  hubHideAll: () => ipcRenderer.invoke("hub:hide-all"),
  hubSetBounds: (panes: Array<{ siteId: string; conversationId?: string; x: number; y: number; width: number; height: number }>) =>
    ipcRenderer.invoke("hub:set-bounds", panes),
  hubReload: (siteId: string, conversationId?: string) => ipcRenderer.invoke("hub:reload", siteId, conversationId),
  hubBroadcast: (text: string, siteIds: string[], images: string[] = []) => ipcRenderer.invoke("hub:broadcast", text, siteIds, images),
  onHubEvent: (callback: (event: unknown) => void): (() => void) => {
    const handler = (_event: unknown, data: unknown) => callback(data);
    ipcRenderer.on("hub:event", handler);
    return () => ipcRenderer.removeListener("hub:event", handler);
  },

  taskPageOpen: (paneId: string, url: string) => ipcRenderer.invoke("task-page:open", paneId, url),
  taskPageSetBounds: (paneId: string, rect: { x: number; y: number; width: number; height: number } | null) =>
    ipcRenderer.invoke("task-page:set-bounds", paneId, rect),
  taskPageReload: (paneId: string) => ipcRenderer.invoke("task-page:reload", paneId),
  taskPageClose: (paneId: string) => ipcRenderer.invoke("task-page:close", paneId),

  // AI Hub 浏览器 Profile 导入 + 托管 Google 重登录（只传固定来源 id，不传路径）
  hubListProfileSources: () => ipcRenderer.invoke("hub:list-profile-sources"),
  hubImportProfile: (sourceId: string) => ipcRenderer.invoke("hub:import-profile", sourceId),
  hubGetProfileImportStatus: () => ipcRenderer.invoke("hub:get-profile-import-status"),
  hubRestartAfterProfileImport: () => ipcRenderer.invoke("hub:restart-after-profile-import"),
  hubOpenChrome: (siteId: string) => ipcRenderer.invoke("hub:open-chrome", siteId),
  hubChromeStatus: () => ipcRenderer.invoke("hub:chrome-status"),
  hubChromeResume: () => ipcRenderer.invoke("hub:chrome-resume"),
  hubChromeConversation: (siteId: string) => ipcRenderer.invoke("hub:chrome-conversation", siteId),
  hubChromeFrame: (siteId: string) => ipcRenderer.invoke("hub:chrome-frame", siteId),
  hubChromeCopyPairing: () => ipcRenderer.invoke("hub:chrome-copy-pairing"),
  hubChromeInstallExtension: () => ipcRenderer.invoke("hub:chrome-install-extension"),
  hubChromeRevealExtension: () => ipcRenderer.invoke("hub:chrome-reveal-extension"),
  hubChromeInput: (siteId: string, input: unknown) => ipcRenderer.invoke("hub:chrome-input", siteId, input),
  onHubChromeEvent: (callback: (event: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: unknown) => callback(event);
    ipcRenderer.on("hub:chrome-event", listener);
    return () => ipcRenderer.removeListener("hub:chrome-event", listener);
  },

  // Desktop live view (screen capture + remote control)
  desktopUnlockStatus: () => ipcRenderer.invoke("desktop-unlock:status"),
  desktopUnlockSetEnabled: (enabled: boolean) => ipcRenderer.invoke("desktop-unlock:set-enabled", enabled),
  desktopUnlockSave: (password: string) => ipcRenderer.invoke("desktop-unlock:save", password),
  desktopUnlockRemove: () => ipcRenderer.invoke("desktop-unlock:remove"),
  desktopLiveSetup: () => ipcRenderer.invoke("desktop-live:setup"),
  desktopLiveRecheck: () => ipcRenderer.invoke("desktop-live:recheck"),
  desktopLiveOpenPermission: (permission: "screen" | "accessibility") => ipcRenderer.invoke("desktop-live:open-permission", permission),
  desktopLiveRestart: () => ipcRenderer.invoke("desktop-live:restart"),
  desktopLiveGetStatus: () => ipcRenderer.invoke("desktop-live:get-status"),
  desktopLiveSetEnabled: (enabled: boolean) => ipcRenderer.invoke("desktop-live:set-enabled", enabled),
  desktopLiveGetDisplays: () => ipcRenderer.invoke("desktop-live:get-displays"),
  desktopLiveSetDisplay: (displayId: string | null) => ipcRenderer.invoke("desktop-live:set-display", displayId),
  onDesktopLiveStatus: (callback: (status: unknown) => void): (() => void) => {
    const handler = (_event: unknown, status: unknown) => callback(status);
    ipcRenderer.on("desktop-live:status", handler);
    return () => ipcRenderer.removeListener("desktop-live:status", handler);
  },

  // Global wake shortcut: main has already shown/focused the window
  onWakeAiHub: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("app:wake-aihub", handler);
    return () => ipcRenderer.removeListener("app:wake-aihub", handler);
  },
});

// Fixed transport capability; credentials and service discovery stay in main.
contextBridge.exposeInMainWorld("sharedServiceApi", {
  status: () => ipcRenderer.invoke("service:status"),
  mobilePairing: (route?: string) => ipcRenderer.invoke("service:mobile-pairing", route),
  pairingRoutes: () => ipcRenderer.invoke("service:pairing-routes"),
  tunnelStatus: () => ipcRenderer.invoke("service:tunnel-status"),
  connectTunnel: () => ipcRenderer.invoke("service:tunnel-connect"),
  bootstrapStatus: () => ipcRenderer.invoke("service:bootstrap-status"),
  prepareRuntime: () => ipcRenderer.invoke("service:bootstrap"),
  select: (id: string) => ipcRenderer.invoke("service:select", id),
  cloudAccountStatus: () => ipcRenderer.invoke("service:cloud-account-status"),
  cloudAccountLogin: (serverUrl: string) => ipcRenderer.invoke("service:cloud-account-login", serverUrl),
  cloudAccountLogout: () => ipcRenderer.invoke("service:cloud-account-logout"),
  request: (path: string, method: string, body?: string | ArrayBuffer) => ipcRenderer.invoke("service:request", path, method, body),
  stream: (id: string, path: string, lastEventId: string) => ipcRenderer.invoke("service:stream", id, path, lastEventId),
  stop: (id: string) => ipcRenderer.invoke("service:stream-stop", id),
  terminalSocket: {
    open: (id: string, mode?: "terminal" | "desktop-preview") => ipcRenderer.invoke("service:terminal-open", id, mode),
    send: (id: string, data: string | Uint8Array) => ipcRenderer.invoke("service:terminal-send", id, data),
    close: (id: string) => ipcRenderer.invoke("service:terminal-stop", id),
    onFrame: (callback: (frame: unknown) => void) => {
      const listener = (_event: unknown, frame: unknown) => callback(frame);
      ipcRenderer.on("service:terminal-frame", listener);
      return () => ipcRenderer.removeListener("service:terminal-frame", listener);
    },
  },
  onFrame: (callback: (frame: unknown) => void) => {
    const listener = (_event: unknown, frame: unknown) => callback(frame);
    ipcRenderer.on("service:stream-frame", listener);
    return () => ipcRenderer.removeListener("service:stream-frame", listener);
  },
});

// Renderer-side global errors are reported into the main process's daily
// log file (see client-log:report in main/index.ts).
contextBridge.exposeInMainWorld("clientLogApi", {
  report: (payload: unknown) => ipcRenderer.invoke("client-log:report", payload),
});
