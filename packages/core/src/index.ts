// ── @agent/core ──
// Domain interfaces and application services

// Domain interfaces
export type { NativeAgentType } from './shared-kernel/agent-type.js';
export * from './domain/agent/index.js';
export * from './domain/engine-switch/index.js';
export * from './domain/model/index.js';
export * from './domain/tool/index.js';
export * from './domain/mcp/index.js';
export * from './domain/skill/index.js';
export * from './domain/plugin/index.js';
export * from './domain/context/index.js';
export {
  MEMORY_SCOPE_PRIORITY, buildMemorySnippet, normalizeMemoryText, scoreMemoryEntry, tokenizeMemoryQuery,
  type MemoryType, type MemoryScope, type MemoryScopeRef, type MemoryEntry, type MemoryEntryInput,
  type MemorySearchResult, type MemoryQueryOptions, type MemoryAccess, type MemoryToken, type MemoryScore,
} from "@agent/memory";
export * from './domain/session/index.js';
export * from './domain/upload/index.js';
export * from './domain/project/index.js';
export * from './domain/settings/index.js';
export * from './domain/lsp/index.js';
export * from './domain/terminal/TerminalSession.js';
export * from './domain/auth/index.js';
export * from './domain/browser-live/index.js';
export * from '@agent/remote-desktop';
export * from '@agent/remote-desktop/producer';
export * from './domain/web-console/index.js';
export * from './domain/ai-hub/index.js';
export * from './domain/file/index.js';
export * from './domain/file-workspace/index.js';
export { createMarkdownMermaidPreview, MARKDOWN_MERMAID_RUNTIME_QUERY, markdownMermaidCss } from './infrastructure/file-workspace/markdown-mermaid.js';
export { createMarkdownInboxItemExtension, markdownInboxItemCss, parseInboxItemMarker, type InboxItemMarkdownToken, type InboxItemMarker } from './infrastructure/file-workspace/markdown-inbox-item.js';
export * from './domain/update/index.js';

// Implementations
export * from './application/agent-run/composer-predictions.js';
export type { SessionCompaction } from './domain/agent/entities.js';
export { AiHubSocketTransport, desktopOfflineError } from './infrastructure/AiHubSocketTransport.js';
export { writePaths } from './domain/tool/permissions.js';
export { ToolExecutionPolicyError, toolExecutionPolicySummary, validateToolExecutionPolicy, type StoredToolExecutionPolicy, type ToolExecutionPolicy, type ToolExecutionPolicyErrorCode, type ToolExecutionPolicyStore, type ToolExecutionPolicySummary, type ToolPolicyCommandMode, type ToolPolicyNetworkMode, type ToolPolicyProgramRule } from './domain/tool/execution-policy.js';
export { MCPClient } from './infrastructure/mcp/MCPClient.js';
export { MCPManager } from './infrastructure/mcp/MCPManager.js';
export { SkillLoader } from './infrastructure/filesystem/SkillLoader.js';
export { PluginManager } from './infrastructure/filesystem/PluginManager.js';
export { InMemorySessionStore } from './infrastructure/persistence/session/SessionStore.js';
export type { RemoteToolDefinition, RemoteToolJob, RemoteToolRegistration } from './domain/remote-tools/entities.js';
export type { RemoteToolStore } from './domain/remote-tools/RemoteToolStore.js';
export { SQLiteRemoteToolStore } from './infrastructure/persistence/tool/SQLiteRemoteToolStore.js';

// Cron
export * from './domain/cron/index.js';

// Calendar (跨 Agent 定时任务 / 待办只读聚合)
export * from './domain/calendar/index.js';

// Thread goal (目标模式)
export * from './domain/goal/index.js';
export * from './application/goal/ThreadGoalService.js';
export * from './application/goal/ThreadGoalTools.js';
export * from './application/agent-run/index.js';
export { createParallelSessions } from './application/session/CreateParallelSessions.js';
export * from './application/engine-switch/index.js';
export * from './application/file-workspace/index.js';
export * from './application/notification/index.js';
export { SessionFileChangeCache } from './application/session/SessionFileChangeCache.js';
export * from './shared-kernel/collaboration.js';
export * from './domain/supervision/types.js';
export * from './application/supervision/ports.js';
export { supervisionPrompt } from './application/supervision/prompts.js';
export * from './application/supervision/SupervisionService.js';
export { SQLiteSupervisionRepository } from './infrastructure/persistence/supervision/SQLiteSupervisionRepository.js';


// Infrastructure
export * from './infrastructure/index.js';

// Opt-in durable Harness run recovery.
export type { RunCheckpoint, IRunCheckpointStore } from './domain/agent/run-checkpoint.js';
export { HarnessServiceClient } from './infrastructure/HarnessServiceClient.js';
export type { HarnessModelSettings, HarnessServiceStatus } from './infrastructure/HarnessServiceClient.js';
export * from "./domain/todo/index";
export * from "./domain/notification/entities";
export * from "./application/todo/index";
export { enqueueTodoCompletion, processNextTodoCompletion } from "./infrastructure/persistence/todo/SQLiteTodoCompletionQueue";
export * from "./application/notification/NotificationService";
export * from "./infrastructure/persistence/todo/SQLiteTodoUnitOfWork";

export * from "./application/session/SyncSessionViews.js";
export { SQLiteSessionViews } from "./infrastructure/persistence/session/SQLiteSessionViews.js";
export type { RuntimeCapabilities } from "./application/session/RuntimeCapabilities.js";
export { LSPClient } from './infrastructure/lsp/LSPClient.js';
export { LSPManager } from './infrastructure/lsp/LSPManager.js';
export { CronTasks } from './infrastructure/cron/CronTasks.js';
export { CronTaskLock } from './infrastructure/cron/CronTaskLock.js';
export type { CronLockEntry } from './infrastructure/cron/CronTaskLock.js';
export { SharedCustomerQueue } from "./application/session/SharedCustomerQueue.js";
export { resolveAiHubRelayDirectory, resolveAiHubRelaySocketPath } from "./infrastructure/AiHubRelayPath.js";

// Shared runtime primitives consumed by the CA engine and the platform.
export type { ReasoningEffort } from './domain/model/entities.js';

// Local platform Todo client used by native adapters and embedded terminals.
export { TodoServiceClient, todoServiceRegistrationReplaced, type TodoClientOptions } from './infrastructure/todo-client/todo-service-client.js';
export { TODO_EXECUTION_INSTRUCTIONS, TODO_TOOLS, TODO_TOOL_INSTRUCTIONS, todoToolOperation } from './infrastructure/todo-client/tool-definitions.js';
export { provisionedTodoTools } from './infrastructure/todo-client/provisioned-todo-tools.js';
export { BOT_TOOLS, BOT_SCHEDULE_INSTRUCTIONS, isBotDelegationTool, isBotTool } from './infrastructure/bot-tools.js';

export * from "./domain/file/artifact-preview-types.js";
export * from "./application/notification/notification-presentation.js";
export * from "./domain/ai-hub/chrome-hub-sites.js";
