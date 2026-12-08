import type { MCPServerConfig } from "@agent/core";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CaModelSettings } from "../../domain/run/input.js";

export class CaSettings {
  constructor(private readonly directory: string) {}

  async model(): Promise<CaModelSettings | null> {
    const model = process.env.CA_AGENT_MODEL;
    if (model) return {
      modelId: model,
      provider: process.env.CA_AGENT_PROVIDER || "openai",
      apiKey: process.env.CA_AGENT_API_KEY ?? process.env.OPENAI_API_KEY,
      baseUrl: process.env.CA_AGENT_BASE_URL,
    };
    try {
      return JSON.parse(await readFile(join(this.directory, "model.json"), "utf8")) as CaModelSettings;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async mcpServers(): Promise<MCPServerConfig[]> {
    let data: unknown;
    try {
      data = JSON.parse(await readFile(join(this.directory, "mcp.json"), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (!Array.isArray(data) || data.some(config => !config || typeof config.id !== "string" || typeof config.name !== "string"
      || !["stdio", "sse", "streamableHttp"].includes(config.transport))) {
      throw new Error("CA mcp.json must contain an array of MCP server configurations");
    }
    return data as MCPServerConfig[];
  }

  async saveModel(settings: CaModelSettings): Promise<void> {
    const staged = join(this.directory, "model-" + randomUUID() + ".tmp");
    await writeFile(staged, JSON.stringify(settings), { mode: 0o600 });
    await rename(staged, join(this.directory, "model.json"));
  }
}
