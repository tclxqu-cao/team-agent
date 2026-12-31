export { ReadFileTool } from './files/ReadFileTool.js';
export { WriteFileTool } from './files/WriteFileTool.js';
export { StrReplaceTool } from './files/StrReplaceTool.js';
export { BashTool } from './execution/BashTool.js';
export { WebFetchTool } from './web/WebFetchTool.js';
export { WebSearchTool } from './web/WebSearchTool.js';
export { GrepTool } from './files/GrepTool.js';
export { GlobTool } from './files/GlobTool.js';
export { TodoAddTool, TodoUpdateTool, TodoListTool } from './tasks/TodoTool.js';
export { DispatchAgentTool, type DispatchResult } from './agents/DispatchAgentTool.js';
export { SpawnAgentTool, type SpawnAgentInput } from './agents/SpawnAgentTool.js';
export { WaitAgentTool } from './agents/WaitAgentTool.js';
export { AskUserTool, type AskUserField, type AskUserRequest, type AskUserResponse, type AskUserCallback } from './agents/AskUserTool.js';
export { CronCreateTool, CronDeleteTool, CronListTool } from './tasks/CronTools.js';
export { ApplyPatchTool } from './files/ApplyPatchTool.js';
export { LspDiagnosticsTool, LspHoverTool, LspDefinitionTool, LspReferencesTool } from './execution/LspTools.js';
export { ShowWidgetTool } from './ShowWidgetTool.js';
export { RemoteProjectActionTool } from './execution/RemoteProjectActionTool.js';
export { SkillDiscoverTool, SkillLoadTool } from './context/SkillTools.js';

import { ApplyPatchTool } from './files/ApplyPatchTool.js';
import { ReadFileTool } from './files/ReadFileTool.js';
import { ReadToolOutput } from './execution/ReadToolOutput.js';
import { WriteFileTool } from './files/WriteFileTool.js';
import { StrReplaceTool } from './files/StrReplaceTool.js';
import { BashTool } from './execution/BashTool.js';
import { WebFetchTool } from './web/WebFetchTool.js';
import { WebSearchTool } from './web/WebSearchTool.js';
import { GrepTool } from './files/GrepTool.js';
import { GlobTool } from './files/GlobTool.js';
import { ShowWidgetTool } from './ShowWidgetTool.js';
import type { IToolRegistry } from '@agent/core';
import { ToolOutputStore } from '../../persistence/tool-output.js';

export function registerBuiltinTools(registry: IToolRegistry, outputs = new ToolOutputStore(), bash = new BashTool()): void {
  registry.register(new ReadFileTool());
  registry.register(new ReadToolOutput(outputs));
  registry.register(new WriteFileTool());
  registry.register(new StrReplaceTool());
  registry.register(bash);
  registry.register(new WebFetchTool());
  registry.register(new WebSearchTool());
  registry.register(new GrepTool());
  registry.register(new GlobTool());
  registry.register(new ApplyPatchTool());
  registry.register(new ShowWidgetTool());
}
