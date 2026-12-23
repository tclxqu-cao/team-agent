import { configuredMemoryService, memoryRuntimeEnvironment } from "@agent/memory-providers";
import { MemorySaveTool, MemoryForgetTool } from "ca-agent/host";
import { basename, dirname, join, relative, resolve, isAbsolute } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";
import { BOT_TOOLS, isBotDelegationTool, isBotTool, SQLiteMemoryStore, SQLiteAgentStore, SQLiteLSPServerStore, LSPManager, MCPClient, SQLiteMCPServerStore, SQLiteSettingsStore, type MemoryScopeRef, type TodoServiceClient } from "@agent/core";

const memoryMutations = { agentroam_memory_save: MemorySaveTool, agentroam_memory_forget: MemoryForgetTool } as const;

const memoryMutationSchemas = Object.entries(memoryMutations).map(([name, Tool]) => {
  const properties = name === "agentroam_memory_save"
    ? { ...Tool.parameters.properties, scope: { type: "string", enum: ["project", "agent", "global"] } }
    : Tool.parameters.properties;
  return { name, description: Tool.description, inputSchema: { ...Tool.parameters, type: "object" as const, properties } };
});

/** Local bridge for interactive AgentRoam launches. No paths, process arguments,
 * or credentials are accepted from the model. Scheduled runs never install it. */
