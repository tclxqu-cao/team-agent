import type { IAgentLoop, IAgentFactory, AgentConfig } from '@agent/core';
import { AgentLoop } from './AgentLoop.js';

export class AgentFactory implements IAgentFactory {
  create(config: AgentConfig): IAgentLoop {
    return new AgentLoop(config);
  }
}
