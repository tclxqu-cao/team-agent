import { describe, it, expect, afterEach, vi } from "vitest";
import { parseNativeTurnInput } from "@agent/core/browser";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BusinessCatalog } from "./business-catalog";
import { SharedSettingsService } from "./shared-settings";
import { nativeSettings } from "./native-settings";
import { nativeTurnInput } from "./native-turn";
import { configGroup } from "./native-files";

const dirs: string[] = [];
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { force: true, recursive: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ar-sync-"));
  dirs.push(root);
  const catalog = new BusinessCatalog(root), settings = new SharedSettingsService(root, {});
  const invoke = (request: Record<string, unknown>) => nativeSettings(catalog, request, root, settings);
  return { root, catalog, settings, invoke };
}

describe("explicit native synchronization", () => {
  it("previews without writing and syncs a shared skills directory once even when two clients are checked", async () => {
    const { root, catalog, invoke } = fixture();
    // Isolate the inline test skill from the developer's installed skill directories.
    const original = catalog.call.bind(catalog);
    vi.spyOn(catalog, "call").mockImplementation((method, args) =>
      method === "listSkills" ? catalog.skills.listAll() : original(method, args));
    const dir = join(root, "shared");
    mkdirSync(dir);
    for (const client of [".claude", ".codex"]) {
      mkdirSync(join(root, client));
      symlinkSync(dir, join(root, client, "skills"), "dir");
    }
    const req = { kind: "skill", id: "demo" };
    await catalog.call("saveSkill", [{ name: "demo", prompt: "local prompt" }]);
    const preview = await invoke({ action: "preview", ...req });
    const file = join(dir, "demo/SKILL.md");
    expect(existsSync(file)).toBe(false);
    expect(preview.items[0].note).toContain("共享");
    await invoke({ action: "sync", ...req, targets: ["Codex", "Claude Code"], revision: preview.revision });
    expect(readFileSync(file, "utf8")).toContain("local prompt");
    expect(existsSync(join(root, ".config"))).toBe(false);
    const list = await invoke({ action: "list", kind: "skill" });
    expect(list.items).toHaveLength(1);
    expect(list.items[0].note).toContain("Claude Code");
    expect((await invoke({ action: "history" })).items).toHaveLength(2);
    await catalog.call("saveSkill", [{ name: "demo", prompt: "edited" }]);
    expect(readFileSync(file, "utf8")).not.toContain("edited");
    const next = await invoke({ action: "preview", ...req });
    await invoke({ action: "sync", ...req, targets: ["Claude Code"], revision: next.revision });
    expect(readFileSync(join(root, ".codex/skills/demo/SKILL.md"), "utf8")).toContain("edited");
  });

  it("preserves TOML and JSONC, hides secrets, rejects stale writes and external edits", async () => {
    const { root, catalog, invoke } = fixture();
    const toml = join(root, ".codex/config.toml");
    const json = join(root, ".config/opencode/opencode.jsonc");
    mkdirSync(join(root, ".codex"));
    mkdirSync(join(root, ".config/opencode"), { recursive: true });
    writeFileSync(toml, '# keep\nmodel = "current"\n');
    writeFileSync(json, '{\n// keep\n"theme": "dark",\n}');
    const req = { kind: "mcp", id: "test" };
    const config = { id: "test", name: "demo", transport: "streamableHttp" as const, url: "https://test.invalid", headers: { Authorization: "SECRET" } };
    const targets = ["Codex", "OpenCode"];
    for (const suffix of ["/one", "/two"]) {
      await catalog.mcp.save({ ...config, url: config.url + suffix });
      const preview = await invoke({ ...req, action: "preview" });
      expect(JSON.stringify(preview)).not.toContain("SECRET");
      const sync = { ...req, action: "sync", revision: preview.revision, targets };
      const result = await invoke(sync);
      expect(result.items.every(item => !item.disabled)).toBe(true);
      expect(configGroup(readFileSync(toml, "utf8"), "mcp_servers").demo).toMatchObject({ url: config.url + suffix });
      expect(readFileSync(json, "utf8")).toContain("// keep");
      await expect(invoke(sync)).rejects.toThrow("变化");
    }
    writeFileSync(toml, readFileSync(toml, "utf8").replace("/two", "/external"));
    expect((await invoke({ ...req, action: "preview" })).items[0].disabled).toBe(true);
    expect(JSON.stringify(await invoke({ kind: "mcp", action: "list" }))).not.toContain("SECRET");
  });

  it("imports MCP disabled without changing the source", async () => {
    const { root, invoke, catalog } = fixture();
    const path = join(root, ".claude.json");
    const data = JSON.stringify({ mcpServers: { docs: { command: "demo", args: ["test"] } } });
    writeFileSync(path, data);
    await invoke({ action: "import", kind: "mcp", target: "Claude Code", id: "docs" });
    expect(await catalog.mcp.list()).toHaveLength(0);
    expect((await catalog.mcp.listAll())[0].command).toBe("demo");
    expect(readFileSync(path, "utf8")).toBe(data);
  });

  it("applies an available role only on explicit selection", async () => {
    const { catalog, settings } = fixture();
    await catalog.call("createAgentDef", [{ name: "tester", systemPrompt: "Review this" }]);
    const agent = (await catalog.agents.list())[0];
    const view = { ...settings.read(), activeAgentIds: [agent.id] };
    expect(await nativeTurnInput("hello", [], catalog, view)).toBe("hello");
    const input = await nativeTurnInput("hello", [agent.id], catalog, view);
    expect(input).toContain("Review this");
    expect(parseNativeTurnInput(input)).toEqual({ content: "hello", agentName: "tester" });
  });
});

