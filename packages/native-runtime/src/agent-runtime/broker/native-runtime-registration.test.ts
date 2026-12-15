import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_TYPES, type AgentType, type NativeAgentType } from "@agent/core";
import { CaRuntimeAdapter } from "../customer-agent/ca-runtime-adapter.js";
import { ClaudeRuntimeAdapter } from "../claude-code/claude-runtime-adapter.js";
import { CodexRuntimeAdapter } from "../codex/codex-runtime-adapter.js";
import { CopilotRuntimeAdapter } from "../copilot/copilot-runtime-adapter.js";
import { DeepSeekHarnessRuntimeAdapter } from "../deepseek-harness/deepseek-harness-runtime-adapter.js";
import { OpenCodeRuntimeAdapter } from "../opencode/opencode-runtime-adapter.js";
import { StdioNativeRuntimeAdapter } from "../transport/stdio-native-runtime-adapter.js";
import { AcpCliRuntimeAdapter } from "../acp/acp-cli-runtime-adapter.js";
import { QoderRuntimeAdapter } from "../qoder/qoder-runtime-adapter.js";
import { WorkBuddyRuntimeAdapter } from "../workbuddy/workbuddy-runtime-adapter.js";
import { ZCodeRuntimeAdapter } from "../zcode/zcode-runtime-adapter.js";
import { createNativeRuntimeBrokerHostRuntime, NativeRuntimeBrokerClient, NativeRuntimeBrokerHost } from "./native-runtime-broker.js";

afterEach(() => vi.restoreAllMocks());

describe("broker host native runtime registration", () => {
  it("exposes every registered native Agent through the shared facade without launching a CLI", async () => {
    for (const Adapter of [CaRuntimeAdapter, CodexRuntimeAdapter, ClaudeRuntimeAdapter, CopilotRuntimeAdapter, DeepSeekHarnessRuntimeAdapter, OpenCodeRuntimeAdapter, StdioNativeRuntimeAdapter]) {
      vi.spyOn(Adapter.prototype, "health").mockImplementation(async function (this: { agentType: AgentType }) {
        return { agentType: this.agentType, label: this.agentType, available: true };
      });
    }
    for (const Adapter of [AcpCliRuntimeAdapter, CopilotRuntimeAdapter, DeepSeekHarnessRuntimeAdapter, OpenCodeRuntimeAdapter, QoderRuntimeAdapter, WorkBuddyRuntimeAdapter, ZCodeRuntimeAdapter]) {
      vi.spyOn(Adapter.prototype, "getCapabilities").mockResolvedValue({});
    }
    const models = vi.spyOn(StdioNativeRuntimeAdapter.prototype, "listModels").mockImplementation(async function (this: { agentType: NativeAgentType }) {
      return [{ id: `${this.agentType}-native-model`, providerID: this.agentType }];
    });
    const directory = await mkdtemp(join(tmpdir(), "ar-registration-"));
    const host = new NativeRuntimeBrokerHost(directory, callbacks => createNativeRuntimeBrokerHostRuntime(undefined, callbacks));
    const client = new NativeRuntimeBrokerClient({ directory });
    try {
      await host.start();
      const health = await client.health();
      expect(health.map(entry => entry.agentType).sort()).toEqual([...AGENT_TYPES].sort());
      for (const agent of ["qoder", "zcode", "workbuddy", "copilot", "grok", "agy"] as const) {
        await expect(client.listModels(agent)).resolves.toEqual([{ id: `${agent}-native-model`, providerID: agent }]);
      }
      expect(models).toHaveBeenCalledTimes(6);
    } finally {
      await host.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