export const sessionToolSchemas = [
  {
    name: "agentroam_mcp_list",
    description: "列出 AgentRoam 设置中启用的 MCP 服务。指定 serverId 时列出该服务的工具和参数。",
    inputSchema: { type: "object", properties: { serverId: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "agentroam_mcp_call",
    description: "调用已启用的 AgentRoam MCP 工具。先用 agentroam_mcp_list 查询服务、工具名和参数。",
    inputSchema: { type: "object", properties: { serverId: { type: "string" }, tool: { type: "string" }, arguments: { type: "object" } }, required: ["serverId", "tool"], additionalProperties: false },
  },
  {
    name: "agentroam_memory_search", description: "查找 AgentRoam 历史决定和偏好。在询问用户重复确认前调用。结果来自本轮允许访问的工作区、角色、Bot 和全局记忆。",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  },
  ...memoryMutationSchemas,
  {
    name: "agentroam_lsp", description: "使用 AgentRoam 启用的语言服务器查询工作区文件。行列从 0 开始。",
    inputSchema: { type: "object", properties: {
      operation: { enum: ["diagnostics", "hover", "definition", "references"] }, file: { type: "string" },
      line: { type: "integer", minimum: 0 }, character: { type: "integer", minimum: 0 },
    }, required: ["operation", "file"], additionalProperties: false },
  },
  ...BOT_TOOLS,
];

interface SessionScope {
  roleIds?: string[];
  workspace?: string;
  allowBotTools?: false | "self" | "delegate";
  botMemoryId?: string;
}

function isBotMemoryScope(scope: SessionScope): boolean {
  return scope.allowBotTools === "self" || scope.allowBotTools === "delegate";
}

function botToolEnabled(scope: SessionScope, name: string): boolean {
  if (name === "bot_schedule") return scope.allowBotTools === "self" || scope.allowBotTools === "delegate";
  return scope.allowBotTools === undefined || (scope.allowBotTools === "delegate" && isBotDelegationTool(name));
}

export function scopedSessionToolSchemas(scope: SessionScope) {
  return sessionToolSchemas.filter(tool =>
    (!isBotTool(tool.name) || botToolEnabled(scope, tool.name))
    && (!tool.name.startsWith("agentroam_memory_") || !isBotMemoryScope(scope) || !!scope.botMemoryId));
}

export function sessionScope(env: Record<string, string | undefined>): SessionScope {
  const roleIds = JSON.parse(env.AGENTROAM_ROLE_IDS || "[]");
  if (!Array.isArray(roleIds) || roleIds.length > 20 || !roleIds.every(id => typeof id === "string")) throw new Error("智能体选择无效");
  const grant = env.AGENTROAM_BOT_TOOLS;
  const allowBotTools = grant === "0" ? false : grant === "delegate" || grant === "self" ? grant : undefined;
  const botMemoryId = env.AGENTROAM_BOT_MEMORY_ID;
  return { roleIds, workspace: env.AGENTROAM_WORKSPACE, botMemoryId, ...(allowBotTools === undefined ? {} : { allowBotTools }) };
}

export async function languageQuery(configs: import("@agent/core").LSPServerConfig[], scope: SessionScope, input: Record<string, unknown>) {
  if (!scope.workspace || !isAbsolute(scope.workspace) || typeof input.file !== "string") throw new Error("缺少工作区或文件");
  const workspace = realpathSync(scope.workspace);
  const path = realpathSync(resolve(workspace, input.file));
  const rel = relative(workspace, path);
  const stat = statSync(path);
  if (rel.startsWith("..") || isAbsolute(rel) || !stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("文件超出工作区或过大");
  const manager = new LSPManager();
  const config = manager.configForFile(path, configs);
  if (!config) throw new Error("该文件未启用对应的语言服务器");
  const { operation, line, character } = input;
  try {
    const client = await manager.getClient({ ...config, env: { ...config.env, AGENTROAM_TODO_DESCRIPTOR: "", AGENTROAM_SESSION_TOOLS: "" } }, workspace);
    client.openDocument(path);
    if (operation === "diagnostics") return await client.getDiagnostics(path);
    if ((operation === "hover" || operation === "definition" || operation === "references")
      && typeof line === "number" && Number.isSafeInteger(line) && line >= 0
      && typeof character === "number" && Number.isSafeInteger(character) && character >= 0)
      return await client[operation](path, line, character);
    throw new Error("无效的语言服务查询");
  } finally { await manager.shutdownAll(); }
}

export function sessionTools(descriptor: string, verify: () => Promise<boolean>, scope: SessionScope = {}, service?: Pick<TodoServiceClient, "call">) {
  const directory = dirname(realpathSync(descriptor));
  const data = dirname(directory);
  if (basename(directory) !== "todo-credentials" || basename(data) !== ".agent-data" || !existsSync(join(data, "agent.db"))) return;
  return async (name: string, input: Record<string, unknown>) => {
    if (!await verify()) throw new Error("当前会话不能调用 AgentRoam MCP");
    const root = dirname(data);
    const settings = new SQLiteSettingsStore(root);
    const roles: import("@agent/core").AgentDefinition[] = [];
    for (const id of scope.roleIds ?? []) {
      const agent = await new SQLiteAgentStore(root).get(id);
      if (!agent || !JSON.parse(settings.get("activeAgentIds") || "[]").includes(id)) throw new Error("当前角色不可用");
      roles.push(agent);
    }
    if (isBotTool(name)) {
      if (!service || !botToolEnabled(scope, name) || roles.some(a => a.capabilities.disableTools
        || a.capabilities.enabledTools.length && !a.capabilities.enabledTools.includes(name))) {
        throw new Error("当前会话未启用该 Bot 工具");
      }
      return service.call("bot_tool", { name, input });
    }
    if (name === "agentroam_memory_search" || Object.hasOwn(memoryMutations, name)) {
      if (isBotMemoryScope(scope) && !scope.botMemoryId) throw new Error("当前 Bot 已关闭记忆");
      const memory = configuredMemoryService(new SQLiteMemoryStore(root), memoryRuntimeEnvironment(root));
      const workspace = scope.workspace ? resolve(scope.workspace) : undefined;
      const agentIds = scope.botMemoryId ? [scope.botMemoryId] : roles.map(role => role.id);
      const scopes: MemoryScopeRef[] = [
        ...agentIds.map(scopeId => ({ scope: "agent" as const, scopeId })),
        ...(workspace ? [{ scope: "project" as const, scopeId: workspace }] : []),
        { scope: "global", scopeId: "" },
      ];
      if (name === "agentroam_memory_search") {
        if (typeof input.query !== "string" || !input.query.trim() || input.query.length > 8000) throw new Error("搜索词无效");
        return memory.generateContext(input.query, 1200, { scopes });
      }
      const Tool = memoryMutations[name as keyof typeof memoryMutations];
      const tool = new Tool(memory, {
        scopes, agentId: agentIds.length === 1 ? agentIds[0] : undefined, projectId: workspace,
        defaultScope: scope.botMemoryId ? "agent" : workspace ? "project" : "global",
      });
      const result = await tool.execute(input, { workingDirectory: workspace ?? root, sessionId: "" });
      if (result.isError) throw new Error(result.content);
      return { message: result.content, ...result.metadata };
    }
    if (name === "agentroam_lsp") {
      if (roles.some(a => a.capabilities.disableTools || a.capabilities.enabledTools.length && !a.capabilities.enabledTools.includes("read_file"))) throw new Error("当前角色未启用文件读取");
      return languageQuery(await new SQLiteLSPServerStore(root).list(), scope, input);
    }
    const allowed = JSON.parse(settings.get("enabledMCPServers") ?? "null");
    const servers = (await new SQLiteMCPServerStore(root).list()).filter(s =>
      (allowed === null || (Array.isArray(allowed) && allowed.includes(s.id)))
      && roles.every(a => !a.capabilities.disableMCPServers && (!a.capabilities.enabledMCPServers.length || a.capabilities.enabledMCPServers.includes(s.id))));
    const listing = name === "agentroam_mcp_list";
    if (listing && input.serverId === undefined) return servers.map(({ id, name }) => ({ id, name }));
    const config = servers.find(s => s.id === input.serverId);
    if (!config || (!listing && name !== "agentroam_mcp_call")) throw new Error("未启用该 MCP 服务或工具");
    const client = new MCPClient(config.id);
    try {
      // Child servers do not need the launcher's service descriptor.
      const env = config.transport === "stdio" ? { ...config.env, AGENTROAM_TODO_DESCRIPTOR: "", AGENTROAM_DISCOVERY_DIR: "", AGENTROAM_SESSION_TOOLS: "" } : config.env;
      await client.connect({ ...config, env });
      const tools = await client.listTools();
      if (listing) return tools;
      const tool = tools.find(t => t.name === input.tool);
      if (!tool) throw new Error("MCP 工具不存在");
      return await client.callTool(tool.name, input.arguments ?? {});
    } finally { client.disconnect(); }
  };
}
