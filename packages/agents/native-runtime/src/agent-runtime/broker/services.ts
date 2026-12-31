import type { RuntimeModelInfo } from "../types.js";

export interface BrokerMemory {
  start(): void;
  stop(): void;
  recall(query: string, workspace: string, agentIds: readonly string[]): Promise<string>;
  enqueue(sessionId: string, runId: string, workspace: string): Promise<void>;
}

export interface BrokerServices {
  socketPath: string;
  memory: BrokerMemory;
  roleModel(descriptor: string, ids: string[], list: () => Promise<RuntimeModelInfo[]>):
    Promise<{ id: string; providerID?: string } | undefined>;
}
