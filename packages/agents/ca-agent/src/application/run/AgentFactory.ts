import type { IAgentLoop, IAgentFactory, AgentConfig } from '@agent/core';
import { AgentLoop } from './AgentLoop.js';
import type { BackgroundToolRun, ToolOutputLimiter } from './tool-ports.js';

export class AgentFactory implements IAgentFactory {
  constructor(
    private readonly toolOutputs?: ToolOutputLimiter,
    private readonly allowedTools?: readonly string[],
    private readonly bash?: BackgroundToolRun,
  ) {}

  create(config: AgentConfig): IAgentLoop {
    return new AgentLoop(config, this.toolOutputs, this.allowedTools, this.bash);
  }
}
