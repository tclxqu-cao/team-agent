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
export * from './domain/memory/index.js';
export * from './domain/session/index.js';
export * from './domain/upload/index.js';
export * from './domain/project/index.js';
export * from './domain/settings/index.js';
export * from './domain/lsp/index.js';
export * from './domain/terminal/TerminalSession.js';
export * from './domain/auth/index.js';
export * from './domain/browser-live/index.js';
export * from './domain/live-view/index.js';
export * from './infrastructure/live-view/index.js';
export * from './domain/web-console/index.js';
export * from './domain/ai-hub/index.js';
export * from './domain/file/index.js';
export * from './domain/file-workspace/index.js';
export * from './domain/update/index.js';

// Implementations
export { AgentLoop } from './domain/agent/AgentLoop.js';
export { AgentFactory } from './domain/agent/AgentFactory.js';
export { AgentBuilder } from './bootstrap/AgentBuilder.js';
export { ContextCompactor } from './domain/agent/ContextCompactor.js';
export type { CompactResult } from './domain/agent/ContextCompactor.js';
export type { SessionCompaction } from './domain/agent/entities.js';
export { AnthropicProvider } from './infrastructure/models/AnthropicProvider.js';
export { OpenAIProvider } from './infrastructure/models/OpenAIProvider.js';
export { DeepSeekProvider } from './infrastructure/models/DeepSeekProvider.js';
export { AiHubProvider, composeAiHubTranscript, extractReplyAfterAnchor, extractReplyAfterBaseline } from './infrastructure/models/AiHubProvider.js';
export { ModelRegistry } from './bootstrap/ModelRegistry.js';
export { AiHubSocketTransport, desktopOfflineError } from './infrastructure/AiHubSocketTransport.js';
export { ToolRegistry } from './domain/tool/ToolRegistry.js';
export { ReadFileTool, WriteFileTool, BashTool, WebFetchTool, WebSearchTool, GrepTool, GlobTool, TodoAddTool, TodoUpdateTool, TodoListTool, DispatchAgentTool, type DispatchResult, SpawnAgentTool, type SpawnAgentInput, WaitAgentTool, AskUserTool, type AskUserField, type AskUserRequest, type AskUserResponse, type AskUserCallback, CronCreateTool, CronDeleteTool, CronListTool, LspDiagnosticsTool, LspHoverTool, LspDefinitionTool, LspReferencesTool, RemoteProjectActionTool, SkillDiscoverTool, SkillLoadTool, registerBuiltinTools } from './infrastructure/tools/builtin/index.js';
export { ToolPermissionGate, PermissionAwareToolExecutor, classifyToolPermission, normalizeToolPermissionMode, isToolPermissionMode, toolApprovalDecisionFromAnswer, TOOL_PERMISSION_MODES, TOOL_APPROVAL_OPTIONS, type ToolPermissionMode, type ToolApprovalDecision, type ToolPermissionGateOptions, type ToolPermissionRequest, type ToolPermissionClassification } from './domain/tool/permissions.js';
export { ToolExecutionPolicyError, toolExecutionPolicySummary, validateToolExecutionPolicy, type StoredToolExecutionPolicy, type ToolExecutionPolicy, type ToolExecutionPolicyErrorCode, type ToolExecutionPolicyStore, type ToolExecutionPolicySummary, type ToolPolicyCommandMode, type ToolPolicyNetworkMode, type ToolPolicyProgramRule } from './domain/tool/execution-policy.js';
export { PolicyAwareToolExecutor, parseSimpleCommand, resolvePolicyPath } from './infrastructure/tools/policy-executor.js';
export { CheckpointAwareToolExecutor, InMemoryFileCheckpointJournal, type FileSnapshot, type IFileCheckpointJournal } from './infrastructure/tools/checkpoints.js';
export { MCPClient } from './infrastructure/mcp/MCPClient.js';
export { MCPManager } from './infrastructure/mcp/MCPManager.js';
export { SkillLoader } from './infrastructure/filesystem/SkillLoader.js';
export { SkillRegistry } from './domain/skill/SkillRegistry.js';
export { PluginManager } from './infrastructure/filesystem/PluginManager.js';
export { ContextLoader } from './infrastructure/filesystem/ContextLoader.js';
export { ContextAssembler } from './domain/context/ContextAssembler.js';
export { FileSystemMemoryStore } from './infrastructure/persistence/FileSystemMemoryStore.js';
export { InMemorySessionStore, FileSystemSessionStore } from './infrastructure/persistence/SessionStore.js';
export type { RemoteToolDefinition, RemoteToolJob, RemoteToolRegistration } from './domain/remote-tools/entities.js';
export type { RemoteToolStore } from './domain/remote-tools/RemoteToolStore.js';
export { SQLiteRemoteToolStore } from './infrastructure/SQLiteRemoteToolStore.js';

// Cron
export * from './domain/cron/index.js';

// Calendar (跨 Agent 定时任务 / 待办只读聚合)
export * from './domain/calendar/index.js';

// Thread goal (目标模式)
export * from './domain/goal/index.js';
export * from './application/goal/ThreadGoalService.js';
export * from './application/goal/ThreadGoalTools.js';
export * from './application/agent-run/index.js';
export * from './application/engine-switch/index.js';
export * from './application/file-workspace/index.js';
export * from './application/notification/index.js';
export * from './domain/collaboration/types.js';
export * from './domain/collaboration/images.js';
export * from './domain/collaboration/CollaborationDiscussion.js';
export * from './application/collaboration/ports.js';
export * from './application/collaboration/CollaborationService.js';
export { SQLiteCollaborationRepository } from './infrastructure/SQLiteCollaborationRepository.js';
export * from './domain/supervision/types.js';
export * from './application/supervision/ports.js';
export * from './application/supervision/SupervisionService.js';
export { SQLiteSupervisionRepository } from './infrastructure/SQLiteSupervisionRepository.js';


// Infrastructure
export * from './infrastructure/index.js';

// Opt-in durable Harness run recovery.
export type { RunCheckpoint, IRunCheckpointStore } from './domain/agent/run-checkpoint.js';
export { FileRunCheckpointStore } from './infrastructure/RunCheckpointStore.js';
export { HarnessServiceClient } from './infrastructure/HarnessServiceClient.js';
export type { HarnessModelSettings, HarnessServiceStatus } from './infrastructure/HarnessServiceClient.js';
export * from "./domain/todo/index";
export * from "./domain/notification/entities";
export * from "./application/todo/index";
export { enqueueTodoCompletion, processNextTodoCompletion } from "./infrastructure/SQLiteTodoCompletionQueue";
export * from "./application/notification/NotificationService";
export * from "./infrastructure/SQLiteTodoUnitOfWork";

export * from "./application/session/SyncSessionViews.js";
export { SQLiteSessionViews } from "./infrastructure/SQLiteSessionViews.js";
export type { RuntimeCapabilities } from "./application/session/RuntimeCapabilities.js";
export { LSPClient } from './infrastructure/lsp/LSPClient.js';
export { LSPManager } from './infrastructure/lsp/LSPManager.js';
export { CronTasks } from './infrastructure/cron/CronTasks.js';
export { CronTaskLock } from './infrastructure/cron/CronTaskLock.js';
export type { CronLockEntry } from './infrastructure/cron/CronTaskLock.js';
export { SharedCustomerQueue } from "./application/session/SharedCustomerQueue.js";
export { resolveAiHubRelayDirectory, resolveAiHubRelaySocketPath } from "./infrastructure/AiHubRelayPath.js";
