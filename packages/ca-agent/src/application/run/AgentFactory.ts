import type { IAgentLoop, IAgentFactory, AgentConfig } from '@agent/core';
import { AgentLoop } from './AgentLoop.js';
import type { ToolOutputStore } from '../../infrastructure/persistence/tool-output.js';

export class AgentFactory implements IAgentFactory {
  constructor(private readonly toolOutputs?: ToolOutputStore, private readonly allowedTools?: readonly string[]) {}

  create(config: AgentConfig): IAgentLoop {
    return new AgentLoop(config, this.toolOutputs, this.allowedTools);
  }
}
