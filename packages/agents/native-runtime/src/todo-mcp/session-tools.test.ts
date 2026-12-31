import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { SQLiteMCPServerStore, SQLiteSettingsStore } from "@agent/core";
import { sessionTools } from "./session-tools";

describe("interactive workspace MCP", () => {
  it("runs a real stdio fixture and enforces authorization and enablement at call time", async () => {
    const root = mkdtempSync(join(tmpdir(), "ar-local-tool-"));
    try {
      const store = new SQLiteMCPServerStore(root);
      const settings = new SQLiteSettingsStore(root);
      const dir = join(root, ".agent-data", "todo-credentials");
      mkdirSync(dir, { recursive: true });
      const descriptor = join(dir, "test.json");
      writeFileSync(descriptor, "{}");
      const script = [
        'require("node:readline").createInterface({input:process.stdin}).on("line", line=>{',
        'const {id,method,params}=JSON.parse(line);',
        'const result = method==="tools/list"? {tools:[{name:"echo",inputSchema:{type:"object"}}]}',
        ':method==="tools/call"? {value:params.arguments.value, leaked:!!process.env.AGENTROAM_TODO_DESCRIPTOR}:{};',
        'console.log(JSON.stringify({jsonrpc:"2.0",id,result}))});',
      ].join("\n");
      await store.save({ id: "service", name: "Echo", transport: "stdio", command: process.execPath, args: ["-e", script] });
      let authorized = false;
      const call = sessionTools(descriptor, async () => authorized)!;
      await expect(call("agentroam_mcp_list", {})).rejects.toThrow();
      authorized = true;
      expect(await call("agentroam_mcp_list", {})).toEqual([{ id: "service", name: "Echo" }]);
      const input = { serverId: "service", tool: "echo", arguments: { value: 12 } };
      expect(await call("agentroam_mcp_call", input)).toEqual({ value: 12, leaked: false });
      settings.set("enabledMCPServers", "[]");
      await expect(call("agentroam_mcp_call", input)).rejects.toThrow();
      settings.set("enabledMCPServers", "null");
      await store.setEnabled("service", false);
      expect(await call("agentroam_mcp_list", {})).toEqual([]);
    } finally { rmSync(root, { force: true, recursive: true }); }
  });
});

it("limits the selected role's MCP and memories and resolves its native model without secrets", async () => {
  const root = mkdtempSync(join(tmpdir(), "ar-role-"));
  try {
    const { SQLiteAgentStore } = await import("@agent/core");
    const { SQLiteMemoryStore } = await import("@agent/memory-providers");
    const { roleModel } = await import("../agent-runtime/execution/role-model");
    const store = new SQLiteSettingsStore(root);
    const dir = join(root, ".agent-data", "todo-credentials");
    mkdirSync(dir, { recursive: true });
    const descriptor = join(dir, "test.json");
    writeFileSync(descriptor, "{}");
    const memory = new SQLiteMemoryStore(root);
    for (const id of ["a","b"]) {
      await new SQLiteMCPServerStore(root).save({ id, name: id, transport: "stdio", command: "test" });
      await memory.set({ name: "style", description: "style", type: "user", scope: "agent", scopeId: id, content: "style of role " + id });
    }
    await new SQLiteAgentStore(root).create({ id: "a", name: "A", description: "", systemPrompt: "", isDefault: false, contextPlaceholders: [],
      capabilities: { enabledMCPServers: ["a"], enabledSkills: [], enabledTools: [], profileId: "p" }, created: "", updated: "" });
    store.set("activeAgentIds", '["a"]');
    store.set("profiles", JSON.stringify([{ id: "p", modelId: "m", apiKey: "hidden" }]));
    const call = sessionTools(descriptor, async () => true, { roleIds: ["a"] })!;
    expect(await call("agentroam_mcp_list", {})).toEqual([{ id: "a", name: "a" }]);
    expect(await call("agentroam_memory_search", { query: "style" })).toContain("role a");
    expect(await call("agentroam_memory_search", { query: "style" })).not.toContain("role b");
    expect(await call("agentroam_memory_save", {
      name: "agent-preference", scope: "agent", type: "user",
      description: "Mobile QA preference", content: "Mobile reports include an actual device screenshot",
    })).toMatchObject({ scope: "agent", name: "agent-preference" });
    expect(await memory.get("agent-preference", { scopes: [{ scope: "agent", scopeId: "a" }] })).not.toBeNull();
    expect(await memory.get("agent-preference", { scopes: [{ scope: "agent", scopeId: "b" }] })).toBeNull();
    await expect(call("agentroam_memory_forget", { name: "agent-preference" })).resolves.toMatchObject({ scope: "agent" });
    expect(await memory.get("agent-preference", { scopes: [{ scope: "agent", scopeId: "a" }] })).toBeNull();
    expect(await roleModel(descriptor, ["a"], async () => [{ id: "m", providerID: "native" }])).toEqual({ id: "m", providerID: "native" });
    await expect(roleModel(descriptor, ["a"], async () => [{ id: "m", providerID: "a" }, { id: "m", providerID: "b" }])).rejects.toThrow("唯一");
    store.set("activeAgentIds", "[]");
    await expect(call("agentroam_mcp_list", {})).rejects.toThrow("角色");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("queries a real stdio language server fixture and handles multibyte LSP frames", async () => {
  const { languageQuery } = await import("./session-tools");
  const root = mkdtempSync(join(tmpdir(), "ar-lsp-"));
  try {
    const script = `
      let buffer = Buffer.alloc(0);
      process.stdin.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const end = buffer.indexOf("\\r\\n\\r\\n");
          if (end < 0) return;
          const length = Number(buffer.toString("ascii", 0, end).split(":")[1]);
          if (buffer.length < end+4+length) return;
          const {id,method} = JSON.parse(buffer.toString("utf8", end+4, end+4+length));
          buffer = buffer.subarray(end+4+length);
          if (!id) continue;
          const body = JSON.stringify({jsonrpc:"2.0",id,result:method==="textDocument/hover"?{contents:"中文说明"}:{}});
          process.stdout.write("Content-Length: "+Buffer.byteLength(body)+"\\r\\n\\r\\n"+body);
        }
      });`;
    const config = { id: "ts", name: "ts", language: "typescript", fileTypes: [".ts"], enabled: true, command: process.execPath, args: ["-e", script] };
    writeFileSync(join(root, "main.ts"), "const a = 1;");
    const query = { file: "main.ts", operation: "hover", line: 0, character: 1 };
    expect(await languageQuery([config], { workspace: root }, query)).toEqual({ contents: "中文说明" });
    await expect(languageQuery([config], { workspace: root }, { ...query, file: process.execPath })).rejects.toThrow("工作区");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
