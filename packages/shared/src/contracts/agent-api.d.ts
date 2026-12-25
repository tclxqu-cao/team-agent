import type { MemoryScopeRef, ModelBalanceQuery, SessionForkPoint } from "@agent/core";
import type { CreateParallelSessionsInput, ParallelSessionGroup, SessionMessageRunOptions } from "@agent/core";
export type { CreateParallelSessionsInput, SessionMessageRunOptions } from "@agent/core";
import type { AgentType } from "@agent/core";
export type { AgentType } from "@agent/core";
import type { RuntimeBackgroundJob, RuntimeBackgroundJobOutput, RuntimeBackgroundJobStopResult } from "@agent/native-runtime";
export type { RuntimeBackgroundJob, RuntimeBackgroundJobOutput, RuntimeBackgroundJobStopResult } from "@agent/native-runtime";
import type { CollaborationCommand } from "@agent/core/domain/collaboration/types";
export type { NativeGoalMutation, NativeGoalRef, NativeSessionGoal } from "@agent/native-runtime";
import type { NativeGoalMutation, NativeSessionGoal } from "@agent/native-runtime";
import type { BrowserLiveSessionView } from "@agent/core";
import type { WebBrowserMethod } from "@agent/core";
import type {
  FileWorkspaceEventMessage,
  FileWorkspaceMethod,
} from "@agent/core";
import type { LiveViewOwnershipState } from "@agent/core";
import type { ModelQuotaRequest, ModelQuotaResponse } from "./model-quota";

export interface LSPServerConfig {
  id: string;
  name: string;
  language: string;
  fileTypes: string[];
  command: string;
  args: string[];
  env?: Record<string, string>;
  enabled: boolean;
}

export interface MCPServer {
  id: string;
  name: string;
  transport: "stdio" | "sse" | "streamableHttp";
  // stdio
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // sse/remote
  url?: string;
  // custom HTTP headers (streamableHttp / authenticated sse)
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface CronTask {
  id: string;
  cron: string;
  prompt: string;
  createdAt: number;
  recurring: boolean;
  enabled: boolean;
  label?: string;
  sessionId?: string;
  nextFireAt?: number;
  lastFiredAt?: number;
}

export interface ModelProfile {
  id: string;
  name: string;
  provider: string;
  modelId: string;
  apiKey: string;
  baseUrl: string;
  maxOutputTokens?: number;
  requestTimeoutSeconds?: number;
  magpieConnectionId?: string;
  contextWindowTokens?: number;
  balanceQuery?: ModelBalanceQuery | null;
}

export interface MagpieModel {
  id: string;
  name: string;
}

export interface MagpieConnectionInput {
  connectionId?: string;
  legacyProfileId?: string;
  baseUrl: string;
  apiKey: string;
}

export interface ContextPlaceholder {
  key: string;
  description: string;
  defaultValue: string;
}

export interface AgentCapabilities {
  profileId: string;
  enabledTools: string[];
  enabledSkills: string[];
  enabledMCPServers: string[];
  /** Explicit none is distinct from legacy empty lists (all). */
  disableTools?: boolean;
  disableSkills?: boolean;
  disableMCPServers?: boolean;
}

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  contextPlaceholders: ContextPlaceholder[];
  capabilities: AgentCapabilities;
  isDefault: boolean;
  created: string;
  updated: string;
}

export interface TodoItem {
  id: string;
  title: string;
  agentName?: string;
  status: "pending" | "in-progress" | "completed";
}

export interface UpdateStatus {
  phase: "idle" | "checking" | "up-to-date" | "available" | "unavailable" | "downloading" | "installing" | "reconnecting" | "complete" | "failed";
  currentVersion: string;
  targetVersion?: string;
  checkedAt?: number;
  progress?: number;
  message?: string;
}

export interface SessionQueryIndexEntry {
  messageId: string;
  ordinal: number;
  preview: string;
  pageToken: string;
}

export interface SessionQueryIndex {
  sessionId: string;
  revision: string;
  totalQueries: number;
  entries: SessionQueryIndexEntry[];
}

