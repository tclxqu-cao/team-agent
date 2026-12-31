import { languageQuery, scopedSessionToolSchemas, sessionScope, sessionTools, sessionToolSchemas } from "./session-tools.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { TodoServiceClient } from "@agent/core";
import { TODO_EXECUTION_INSTRUCTIONS, TODO_TOOLS, TODO_TOOL_INSTRUCTIONS, todoToolOperation } from "@agent/core";
import { sessionHistoryTool } from "../agent-runtime/execution/session-history-mcp.js";
export function createTodoMcpServer(client: Pick<TodoServiceClient, "call">, scope: string, session?: ReturnType<typeof sessionTools>, schemas = sessionToolSchemas, history?: ReturnType<typeof sessionHistoryTool>) {
  const bridge = scope === "manage" ? session : undefined;
  const allowed = scope === "execution" ? TODO_TOOLS.filter(t => ["todo_get", "todo_report_execution"].includes(t.name)) : TODO_TOOLS.filter(t => t.name !== "todo_report_execution");
  const historyTool = scope === "manage" ? history : undefined;
  const instructions = scope === "execution" ? TODO_EXECUTION_INSTRUCTIONS : [TODO_TOOL_INSTRUCTIONS, historyTool?.description].filter(Boolean).join("\n");
  const server = new Server({ name: "agentroam-todo", version: "1.0.0" }, { capabilities: { tools: {} }, instructions });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...allowed, ...(bridge ? schemas : []), ...(historyTool ? [{ name: historyTool.name, description: historyTool.description, inputSchema: historyTool.inputSchema }] : [])] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      if (historyTool && request.params.name === historyTool.name) {
        return { content: [{ type: "text", text: JSON.stringify(await historyTool.execute(request.params.arguments ?? {})) }] };
      }
      if (bridge && schemas.some(t => t.name === request.params.name)) {
        const result = await bridge(request.params.name, request.params.arguments ?? {});
        return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
      }
      if (!allowed.some(t => t.name === request.params.name)) throw new Error("Tool not permitted by this credential");
      const { operation, args } = todoToolOperation(request.params.name, request.params.arguments ?? {});
      const result = await client.call(operation, args);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) { return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : "Todo operation failed", code: (error as { code?: string })?.code }) }] }; }
  });
  return server;
}
export async function runTodoMcpStdio(options: { serviceId: string; descriptorPath?: string; deferServiceCheck?: boolean }): Promise<void> {
  const descriptorPath = options.descriptorPath ?? process.env.AGENTROAM_TODO_DESCRIPTOR;
  if (!descriptorPath) throw new Error("A scoped Todo credential descriptor is required");
  const client = new TodoServiceClient({ serviceId: options.serviceId, descriptorPath });
  // Interactive sessions can advertise tools from the local manage descriptor.
  // Every tool call still discovers and authenticates the Todo service.
  const useLocalScope = options.deferServiceCheck && (await client.credential()).scope === "manage";
  const scope = useLocalScope ? "manage" : (await client.call("identity")).scope;
  if (scope !== "manage" && scope !== "execution") throw new Error("Runtime relay credentials cannot open MCP");
  // Older interactive brokers provided the descriptor via the environment
  // before the session-tools flag existed. Direct stdio callers stay opt-in.
  const interactiveLaunch = process.env.AGENTROAM_SESSION_TOOLS === "1"
    || (process.env.AGENTROAM_SESSION_TOOLS === undefined && !options.descriptorPath && !!process.env.AGENTROAM_TODO_DESCRIPTOR);
  const interactiveScope = interactiveLaunch ? sessionScope(process.env) : {};
  const session = scope === "manage" && interactiveLaunch
    ? sessionTools(descriptorPath, async () => {
      const identity = await client.call("identity");
      return identity.scope === "manage" && identity.serviceId === options.serviceId;
    }, interactiveScope, client) : undefined;
  await createTodoMcpServer(client, scope, session, scopedSessionToolSchemas(interactiveScope), interactiveLaunch ? sessionHistoryTool(process.env) : undefined).connect(new StdioServerTransport());
}

/** A manually exported LSP snapshot exposes only language queries. No gateway
 * credentials, memory, Todo or workspace settings are loaded by this server. */
export async function runLanguageMcpStdio() {
  const config = JSON.parse(process.env.AGENTROAM_LANGUAGE_SERVER || "null");
  delete process.env.AGENTROAM_LANGUAGE_SERVER;
  if (!config?.command || !Array.isArray(config.fileTypes)) throw new Error("缺少语言服务器配置");
  const server = new Server({ name: "agentroam-lsp", version: "1.0.0" }, { capabilities: { tools: {} } });
  const tool = sessionToolSchemas.find(t => t.name === "agentroam_lsp")!;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    if (request.params.name !== tool.name) throw new Error("未知工具");
    const result = await languageQuery([config], { workspace: process.cwd() }, request.params.arguments ?? {});
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  await server.connect(new StdioServerTransport());
}
