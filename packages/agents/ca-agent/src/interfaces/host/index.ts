// Interfaces for AgentRoam's gateway-owned resources and tool callbacks.
export { CaRunPlan } from "./run-plan.js";
export { ModelRegistry } from "../../bootstrap/ModelRegistry.js";
export { ToolRegistry } from "../../domain/tool/ToolRegistry.js";
export { ToolPermissionGate } from "../../domain/tool/ToolPermissionGate.js";
export {
  createSessionPermissionGate, newSessionMetadata, setSessionPermissionMode,
} from "../../domain/session/SessionPermission.js";
export { AskUserTool, type AskUserRequest, type AskUserResponse, type AskUserCallback, type AskUserField } from "../../infrastructure/tools/builtin/agents/AskUserTool.js";
export { TodoAddTool, TodoUpdateTool, TodoListTool } from "../../infrastructure/tools/builtin/tasks/TodoTool.js";
export { DispatchAgentTool, type DispatchResult } from "../../infrastructure/tools/builtin/agents/DispatchAgentTool.js";
export { SpawnAgentTool, type SpawnAgentInput } from "../../infrastructure/tools/builtin/agents/SpawnAgentTool.js";
export { WaitAgentTool } from "../../infrastructure/tools/builtin/agents/WaitAgentTool.js";
export { CronCreateTool, CronDeleteTool, CronListTool } from "../../infrastructure/tools/builtin/tasks/CronTools.js";
export { LspDiagnosticsTool, LspHoverTool, LspDefinitionTool, LspReferencesTool } from "../../infrastructure/tools/builtin/execution/LspTools.js";
export {
  MemorySearchTool, MemorySaveTool, MemoryForgetTool,
  type MemoryToolOptions,
} from "../../infrastructure/tools/builtin/context/MemoryTool.js";