export type NativeReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface RuntimeModelSelection {
  id: string;
  providerID?: string;
}

export interface RuntimeModelInfo {
  id: string;
  providerID?: string;
  providerDisplayName?: string;
  displayName?: string;
  description?: string;
  current?: boolean;
  reasoningEfforts?: NativeReasoningEffort[];
}

/** Per-run model/effort the composer pins onto native runtime turns. */
export type NativeRunOptions = SessionMessageRunOptions;

export interface NativeComposerCatalog {
  skills: Array<{ name: string; description: string; displayName?: string }>;
  files: string[];
}

export interface AgentWorkspace {
  agentType: AgentType;
  workspaceId: string;
  name: string;
  roots: string[];
  order: number;
  updatedAt?: string;
  source: "native" | "derived" | "imported";
  canCreateSession?: boolean;
}

export interface ImportAgentWorkspaceResult {
  workspace: AgentWorkspace;
  existing: boolean;
}

export interface WorkspacePage<T> {
  data: T[];
  nextCursor: string | null;
  watermark: string | null;
  stale?: boolean;
  refreshing?: boolean;
}
export type ToolPermissionMode = "request-approval" | "auto-approval" | "full-access";
export type SessionCompatibilityStatus = "checking" | "direct" | "migratable" | "incompatible";

export interface SessionCompatibility {
  status: SessionCompatibilityStatus;
  producerVersion?: string;
  readerVersion: string;
  formatKey?: string;
  reasonCode?: string;
  reason?: string;
}

export interface SessionGoal {
  id: string;
  sessionId: string;
  objective: string;
  status: "queued" | "active" | "completed" | "failed" | "cancelled";
  position: number;
  createdAt: number;
  updatedAt: number;
  sourceMessageId?: string;
  kind?: "goal" | "message";
  messagePayload?: {
    images?: string[];
    agentIds?: string[];
    agentName?: string;
  };
  iterations?: number;
  lastReason?: string;
}

export interface SessionGoalState {
  active: SessionGoal | null;
  queued: SessionGoal[];
  history: SessionGoal[];
}

