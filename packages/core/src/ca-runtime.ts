// Shared contracts and utilities embedded in the standalone CA distribution.
// Keep platform services, adapters and SQLite repositories outside this entry.
export { EngineThreadHistoryTool } from "./application/engine-switch/EngineThreadHistoryRecall.js";
export { ThreadGoalService } from "./application/goal/ThreadGoalService.js";
export * from "./application/agent-run/composer-predictions.js";
export { createThreadGoalTools } from "./application/goal/ThreadGoalTools.js";
export {
  createTaskCompletionNotification, DEFAULT_TASK_NOTIFICATION_PREFERENCES, resolveTaskNotificationPreferences,
  type TaskNotificationPreferences, type TaskCompletionNotification,
} from "./application/notification/task-completion.js";
export * from "./domain/agent/entities.js";
export * from "./domain/agent/run-checkpoint.js";
export * from "./domain/agent/run-result.js";
export { MAX_RELAY_TEXT_LENGTH } from "./domain/ai-hub/relay-protocol.js";
export type { AiHubCaptureMessage, AiHubTransport } from "./domain/ai-hub/transport.js";
export type * from "./domain/context/entities.js";
export { isCronExpression, parseIntervalMs } from "./domain/cron/cronParser.js";
export type { CronTask } from "./domain/cron/entities.js";
export { GOAL_MESSAGE_NAME, isThreadGoalStatus, type IThreadGoalStore, type ThreadGoal } from "./domain/goal/ThreadGoal.js";
export type { LSPServerConfig } from "./domain/lsp/entities.js";
export type { MCPServerConfig } from "./domain/mcp/entities.js";
export {
  MEMORY_SCOPE_PRIORITY, buildMemorySnippet, normalizeMemoryText, scoreMemoryEntry, tokenizeMemoryQuery,
  type MemoryType, type MemoryScope, type MemoryScopeRef, type MemoryEntry, type MemoryEntryInput,
  type MemorySearchResult, type MemoryQueryOptions, type MemoryAccess, type MemoryToken, type MemoryScore,
} from "@agent/memory";
export type * from "./domain/model/entities.js";
export { estimateRequestTokens, estimateTextTokens, truncateToTokenBudget } from "./domain/model/tokenBudget.js";
export type { RemoteToolStore } from "./domain/remote-tools/RemoteToolStore.js";
export type * from "./domain/session/entities.js";
export { paginateSessionHistory } from "./domain/session/SessionHistory.js";
export { StaleSessionAnchorError, isIndexedUserMessage } from "./domain/session/SessionQueryIndex.js";
export { isUsableCompactionSummary } from "./domain/session/compaction-summary.js";
export { toolResultsByMessage } from "./domain/tool/file-tool-changes.js";
export { withPendingAutoTitle } from "./domain/session/SessionTitle.js";
export type * from "./domain/skill/entities.js";
export type { ITool, IToolExecutor, IToolRegistry, ToolContext } from "./domain/tool/entities.js";
export type { ToolExecutionPolicy, ToolPolicyProgramRule } from "./domain/tool/execution-policy.js";
export * from "./domain/tool/permissions.js";
export { AiHubSocketTransport } from "./infrastructure/AiHubSocketTransport.js";
export { HarnessServiceClient } from "./infrastructure/HarnessServiceClient.js";
export type { CronTasks } from "./infrastructure/cron/CronTasks.js";
export { SkillLoader } from "./infrastructure/filesystem/SkillLoader.js";
export { installGlobalLogging } from "./infrastructure/logger/DailyFileLogger.js";
export type { LSPManager } from "./infrastructure/lsp/LSPManager.js";
export { MCPManager } from "./infrastructure/mcp/MCPManager.js";
export { InMemorySessionStore } from "./infrastructure/persistence/session/SessionStore.js";
export { provisionedTodoTools } from "./infrastructure/todo-client/provisioned-todo-tools.js";
