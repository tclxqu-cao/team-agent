import { join, resolve } from "node:path";
import { logGlobal } from "@agent/core";
import { createMemoryService, memoryRuntimeEnvironment, memoryRuntimeKeys, configuredExtractionQueue, type ExtractionQueue } from "@agent/memory-providers";
import { nativeMemoryMessages } from "../session-projection.js";
import type { BrokerMemory } from "../services.js";
import type { BrokerState } from "../state.js";

export class ConfiguredBrokerMemory implements BrokerMemory {
  private memoryExtraction?: ExtractionQueue;
  private memoryExtractionFingerprint?: string;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly runtimeDirectory: string, private readonly state: Pick<BrokerState, "memoryRun">) {}

  start(): void {
    if (this.timer) return;
    this.refreshMemoryExtraction();
    this.timer = setInterval(() => this.refreshMemoryExtraction(), 15_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.memoryExtraction?.stop();
    this.memoryExtraction = undefined;
    this.memoryExtractionFingerprint = undefined;
  }

  async recall(query: string, workspace: string, agentIds: readonly string[]): Promise<string> {
    const dataDir = process.env.AGENT_DATA_DIR;
    if (!dataDir) return "";
    const env = memoryRuntimeEnvironment(dataDir);
    if (!env.AGENTROAM_MEMORY_ENGINE || env.AGENTROAM_MEMORY_AUTO_RECALL === "0") return "";
    const memory = createMemoryService(dataDir, env);
    return memory.generateContext(query, 800, { scopes: [
      { scope: "project", scopeId: resolve(workspace) },
      ...agentIds.map(scopeId => ({ scope: "agent" as const, scopeId })),
      { scope: "global", scopeId: "" },
    ] });
  }

  async enqueue(sessionId: string, runId: string, workspace: string): Promise<void> {
    if (!this.timer) return;
    await this.refreshMemoryExtraction()?.enqueue({ sessionId, runId }, {
      scope: "project", scopeId: resolve(workspace),
    });
  }

  private refreshMemoryExtraction(): ExtractionQueue | undefined {
    const dataDir = process.env.AGENT_DATA_DIR;
    const env = dataDir ? memoryRuntimeEnvironment(dataDir) : process.env;
    const fingerprint = JSON.stringify([dataDir, ...memoryRuntimeKeys.map(key => env[key])]);
    if (fingerprint === this.memoryExtractionFingerprint) return this.memoryExtraction;
    this.memoryExtractionFingerprint = fingerprint;
    this.memoryExtraction?.stop();
    this.memoryExtraction = !dataDir ? undefined : configuredExtractionQueue(join(this.runtimeDirectory, "memory-jobs"), async source => {
      const snapshot = this.state.memoryRun?.(source.sessionId, source.runId);
      return snapshot ? nativeMemoryMessages(snapshot.run, snapshot.events) : null;
    }, () => logGlobal("warn", "native-broker", "Memory extraction will retry"),
    () => createMemoryService(dataDir, env), env);
    this.memoryExtraction?.start();
    return this.memoryExtraction;
  }
}
