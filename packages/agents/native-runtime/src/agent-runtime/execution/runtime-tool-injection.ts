import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { AgentEvent, NativeAgentType } from "@agent/core";
import { TodoServiceClient } from "@agent/core";

export const TODO_MCP_UNAVAILABLE_EVENT = {
  type: "runtime_progress",
  progressId: "todo-mcp:unavailable",
  phase: "status",
  status: "failed",
  label: "个人待办工具未接入",
  detail: "当前会话未能连接个人待办服务，本轮无法通过个人待办工具读写日历待办。",
} as const satisfies AgentEvent;

export interface NativeTodoMcpConfiguration {
  command: string;
  args: string[];
  env: Record<string, string>;
  readiness?: "required" | "optional" | "background";
}

export function historyOnlyMcp(configuration: NativeTodoMcpConfiguration): boolean {
  return !!configuration.env.AGENTROAM_HISTORY_THREAD_KEY && !configuration.env.AGENTROAM_TODO_DESCRIPTOR;
}

export function runtimeMcpServerName(configuration: NativeTodoMcpConfiguration): string {
  return historyOnlyMcp(configuration) ? "agentroam-history" : "agentroam-todo";
}

export function runtimeMcpExpectedTools(configuration: NativeTodoMcpConfiguration): string[] {
  if (historyOnlyMcp(configuration)) return ["session_history"];
  return configuration.env.AGENTROAM_HISTORY_THREAD_KEY ? ["todo_get", "session_history"] : ["todo_get"];
}

/** Mount a read-only history tool on just this switched session. When an
 * interactive Todo bridge already exists, share its transport. */
export function withSessionHistoryMcp(
  configuration: NativeTodoMcpConfiguration | null | undefined,
  threadKey: string,
  recordId: string,
  directory: string,
): NativeTodoMcpConfiguration {
  const historyEnv = { AGENTROAM_HISTORY_THREAD_KEY: threadKey, AGENTROAM_HISTORY_RECORD_ID: recordId, AGENTROAM_HISTORY_RUNTIME_DIR: directory };
  if (configuration) return { ...configuration, readiness: "required", env: { ...configuration.env, ...historyEnv } };
  const entry = createRequire(import.meta.url).resolve("@agent/native-runtime");
  const command = process.env.AGENT_NATIVE_NODE_BIN?.trim() || process.execPath;
  return {
    command,
    args: ["--input-type=module", "-e", `import(${JSON.stringify(pathToFileURL(entry).href)}).then(m=>m.runSessionHistoryMcpStdio()).catch(e=>{console.error(e.message);process.exitCode=1})`],
    env: { ...historyEnv, ...(command === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
  };
}
export interface RuntimeTodoContext {
  /** Some clients only mount MCP at session creation. */
  botTools?: "self" | "delegate";
  serviceId: string; ownerId: string; descriptorPath: string; relayPath?: string;
  executionId?: string; model?: string;
  discoveryDirectory?: string;
}
export const TODO_NATIVE_INJECTION_SUPPORT: Record<NativeAgentType, string> = {
  "claude-code": "session", qoder: "session", workbuddy: "launch",
  codex: "session",
  opencode: "launch",
  zcode: "session", "deepseek-harness": "command-bridge", copilot: "session",
  grok: "AgentRoam Todo MCP injection is not configured for Grok CLI",
  agy: "AgentRoam Todo MCP injection is not configured for Antigravity CLI",
};
export function nativeTodoMcpConfiguration(
  context: RuntimeTodoContext,
  readiness: NativeTodoMcpConfiguration["readiness"] = "required",
): NativeTodoMcpConfiguration {
  const entry = createRequire(import.meta.url).resolve("@agent/native-runtime");
  const registry = context.discoveryDirectory ?? process.env.AGENTROAM_DISCOVERY_DIR;
  const command = process.env.AGENT_NATIVE_NODE_BIN?.trim() || process.execPath;
  const defer = readiness === "background" ? ",deferServiceCheck:true" : "";
  return {
    command,
    args: ["--input-type=module", "-e", `import(${JSON.stringify(pathToFileURL(entry).href)}).then(m=>m.runTodoMcpStdio({serviceId:${JSON.stringify(context.serviceId)}${defer}})).catch(e=>{console.error(e.message);process.exitCode=1})`],
    env: {
      AGENTROAM_TODO_DESCRIPTOR: context.descriptorPath,
      AGENTROAM_SESSION_TOOLS: context.executionId ? "0" : "1",
      ...(!context.executionId && context.botTools ? { AGENTROAM_BOT_TOOLS: context.botTools } : {}),
      ...(registry ? { AGENTROAM_DISCOVERY_DIR: registry } : {}),
      ...(command === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    },
    ...(readiness !== "required" ? { readiness } : {}),
  };
}
export async function prepareTodoInjection(context: RuntimeTodoContext, agentType: NativeAgentType) {
  // The ACP clients mount interactive tools on session/new and session/load.
  // Scheduled Todo admission still uses its own execution support matrix.
  const support = !context.executionId && (agentType === "grok" || agentType === "agy")
    ? "session" : TODO_NATIVE_INJECTION_SUPPORT[agentType];
  if (!["session", "launch", "command-bridge"].includes(support)) return { status: "unsupported" as const, reason: support };
  if (agentType === "codex" && !context.executionId) {
    return { status: "configured" as const, configuration: nativeTodoMcpConfiguration(context, "background") };
  }
  const client = new TodoServiceClient({ serviceId: context.serviceId, descriptorPath: context.descriptorPath, registry: context.discoveryDirectory });
  await client.call("identity");
  const readiness = agentType === "opencode" && !context.executionId ? "optional" : "required";
  return { status: "configured" as const, configuration: nativeTodoMcpConfiguration(context, readiness) };
}

/** Resolve in the external Node package. Next bundles require.resolve as a numeric module ID. */
export function languageMcpLaunch() {
  const entry = createRequire(import.meta.url).resolve("@agent/native-runtime");
  const script = "import(" + JSON.stringify(pathToFileURL(entry).href) + ").then(m=>m.runLanguageMcpStdio())";
  return { command: process.env.AGENT_NATIVE_NODE_BIN || process.execPath, args: ["--input-type=module", "-e", script] };
}