/** 目标模式（thread goal）：每会话至多一个持久化目标，由服务端空闲续跑推进。 */
export interface ThreadGoalInfo {
  sessionId: string;
  objective: string;
  status: "active" | "paused" | "blocked" | "usage_limited" | "budget_limited" | "complete";
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedSessionSummary {
  completedAt?: string;
  id: string;
  agentType: AgentType;
  nativeSessionId: string;
  title: string;
  cwd: string;
  projectId?: string;
  parentSessionId?: string;
  created: string;
  updated: string;
  status: "idle" | "running" | "completed" | "failed";
  occupancy: "available" | "owned-by-customer-agent" | "owned-externally";
  sourceLabel: string;
  readOnly?: boolean;
  externalGuideSupported?: boolean;
  canResume: boolean;
  canDelete: boolean;
  permissionMode?: ToolPermissionMode;
  nativePermissions?: {
    currentValue: string;
    options: Array<{ value: string; label: string; description?: string }>;
  };
  nativeMode?: { currentValue: string; canChange: boolean; options: Array<{ value: string; label: string; description?: string }> };
  nativeGoalSupported?: boolean;
  nativeModelSelectionSupported?: boolean;
  occupancyRevision?: number;
  controller?: "web" | "desktop" | null;
  goalState?: SessionGoalState;
  messageQueueVersion?: 1;
  compatibility?: SessionCompatibility;
  migratedFrom?: string;
}

export type WorkspaceGitHead = { branch: string } | { detachedCommit: string } | null;

export interface RuntimeHealth {
  capabilities?: import("@agent/core").RuntimeCapabilities;
  agentType: AgentType;
  available: boolean;
  label: string;
  version?: string;
  error?: string;
}

export type ParallelConversation = ParallelSessionGroup<UnifiedSessionSummary>;

export interface AgentApi {
  getUpdateStatus(): Promise<UpdateStatus>;
  checkForUpdate(): Promise<UpdateStatus>;
  installUpdate(): Promise<UpdateStatus>;
  onUpdateStatus(callback: (status: UpdateStatus) => void): () => void;
  // Window control (hide → background voice-wake mode, show → restore)
  hideWindow(): Promise<void>;
  showWindow(): Promise<void>;
  isWindowVisible(): Promise<boolean>;
  openNewSessionWindow?(options: { agentType: AgentType; workspacePath?: string }): Promise<void>;
  openVideoWindow?(options: OpenVideoWindowOptions): Promise<void>;
  // Open a link in the system browser
  openExternal(url: string): Promise<{ ok: boolean }>;
  showLinkContextMenu?(url: string): Promise<void>;
  notifyTaskCompletion?(
    notification: import("@agent/core").TaskCompletionNotification,
    preferences: import("@agent/core").TaskNotificationPreferences,
  ): Promise<{ shown: boolean }>;
  // Native wake-word listener (macOS Speech framework)
  wakeStart(wakeWord: string): Promise<{ ok: boolean; reason?: string }>;
  wakeStop(): Promise<{ ok: boolean }>;
  onWake(callback: (heard: string) => void): () => void;
  // Voice command captured right after the wake word fired
  onWakeCommand(callback: (payload: { text: string }) => void): () => void;
  // Two-way voice conversation mode (follow-ups without wake word)
  wakeConversation(on: boolean): Promise<{ ok: boolean; conversation: boolean }>;
  // Native one-shot dictation for the chat input
  dictationStart(): Promise<{ ok: boolean; reason?: string }>;
  dictationStop(): Promise<{ ok: boolean }>;
  onDictation(callback: (payload: { text: string; isFinal: boolean }) => void): () => void;
  onDictationError(callback: (message: string) => void): () => void;
  uploadPromptFile?(file: File, signal: AbortSignal, progress: (sent: number) => void): Promise<import("@agent/core").UploadedPromptFile>;
  run(input: string, sessionId: string, agentIds?: string[], agentName?: string, images?: string[], nativeOptions?: NativeRunOptions): Promise<unknown[]>;
  listAgentModels(agentType: AgentType): Promise<{ agentType: AgentType; models: RuntimeModelInfo[]; supported?: boolean }>;
  syncSessionViews?(request: import("@agent/core").SessionViewSyncRequest): Promise<import("@agent/core").SessionViewPage>;
  collaboration(command: CollaborationCommand, options?: { signal?: AbortSignal }): Promise<unknown>;
  listPersonalAgents(options?: { signal?: AbortSignal }): Promise<import("./personal-agent").PersonalAgentDirectory>;
  openPersonalAgent(botId?: string, sessionId?: string): Promise<import("@agent/core/domain/supervision/types").MonitoredSession>;
  newPersonalAgentConversation(botId: string, title: string): Promise<import("@agent/core/domain/supervision/types").MonitoredSession>;
  listPersonalAgentConversations(botId: string, options?: { cursor?: string; signal?: AbortSignal }): Promise<import("./personal-agent").PersonalAgentConversationPage>;
  deletePersonalAgentConversation(botId: string, sessionId: string): Promise<{ deleted: true }>;
  getPersonalAgent(options?: { botId?: string; sessionId?: string; signal?: AbortSignal }): Promise<import("./personal-agent").PersonalAgentOverview>;
  createPersonalAgent(profile: import("./personal-agent").PersonalAgentProfile): Promise<{ bot: import("./personal-agent").PersonalAgentBot }>;
  deletePersonalAgent(botId: string): Promise<{ deleted: true }>;
  configurePersonalAgent(profile: import("./personal-agent").PersonalAgentProfile, previous: import("./personal-agent").PersonalAgentProfile, botId?: string): Promise<{ profile: import("./personal-agent").PersonalAgentProfile }>;
  calendarOverview?(input: { from: string; to: string }): Promise<import("@agent/core").CalendarOverview>;
  todoList?(query?: import("@agent/core").TodoListQuery): Promise<{ items: import("@agent/core").TodoDetail[]; cursor?: string }>;
  todoGet?(id: string): Promise<import("@agent/core").TodoDetail>;
  todoCommand?(command: import("@agent/core").TodoCommand, requestId: string): Promise<import("@agent/core").TodoDetail>;
  notificationList?(): Promise<{ items: import("@agent/core").PersistentNotification[] }>;
  notificationRead?(id: string, scope?: { serviceId: string; ownerId: string }): Promise<unknown>;
  setNotificationVisible?(target: { sessionId?: string; taskId?: string }): Promise<void>;
  onNotificationOpen?(callback: (target: { sessionId?: string; taskId?: string; questionId?: string }) => void): () => void;
  steer(input: string, sessionId: string, agentName?: string): Promise<boolean>;
  abort(sessionId?: string, trigger?: "button" | "keyboard", expectedRunId?: string): Promise<void>;
  answerQuestion(questionId: string, answer: string, selectedIndices?: number[]): Promise<boolean>;
  subscribe(): Promise<void>;
  onEvent(callback: (event: unknown) => void): () => void;
  getSettings(): Promise<{
    revision?: number;
    modelProvider: string;
    modelId: string;
    apiKey: string;
    baseUrl: string;
    contextWindow: number;
    workingDirectory: string;
    profiles: ModelProfile[];
    activeProfileId: string;
    enabledSkills?: string[];
    enabledMCPServers?: string[];
    reasoningEffort?: "off" | "low" | "medium" | "high";
    taskNotifications?: import("@agent/core").TaskNotificationPreferences;
    autoCreateWorktree?: boolean;
  }>;
  setSetting(key: string, value: string): Promise<void>;
  saveSettings(settings: Record<string, unknown>): Promise<void>;
  listMagpieModels(input: MagpieConnectionInput): Promise<{ models: MagpieModel[] }>;
  saveMagpieModels(input: MagpieConnectionInput & { modelIds: string[]; revision?: number }): Promise<void>;
  getModelQuotas?(input: ModelQuotaRequest): Promise<ModelQuotaResponse>;
  setActiveProfile(profileId: string): Promise<void>;
  listToolPolicies(): Promise<{ policies: ToolExecutionPolicyView[]; tools: string[] }>;
  saveToolPolicy(policy: Record<string, unknown>, exists: boolean): Promise<ToolExecutionPolicyView>;
  deleteToolPolicy(policyId: string): Promise<{ deleted: boolean; policyId: string }>;
  openFileDialog(): Promise<string | null>;
  showDirectoryContextMenu?(path: string): Promise<{ shown: true }>;
  showFileContextMenu?(path: string, options?: { label?: string; line?: number }): Promise<{ shown: true }>;
  artifactFileAction?(path: string, action: "reveal" | "open-with" | "open-default"): Promise<void>;
  getWorkspaceGitHead?(path: string, refresh?: boolean): Promise<WorkspaceGitHead>;
  fileWorkspaceRequest<T = unknown>(method: FileWorkspaceMethod, params?: Record<string, unknown>): Promise<T>;
  onFileWorkspaceEvent(callback: (event: FileWorkspaceEventMessage) => void): () => void;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<boolean>;
  listProjects(): Promise<unknown[]>;
  getProject(id: string): Promise<unknown>;
  createProject(name: string, description?: string): Promise<unknown>;
  updateProject(id: string, update: Record<string, unknown>): Promise<unknown>;
  deleteProject(id: string): Promise<void>;
  checkProjectPath(path: string): Promise<boolean>;
  listProjectRoots(): Promise<string[]>;
  getProjectPickerLocation(): Promise<{ roots: string[]; initialPath: string }>;
  listProjectDirectories(path: string): Promise<Array<{
    name: string;
    path: string;
    kind: "directory" | "file";
    hasChildren: boolean;
  }>>;
  listSessions(projectId?: string): Promise<UnifiedSessionSummary[]>;
  listAgentWorkspaces(
    agentType: AgentType,
    query?: { cursor?: string | null; limit?: number; refresh?: boolean; since?: string | null },
  ): Promise<WorkspacePage<AgentWorkspace>>;
  importAgentWorkspace(
    agentType: AgentType,
    path: string,
    name?: string,
  ): Promise<ImportAgentWorkspaceResult>;
  removeInvalidAgentWorkspace(agentType: AgentType, workspaceId: string): Promise<void>;
  listAgentWorkspaceSessions(
    agentType: AgentType,
    workspaceId: string,
    query?: { cursor?: string | null; limit?: number; refresh?: boolean },
  ): Promise<WorkspacePage<UnifiedSessionSummary>>;
  listChildSessions(parentId: string): Promise<unknown[]>;
  getSession(
    id: string,
    query?: { before?: string; after?: string; anchor?: string; limit?: number; view?: "core" | "trace"; revision?: string; turnId?: string },
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  getSessionToolResult(
    id: string,
    ref: { turnId: string; itemId: string; revision: string },
  ): Promise<{ turnId: string; itemId: string; revision: string; byteSize: number; isError?: boolean; content: string }>;
  getSessionQueryIndex?(id: string): Promise<SessionQueryIndex>;
  getSessionImage?(id: string, variant: "preview" | "original"): Promise<string>;
  /** Desktop Web preserves HTTP slots by polling history instead of opening one SSE per pane. */
  readonly sessionHistoryObservationMode?: "sse" | "polling";
  observeSession?(
    id: string,
    callback: (change: { type: "session_history_changed"; revision: number }) => void,
    onError?: () => void,
  ): () => void;
  setSessionPermissionMode(id: string, mode: ToolPermissionMode): Promise<unknown>;
  setSessionNativeMode?(id: string, preset: string): Promise<UnifiedSessionSummary>;
  setSessionNativePermissionPreset?(id: string, preset: string): Promise<UnifiedSessionSummary>;
  getSessionNativeGoal?(id: string): Promise<NativeSessionGoal | null>;
  getCodexComposerCatalog?(cwd: string, fileQuery?: string, signal?: AbortSignal): Promise<NativeComposerCatalog>;
  requestComposerPrediction?(id: string, turnId: string, signal?: AbortSignal): Promise<string | null>;
  listSessionBackgroundJobs?(id: string): Promise<RuntimeBackgroundJob[]>;
  getSessionBackgroundJobOutput?(id: string, jobId: string): Promise<RuntimeBackgroundJobOutput>;
  stopSessionBackgroundJob?(id: string, jobId: string): Promise<RuntimeBackgroundJobStopResult>;
  mutateSessionNativeGoal?(id: string, mutation: NativeGoalMutation): Promise<NativeSessionGoal | null>;
  getSessionGoals(id: string): Promise<SessionGoalState>;
  enqueueSessionGoal(id: string, objective: string, sourceMessageId?: string): Promise<SessionGoalState>;
  updateSessionGoal(id: string, goalId: string, objective: string): Promise<SessionGoalState>;
  reorderSessionGoals(id: string, orderedIds: string[]): Promise<SessionGoalState>;
  cancelSessionGoal(id: string, goalId: string): Promise<SessionGoalState>;
  enqueueSessionMessage(
    id: string,
    message: { sourceMessageId: string; content: string; images?: string[]; agentIds?: string[]; agentName?: string; runOptions?: SessionMessageRunOptions },
  ): Promise<SessionGoalState>;
  updateSessionMessage(id: string, messageId: string, content: string): Promise<SessionGoalState>;
  reorderSessionMessages(id: string, orderedIds: string[]): Promise<SessionGoalState>;
  cancelSessionMessage(id: string, messageId: string): Promise<SessionGoalState>;
  steerSessionMessage(id: string, messageId: string): Promise<SessionGoalState>;
  steerSessionGoal(id: string, goalId: string): Promise<SessionGoalState>;
  getThreadGoal?(id: string): Promise<ThreadGoalInfo | null>;
  setThreadGoal?(id: string, objective: string, tokenBudget?: number | null): Promise<ThreadGoalInfo>;
  updateThreadGoal?(id: string, action: "pause" | "resume"): Promise<ThreadGoalInfo>;
  clearThreadGoal?(id: string): Promise<boolean>;
  handoffSession?(id: string): Promise<unknown>;
  releaseCodexSession?(id: string): Promise<void>;
  createSession(title: string, projectId?: string, agentType?: AgentType, cwd?: string, createWorktree?: boolean): Promise<UnifiedSessionSummary>;
  createParallelSessions(input: CreateParallelSessionsInput): Promise<ParallelConversation>;
  getParallelSessionGroup(sessionId: string): Promise<ParallelConversation | null>;
  forkSession(id: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary>;
  deleteSession(id: string): Promise<void>;
  refreshSessions(projectId?: string): Promise<UnifiedSessionSummary[]>;
  getRuntimeHealth(): Promise<RuntimeHealth[]>;
  readMemoryEngineSettings(signal?: AbortSignal): Promise<import("./memory-engine-settings").MemoryEngineSettings>;
  saveMemoryEngine(engine: import("./memory-engine-settings").MemoryEngineId, paths?: import("./memory-engine-settings").MemoryEngineOptions): Promise<import("./memory-engine-settings").MemoryEngineSettings>;
  listMemories(): Promise<unknown[]>;
  getMemory(name: string): Promise<unknown>;
  setMemory(entry: Record<string, unknown>): Promise<void>;
  deleteMemory(name: string, scope?: MemoryScopeRef): Promise<void>;
  searchMemories(query: string): Promise<unknown[]>;
  nativeSettings(request: import("./native-settings").SyncRequest): Promise<import("./native-settings").SyncResponse>;
  mcpList(): Promise<MCPServer[]>;
  mcpSave(server: Omit<MCPServer, 'transport'> & { transport?: string }): Promise<void>;
  mcpDelete(id: string): Promise<void>;
  mcpSetEnabled(id: string, enabled: boolean): Promise<void>;
  mcpProbe(server: MCPServer): Promise<Array<{ name: string; description: string }>>;

  listSkills(): Promise<unknown[]>;
  saveSkill(skill: Record<string, unknown>): Promise<void>;
  deleteSkill(name: string): Promise<void>;
  setSkillEnabled(name: string, enabled: boolean): Promise<void>;
  importSkill(): Promise<{ name: string; description: string } | null>;
  listUploads(): Promise<unknown[]>;
  getUpload(id: string): Promise<unknown>;
  saveUpload(entry: Record<string, unknown>): Promise<void>;
  deleteUpload(id: string): Promise<void>;
  setProjectWorkingDir(path: string): Promise<{ ok: boolean; path: string }>;
  // Agent Definitions
  listAgentDefs(): Promise<AgentDefinition[]>;
  getAgentDef(id: string): Promise<AgentDefinition | null>;
  createAgentDef(data: Partial<AgentDefinition>): Promise<AgentDefinition>;
  updateAgentDef(id: string, update: Partial<AgentDefinition>): Promise<AgentDefinition>;
  deleteAgentDef(id: string): Promise<void>;
  setActiveAgentDef(id: string): Promise<{ activeAgentId?: string }>;
  // Cron (scheduled tasks)
  cronCreate(cron: string, prompt: string, options?: Record<string, unknown>): Promise<CronTask>;
  cronPause(id: string): Promise<CronTask | null>;
  cronResume(id: string): Promise<CronTask | null>;
  cronDelete(id: string): Promise<boolean>;
  cronDeleteAll(): Promise<{ ok: boolean }>;
  cronList(): Promise<CronTask[]>;
  // LSP Servers
  lspList(): Promise<LSPServerConfig[]>;
  lspSave(config: Omit<LSPServerConfig, 'id'> & { id?: string }): Promise<void>;
  lspDelete(id: string): Promise<void>;
  lspSetEnabled(id: string, enabled: boolean): Promise<void>;
  // AI Hub (embedded multi-AI web aggregation)
  hubGetConfig(): Promise<HubConfig>;
  hubSetConfig(raw: unknown): Promise<HubConfig>;
  hubOpenSite(siteId: string, conversationId?: string): Promise<void>;
  hubCloseSite(siteId: string, conversationId?: string): Promise<void>;
  hubHideAll(): Promise<void>;
  hubSetBounds(panes: HubPaneRect[]): Promise<void>;
  hubReload(siteId: string, conversationId?: string): Promise<void>;
  hubBroadcast(text: string, siteIds: string[], images?: string[]): Promise<HubBroadcastResult[]>;
  onHubEvent(callback: (event: HubEvent) => void): () => void;
  taskPageOpen(paneId: string, url: string): Promise<{ ok: boolean }>;
  taskPageSetBounds(paneId: string, rect: EmbeddedPageRect | null): Promise<{ ok: boolean }>;
  taskPageReload(paneId: string): Promise<{ ok: boolean }>;
  taskPageClose(paneId: string): Promise<{ ok: boolean }>;
  // AI Hub 浏览器 Profile 导入 + 托管 Google 重登录
  hubListProfileSources(): Promise<BrowserProfileSourceView[]>;
  hubImportProfile(sourceId: BrowserProfileSourceId): Promise<BrowserProfileImportResult>;
  hubGetProfileImportStatus(): Promise<BrowserProfileImportStatus>;
  hubRestartAfterProfileImport(): Promise<void>;
  hubOpenChrome(siteId: string): Promise<void>;
  hubChromeStatus(): Promise<import("./chrome-bridge-types").ChromeHubStatus>;
  hubChromeResume(): Promise<import("./chrome-bridge-types").ChromeHubStatus>;
  hubChromeConversation(siteId: string): Promise<import("./chrome-bridge-types").ChromeHubConversation | null>;
  hubChromeFrame(siteId: string): Promise<import("./chrome-bridge-types").ChromeHubFrame | null>;
  hubChromeCopyPairing(): Promise<void>;
  hubChromeInstallExtension(): Promise<{ path: string; browserOpened: boolean }>;
  hubChromeRevealExtension(): Promise<void>;
  hubChromeInput(siteId: string, input: import("./chrome-bridge-types").ChromeHubInput): Promise<void>;
  onHubChromeEvent(callback: (event: import("./chrome-bridge-types").ChromeBridgeEvent) => void): () => void;

  // Desktop live view (screen capture + remote control)
  desktopUnlockStatus?(): Promise<DesktopUnlockStatus>;
  desktopUnlockSetEnabled?(enabled: boolean): Promise<void>;
  desktopUnlockSave?(password: string): Promise<void>;
  desktopUnlockRemove?(): Promise<void>;
  desktopLiveSetup(): Promise<{ supported: boolean; needsSetup: boolean; status: DesktopLiveStatus }>;
  desktopLiveRecheck(): Promise<DesktopLiveStatus>;
  desktopLiveOpenPermission(permission: "screen" | "accessibility"): Promise<void>;
  desktopLiveRestart(): Promise<void>;
  desktopLiveGetStatus(): Promise<DesktopLiveStatus>;
  desktopLiveSetEnabled(enabled: boolean): Promise<DesktopLiveStatus>;
  desktopLiveGetDisplays?(): Promise<{ displays: DesktopLiveDisplayOption[] }>;
  desktopLiveSetDisplay?(displayId: string | null): Promise<{ displayId: string }>;
  onDesktopLiveStatus(callback: (status: DesktopLiveStatus) => void): () => void;

  // Global wake shortcut: fired after main has shown/focused the window
  onWakeAiHub(callback: () => void): () => void;
}

export interface ToolPolicyProgramRuleView {
  executable: string;
  subcommands?: string[];
  allowedFlags?: string[];
  deniedFlags?: string[];
  pathFlags?: string[];
  positionalPathIndexes?: number[];
}

export interface ToolExecutionPolicyView {
  id: string;
  name: string;
  enabled: boolean;
  allowedTools: string[];
  filesystem: { readRoots: string[]; writeRoots: string[]; followSymlinks: boolean };
  commands: { mode: "deny" | "allowlist" | "unrestricted"; programs: ToolPolicyProgramRuleView[]; inheritedEnvironment: string[] };
  network: "deny" | "read-only" | "allow";
  limits: { timeoutMs: number; maxOutputBytes: number };
  created?: string;
  updated?: string;
}

export type HubAdapterId = "deepseek" | "chatgpt" | "gemini" | "grok" | "generic";

export interface HubSite {
  id: string;
  name: string;
  url: string;
  icon?: string;
  adapter?: HubAdapterId;
}

export interface HubConfig {
  version: 1;
  sites: HubSite[];
}

export interface HubPaneRect {
  siteId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EmbeddedPageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HubBroadcastResult {
  siteId: string;
  ok: boolean;
  reason?: string;
}

export interface HubEvent {
  type: "loading" | "loaded" | "load-failed" | "title" | "focused" | "google-auth-external" | "google-reauth" | "profile-import";
  siteId?: string;
  errorCode?: number;
  title?: string;
  state?: GoogleReauthEventState;
  phase?: ProfileImportPhase;
}

export type GoogleReauthEventState = "started" | "synchronized" | "canceled" | "timeout" | "failed" | "unavailable";

export type ProfileImportPhase = "checking" | "copying" | "importing-cookies" | "validating" | "complete";

export type BrowserProfileSourceId = "chrome-default" | "ego-lite-default";

/** 渲染端只拿清洗后的元数据：绝不含 profilePath / Keychain 名称 */
export interface BrowserProfileSourceView {
  id: BrowserProfileSourceId;
  browserName: string;
  profileName: "Default";
  available: boolean;
  running: boolean;
  sizeBytes?: number;
  reason?: string;
}

export interface BrowserProfileImportResult {
  ok: boolean;
  sourceId: BrowserProfileSourceId;
  errorCategory?: ProfileImportErrorCategory;
  copiedBytes?: number;
  importedCookieCount?: number;
  skippedCookieCount?: number;
  completedAt?: string;
  restartRequired?: boolean;
}

export interface BrowserProfileImportStatus {
  active: boolean;
  restartRequired: boolean;
  sourceId?: string;
  completedAt?: string;
  copiedBytes?: number;
  importedCookieCount?: number;
  skippedCookieCount?: number;
  lastErrorCategory?: ProfileImportErrorCategory;
}

export type ProfileImportErrorCategory =
  | "source-unavailable"
  | "source-browser-running"
  | "keychain-denied"
  | "unsupported-profile"
  | "insufficient-disk-space"
  | "copy-failed"
  | "cookie-migration-failed"
  | "validation-failed"
  | "restart-required"
  | "chrome-unavailable"
  | "chrome-login-canceled"
  | "chrome-login-timeout"
  | "login-callback-origin-mismatch"
  | "cookie-sync-failed";

export interface GoogleReauthResult {
  status: "synchronized" | "waiting" | "canceled" | "timeout" | "failed" | "unavailable";
  reason?: string;
}

export type BrowserLiveSession = BrowserLiveSessionView;

export interface DesktopUnlockStatus {
  supported: boolean;
  configured: boolean;
  ready: boolean;
  enabled?: boolean;
  unpaired?: boolean;
}

export interface DesktopLiveStatus {
  platform?: string | null;
  supported?: boolean;
  installed?: boolean;
  enabled: boolean;
  permissionScreen: "granted" | "denied" | "not-determined" | "restricted" | "unknown";
  accessibilityTrusted: boolean | null;
  sessionOnline: boolean;
  controlState: LiveViewOwnershipState | null;
  error?: string;
}

export interface DesktopLiveDisplayOption {
  id: string;
  label: string;
  primary: boolean;
  selected: boolean;
}

export interface BrowserLiveApi {
  request<T = unknown>(
    method: WebBrowserMethod,
    payload?: Record<string, unknown>,
  ): Promise<T>;
  readDesktopLockState?(signal: AbortSignal): Promise<boolean | null>;
  onEvent(listener: (event: Record<string, unknown> & { type: string }) => void): () => void;
}

declare global {
  interface Window {
    agentApi: AgentApi;
    browserLiveApi?: BrowserLiveApi;
  }
}

export interface OpenVideoWindowOptions {
  source: string;
  remote: boolean;
  title: string;
  currentTime: number;
  playing: boolean;
}

/** A channel index belongs to the ordered subscriptions of one browser SSE request. */
export type RunStreamFrame =
  | { index: number; type: "ready"; id: string }
  | { index: number; type: "event"; id: string; event: { type: string } }
  | { index: number; type: "closed" };
