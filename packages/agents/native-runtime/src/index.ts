// ── @agent/native-runtime ──
// Shared native runtime (broker host/client, per-agent adapters, workspace index,
// cron scheduler, sub-agent dispatcher).
//
// Both the Node server (web console + installed service) and the Electron desktop
// main process consume it through this single entry point, so neither has to
// reach into the other package's source tree.

export * from "./agent-runtime/index.js";
export * from "./agent-runtime/session/session-id.js";
export { DeepSeekHarnessScheduleClient } from "./agent-runtime/deepseek-harness/deepseek-harness-schedules.js";
export { discoverHarnessEndpoint, type HarnessEndpoint } from "./agent-runtime/deepseek-harness/deepseek-harness-endpoint.js";
export { CronScheduler } from "./cron/cronScheduler.js";
export { CronTasksLock } from "./cron/cronTasksLock.js";
export { SubAgentDispatcher } from "./sub-agent-dispatcher.js";
export type { EmitFn, RegisterSessionToolsFn } from "./sub-agent-dispatcher.js";
export { runLanguageMcpStdio, runTodoMcpStdio, createTodoMcpServer } from "./todo-mcp/stdio";
export { runSessionHistoryMcpStdio } from "./agent-runtime/execution/session-history-mcp.js";
export { workspaceReferences } from "./agent-runtime/codex/execution/codex-composer.js";
export { codexRolloutDialog, isCodexRolloutFile, isCompressedCodexRollout, openCodexRollout } from "./agent-runtime/codex/history/codex-rollout-file.js";
export { TodoServiceClient } from "@agent/core";
export { TODO_TOOLS, TODO_TOOL_INSTRUCTIONS, todoToolOperation } from "@agent/core";
export { TODO_NATIVE_INJECTION_SUPPORT, languageMcpLaunch } from "./agent-runtime/execution/runtime-tool-injection";
export type { RuntimeTodoContext } from "./agent-runtime/execution/runtime-tool-injection";
export { provisionedTodoTools } from "@agent/core";
export { runTodoCommandBridge } from "./todo-mcp/command-bridge";
export { appendPromptUpload, authorizePromptUploads } from "./agent-runtime/attachments/prompt-uploads.js";
export { stageCaFiles } from "./agent-runtime/attachments/prompt-file-attachments.js";
