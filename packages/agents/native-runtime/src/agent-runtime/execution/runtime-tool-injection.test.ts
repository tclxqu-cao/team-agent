import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NATIVE_AGENT_TYPES, TodoServiceClient } from "@agent/core";

const state = vi.hoisted(() => ({ entry: "" }));
vi.mock("node:module", async importOriginal => ({
  ...await importOriginal<typeof import("node:module")>(),
  createRequire: () => ({ resolve: () => state.entry }),
}));
import { nativeTodoMcpConfiguration, prepareTodoInjection } from "./runtime-tool-injection";

const context = {
  serviceId: "service-'\"-$(echo unintended)-中文",
  ownerId: "owner",
  descriptorPath: "C:\\Users\\Other User\\Agent Data\\todo.json",
  discoveryDirectory: "D:\\Agent Data\\services",
};
afterEach(() => vi.unstubAllEnvs());

describe("portable Todo MCP launcher", () => {
  it.each(NATIVE_AGENT_TYPES)("mounts the Bot scheduling scope on initial %s session creation", async engine => {
    state.entry = join(tmpdir(), "runtime.mjs");
    const check = vi.spyOn(TodoServiceClient.prototype, "call").mockResolvedValue({ serviceId: context.serviceId });
    try {
      const result = await prepareTodoInjection({ ...context, botTools: "self" }, engine);
      expect(result).toMatchObject({ status: "configured", configuration: {
        env: { AGENTROAM_BOT_TOOLS: "self", AGENTROAM_SESSION_TOOLS: "1" },
      } });
    } finally { check.mockRestore(); }
  });

  it("makes OpenCode Todo readiness optional for chat and required for scheduled execution", async () => {
    state.entry = join(tmpdir(), "runtime.mjs");
    const request = vi.spyOn(TodoServiceClient.prototype, "call").mockResolvedValue({ serviceId: context.serviceId });
    try {
      const ordinary = await prepareTodoInjection(context, "opencode");
      expect(ordinary).toMatchObject({ status: "configured", configuration: { readiness: "optional" } });

      const scheduled = await prepareTodoInjection({ ...context, executionId: "execution" }, "opencode");
      expect(scheduled.status).toBe("configured");
      if (scheduled.status === "configured") expect(scheduled.configuration.readiness).toBeUndefined();
      expect(request.mock.calls).toEqual([["identity"], ["identity"]]);
    } finally { request.mockRestore(); }
  });

  it("executes argv safely from a module path containing spaces and quotes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentroam todo-'"));
    try {
      state.entry = join(directory, "todo module.mjs");
      await writeFile(state.entry, "export async function runTodoMcpStdio(options) { console.log(JSON.stringify({options, descriptor: process.env.AGENTROAM_TODO_DESCRIPTOR, registry: process.env.AGENTROAM_DISCOVERY_DIR})) }\n");
      vi.stubEnv("AGENT_NATIVE_NODE_BIN", process.execPath);
      const config = nativeTodoMcpConfiguration(context);
      const { stdout } = await promisify(execFile)(config.command, config.args, { env: { ...process.env, ...config.env }, windowsHide: true, timeout: 30000 });
      expect(JSON.parse(stdout)).toEqual({ options: { serviceId: context.serviceId }, descriptor: context.descriptorPath, registry: context.discoveryDirectory });
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 45000);

  it.each(["C:\\Program Files\\Node\\node.exe", "/opt/custom runtime/node"])("preserves the selected runtime executable: %s", command => {
    state.entry = join(tmpdir(), "agent data", "runtime.mjs");
    vi.stubEnv("AGENT_NATIVE_NODE_BIN", command);
    expect(nativeTodoMcpConfiguration(context).command).toBe(command);
  });

  it("uses the current process and enables Node mode when hosted in Electron", () => {
    const original = Object.getOwnPropertyDescriptor(process.versions, "electron");
    Object.defineProperty(process.versions, "electron", { configurable: true, value: "fixture" });
    vi.stubEnv("AGENT_NATIVE_NODE_BIN", "");
    try {
      const config = nativeTodoMcpConfiguration(context);
      expect(config.command).toBe(process.execPath);
      expect(config.env.ELECTRON_RUN_AS_NODE).toBe("1");
    } finally {
      if (original) Object.defineProperty(process.versions, "electron", original);
      else delete (process.versions as Record<string, string | undefined>).electron;
    }
  });
});
