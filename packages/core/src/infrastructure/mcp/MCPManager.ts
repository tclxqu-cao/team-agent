import type { IMCPManager, IMCPClient, MCPServerConfig, MCPTool } from '../../domain/mcp/entities.js';
import type { IToolRegistry, ITool } from '../../domain/tool/entities.js';
import { MCPClient } from './MCPClient.js';
import { z } from "zod";

export class MCPManager implements IMCPManager {
  private readonly clients = new Map<string, IMCPClient>();
  private readonly registeredTools = new Map<string, string[]>();

  constructor(private readonly toolRegistry?: IToolRegistry) {}

  async connectServer(config: MCPServerConfig): Promise<IMCPClient> {
    const client = new MCPClient(config.id);
    const registered: string[] = [];
    try {
      await client.connect(config);
      if (this.toolRegistry) await this.registerMCPTools(client, registered);
      this.clients.set(config.id, client);
      this.registeredTools.set(config.id, registered);
      return client;
    } catch (error) {
      client.disconnect();
      for (const name of registered) this.toolRegistry?.unregister(name);
      throw error;
    }
  }

  async disconnectServer(serverId: string): Promise<void> {
    const client = this.clients.get(serverId);
    if (client) {
      // A failed transport may never answer a second tools/list during cleanup.
      for (const name of this.registeredTools.get(serverId) ?? []) this.toolRegistry?.unregister(name);
      this.registeredTools.delete(serverId);
      client.disconnect();
      this.clients.delete(serverId);
    }
  }

  getClient(serverId: string): IMCPClient | undefined {
    return this.clients.get(serverId);
  }

  listServers(): MCPServerConfig[] {
    return Array.from(this.clients.values()).map((c) => ({
      id: c.serverId,
      name: c.serverId,
      command: "",
      args: [],
      transport: "stdio" as const,
    }));
  }

  async discoverAllTools(): Promise<Map<string, MCPTool[]>> {
    const result = new Map<string, MCPTool[]>();
    for (const [id, client] of this.clients) {
      try {
        const tools = await client.listTools();
        result.set(id, tools);
      } catch {
        result.set(id, []);
      }
    }
    return result;
  }

  private async registerMCPTools(client: IMCPClient, registered: string[]): Promise<void> {
    const tools = await client.listTools();
    for (const mcpTool of tools) {
      const toolName = `mcp_${client.serverId}_${mcpTool.name}`;
      const mcpToolAdapter: ITool = {
        name: toolName,
        description: `[MCP:${client.serverId}] ${mcpTool.description}`,
        parameters: mcpTool.parameters,
        schema: z.object({}).passthrough(),
        networkAccess: "unknown",
        execute: async (params) => {
          const result = await client.callTool(mcpTool.name, params);
          const content = typeof result === "string"
            ? result
            : (result as { content?: Array<{ type: string; text?: string }> }).content?.map((c) => c.text ?? "").join("\n") ?? JSON.stringify(result);
          return { toolCallId: "", content };
        },
      };
      this.toolRegistry?.register(mcpToolAdapter);
      registered.push(toolName);
    }
  }
}