describe("settings coverage", () => {
  it("merges Qoder sources, reads nested MCP, and preserves neighboring ZCode settings", async () => {
    const { root, catalog, invoke } = fixture();
    for (const name of [".qoder", ".zcode/cli", ".gemini/antigravity"]) mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, ".qoder/mcp.json"), '{"mcpServers":{"one":{"command":"x"}}}');
    writeFileSync(join(root, ".qoder/settings.json"), '{"mcpServers":{"one":{},"two":{"command":"y"}}}');
    const path = join(root, ".zcode/cli/config.json");
    writeFileSync(path, '{"mcp":{"servers":{"three":{}},"keep":1},"plugins":{}}');
    writeFileSync(join(root, ".gemini/antigravity/mcp_config.json"), '{"mcpServers":{"other":{}}}');
    expect((await invoke({ action: "list", kind: "mcp" })).items.map(x => x.name)).toEqual(["one", "two", "three", "other"]);
    await invoke({ action: "import", kind: "mcp", target: "Qoder", id: "two" });
    const req = { kind: "mcp", id: (await catalog.mcp.listAll())[0].id };
    const { revision } = await invoke({ ...req, action: "preview" });
    await invoke({ ...req, action: "sync", revision, targets: ["ZCode"] });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ mcp: { servers: { two: { command: "y" }, three: {} }, keep: 1 }, plugins: {} });
    const status = async () => (await invoke({ action: "history", current: "mcp" })).items[0].status;
    expect(await status()).toBe("synced");
    rmSync(path);
    expect(await status()).toBe("changed");
  });

  it("round trips a system skill with executable and binary resources, rejects changed files", async () => {
    const { root, invoke, catalog, settings } = fixture();
    const source = join(root, ".codex/skills/.system/tools");
    mkdirSync(join(source, "scripts"), { recursive: true });
    writeFileSync(join(source, "SKILL.md"), "---\nname: tools\ndescription: test\n---\nRun the script");
    const bytes = Buffer.from([0, 255, 23]);
    writeFileSync(join(source, "scripts/test"), bytes, { mode: 0o755 });
    const { items } = await invoke({ action: "list", kind: "skill" });
    expect(items[0].name).toBe("tools");
    await invoke({ action: "import", kind: "skill", target: "Codex", id: items[0].id });
    rmSync(source, { recursive: true });
    const input = await nativeTurnInput("/tools now", [], catalog, settings.read());
    expect(input).toContain("Run the script");
    expect(parseNativeTurnInput(input)?.content).toBe("/tools now");
    const req = { kind: "skill", id: "tools" };
    const { revision } = await invoke({ ...req, action: "preview" });
    const dest = join(root, ".claude/skills/tools/scripts/test");
    expect(existsSync(dest)).toBe(false);
    await invoke({ ...req, action: "sync", revision, targets: ["Claude Code"] });
    expect(readFileSync(dest)).toEqual(bytes);
    writeFileSync(dest, "external");
    expect((await invoke({ action: "history", current: "skill" })).items[0].status).toBe("changed");
    expect((await invoke({ ...req, action: "preview" })).items[1].disabled).toBe(true);
  });

  it("writes named model profiles without replacing defaults, credentials or unrelated sections", async () => {
    const { root, invoke, settings } = fixture();
    const path = join(root, ".codex/config.toml");
    mkdirSync(join(root, ".codex"));
    writeFileSync(path, 'model = "old"\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://example.test/v1"\nwire_api = "responses"\n');
    settings.save({ profiles: [{ id: "p", name: "test", modelId: "a/b", provider: "openai", baseUrl: "https://example.test/v1", apiKey: "PRIVATE" }] });
    const req = { kind: "model", id: "p" };
    const { revision } = await invoke({ ...req, action: "preview" });
    const targets = ["Codex", "OpenCode", "ZCode", "Qoder", "Grok"];
    const result = await invoke({ ...req, action: "sync", revision, targets });
    expect(result.items.every(x => !x.disabled)).toBe(true);
    const text = readFileSync(path, "utf8");
    expect(text).toContain('model = "old"');
    expect(text).not.toContain("PRIVATE");
    expect(Object.values(configGroup(text, "profiles"))[0]).toMatchObject({ model: "a/b" });
    const list = await invoke({ action: "list", kind: "model" });
    expect(list.items.filter(x => x.name.includes("a/b")).map(x => x.target)).toEqual(["Codex", "OpenCode", "Qoder", "ZCode", "Grok"]);
    const old = list.items.find(x => x.name.includes("old"))!;
    await invoke({ action: "import", kind: "model", target: old.target, id: old.id });
    expect(settings.read().profiles[1]).toMatchObject({ modelId: "old", apiKey: "" });
    expect((await invoke({ action: "history", current: "model" })).items.every(x => x.status === "synced")).toBe(true);
    settings.save({ profiles: [{ ...settings.read().profiles[0], modelId: "changed" }] });
    expect((await invoke({ action: "history", current: "model" })).items.every(x => x.status === "changed")).toBe(true);
  });

  it("exports LSP natively or through an isolated MCP snapshot and reads it back", async () => {
    const { catalog, invoke } = fixture();
    await catalog.lsp.save({ id: "ts", name: "typescript", language: "typescript", enabled: true, command: "tsserver", args: ["--stdio"], fileTypes: [".ts"] });
    const req = { kind: "lsp", id: "ts" };
    const { revision } = await invoke({ ...req, action: "preview" });
    await invoke({ ...req, action: "sync", targets: ["Codex", "OpenCode", "ZCode"], revision });
    const items = (await invoke({ action: "list", kind: "lsp" })).items;
    expect(items.map(x => x.name)).toEqual(["typescript", "typescript", "typescript"]);
    expect((await invoke({ action: "list", kind: "mcp" })).items).toHaveLength(0);
    await catalog.lsp.delete("ts");
    await invoke({ action: "import", target: "Codex", kind: "lsp", id: items[0].id });
    expect((await catalog.lsp.listAll())[0]).toMatchObject({ enabled: false, command: "tsserver", fileTypes: [".ts"] });
  });
});

it("applies a discovered file skill and checks the selected role even for an explicit slash command", async () => {
  const { root, catalog, settings } = fixture();
  const filePath = join(root, "SKILL.md");
  writeFileSync(filePath, "---\nname: sample\ndescription: demo\n---\nRead ./scripts/demo");
  await catalog.call("createAgentDef", [{ name: "limited", systemPrompt: "review",
    capabilities: { profileId: "", enabledTools: ["read_file"], enabledSkills: [], enabledMCPServers: [], disableSkills: true } }]);
  const agent = (await catalog.agents.list())[0];
  const config = { ...settings.read(), activeAgentIds: [agent.id] };
  vi.spyOn(catalog, "call").mockResolvedValue([{ name: "sample", enabled: true, filePath }]);
  expect(await nativeTurnInput("/sample hello", [], catalog, config)).toContain("Read ./scripts/demo");
  await expect(nativeTurnInput("/sample hello", [agent.id], catalog, config)).rejects.toThrow("未启用");
  expect(await nativeTurnInput("hello", [], catalog, config)).toBe("hello");
});
