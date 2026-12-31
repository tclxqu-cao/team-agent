import { describe, expect, it } from "vitest";
import { ToolRegistry } from "ca-agent/host";
import { MCPManager } from "@agent/core";
import { createServer } from "node:http";
import { once } from "node:events";
import { connectRunMcpServers } from "./shared-run-config";

function server(id: string, failure?: "start" | "tools") {
  const script = failure === "start" ? "process.exit(1)" : `
    require("node:readline").createInterface({ input:process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line);
      if (method === "tools/list" && ${failure === "tools"}) process.exit(1);
      const result = method === "tools/list"
        ? { tools: [{ name:"ping", description:"ping", inputSchema:{type:"object"} }] }
        : method === "tools/call" ? "pong" : {};
      console.log(JSON.stringify({ jsonrpc:"2.0", id, result }));
    });
  `;
  return { id, name: id, command: process.execPath, args: ["-e", script], transport: "stdio" as const };
}

describe("MCP failures during run setup", () => {
  it("skips only broken servers and still calls tools before and after them", async () => {
    const tools = new ToolRegistry();
    const manager = new MCPManager(tools);
    try {
      const skipped = await connectRunMcpServers(manager, [
        server("first"), server("phone", "start"), server("blocked"), server("tools", "tools"), server("last"),
      ], ["first", "phone", "tools", "last"]);
      expect(skipped).toEqual(["phone", "tools"]);
      expect(manager.listServers().map(s => s.id)).toEqual(["first", "last"]);
      expect(tools.getAll().map(t => t.name)).toEqual(["mcp_first_ping", "mcp_last_ping"]);
      for (const id of ["first", "last"]) expect(await manager.getClient(id)?.callTool("ping", {})).toBe("pong");
    } finally {
      for (const { id } of manager.listServers()) await manager.disconnectServer(id);
    }
  }, 30000);

  it("does not wait forever when an SSE server closes before announcing its endpoint", async () => {
    const endpoint = createServer((_request, response) => response.end());
    endpoint.listen(0, "127.0.0.1");
    try {
      await once(endpoint, "listening");
      const address = endpoint.address();
      if (!address || typeof address === "string") throw new Error("No test port");
      const broken = { id: "closed", name: "closed", transport: "sse" as const, url: "http://127.0.0.1:" + address.port };
      expect(await connectRunMcpServers(new MCPManager(), [broken])).toEqual(["closed"]);
    } finally {
      endpoint.close();
    }
  });

  it("keeps explicit connection checks strict and allows a run without any MCP tools", async () => {
    const manager = new MCPManager();
    await expect(manager.connectServer(server("phone", "start"))).rejects.toThrow("exited with code 1");
    expect(await connectRunMcpServers(manager, [server("phone", "start")])).toEqual(["phone"]);
    expect(manager.listServers()).toEqual([]);
  }, 15000);
});
