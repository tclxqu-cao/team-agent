import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SESSION_HISTORY_TOOL, sessionHistoryRequest } from "@agent/core";
import { NativeRuntimeBrokerClient } from "../broker/native-runtime-broker.js";

export function sessionHistoryTool(env: Record<string, string | undefined>) {
  const threadKey = env.AGENTROAM_HISTORY_THREAD_KEY;
  const recordId = env.AGENTROAM_HISTORY_RECORD_ID;
  const directory = env.AGENTROAM_HISTORY_RUNTIME_DIR;
  if (!threadKey || !recordId || !directory) return undefined;
  const client = new NativeRuntimeBrokerClient({ directory });
  return {
    ...SESSION_HISTORY_TOOL,
    async execute(input: unknown) {
      return client.recallSessionHistory(threadKey, recordId, sessionHistoryRequest.parse(input));
    },
  };
}

export function sessionHistoryScope(env: Record<string, string | undefined>): Record<string, string> | undefined {
  const { AGENTROAM_HISTORY_THREAD_KEY, AGENTROAM_HISTORY_RECORD_ID, AGENTROAM_HISTORY_RUNTIME_DIR } = env;
  if (!AGENTROAM_HISTORY_THREAD_KEY || !AGENTROAM_HISTORY_RECORD_ID || !AGENTROAM_HISTORY_RUNTIME_DIR) return undefined;
  return { AGENTROAM_HISTORY_THREAD_KEY, AGENTROAM_HISTORY_RECORD_ID, AGENTROAM_HISTORY_RUNTIME_DIR };
}

export async function runSessionHistoryMcpStdio() {
  const tool = sessionHistoryTool(process.env);
  if (!tool) throw new Error("Session history requires a bound conversation");
  const server = new Server({ name: "agentroam-history", version: "1.0.0" }, {
    capabilities: { tools: {} }, instructions: tool.description,
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [SESSION_HISTORY_TOOL] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      if (request.params.name !== tool.name) throw new Error("Unknown session history tool");
      return { content: [{ type: "text", text: JSON.stringify(await tool.execute(request.params.arguments ?? {})) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Session history unavailable" }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
