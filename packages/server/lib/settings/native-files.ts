import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { parse as parseToml, stringify } from "smol-toml";
import type { SettingKind } from "@agent/shared/contracts/native-settings";

export const clients = [
  { name: "Codex", root: ".codex", config: "config.toml", group: "mcp_servers" },
  { name: "Claude Code", root: ".claude", config: "../.claude.json", group: "mcpServers" },
  { name: "OpenCode", root: ".config/opencode", config: "opencode.json", group: "mcp" },
  { name: "Qoder", root: ".qoder", config: "mcp.json", group: "mcpServers" },
  { name: "ZCode", root: ".zcode", config: "cli/config.json", group: "mcp.servers" },
  { name: "WorkBuddy", root: ".workbuddy", config: "mcp.json", group: "mcpServers" },
  { name: "Copilot", root: ".copilot", config: "mcp-config.json", group: "mcpServers" },
  { name: "Grok", root: ".grok", config: "config.toml", group: "mcp_servers" },
  { name: "DeepSeek", root: ".deepseek" },
  { name: "Antigravity", root: ".gemini/antigravity", config: "mcp_config.json", group: "mcpServers" },
];
export type Client = typeof clients[number];
export type Destination = { path: string; group?: string };
export function destination(home: string, client: Client, kind: SettingKind): Destination | undefined {
  const root = join(home, client.root);
  if (kind === "skill") return { path: join(root, "skills") };
  if (kind === "agent" && ["Codex", "Claude Code", "OpenCode", "Qoder", "Grok"].includes(client.name)) return { path: join(root, "agents") };
  if (kind === "model") {
    if (client.name === "Grok") return { path: join(root, "config.toml"), group: "model" };
    if (client.name === "Codex") return { path: join(root, "config.toml"), group: "profiles" };
    if (client.name === "Qoder") return { path: join(root, "settings.json"), group: "providers" };
    if (client.name === "ZCode") return { path: join(root, "v2/config.json"), group: "provider" };
  }
  if (kind === "lsp" && client.name !== "OpenCode") return destination(home, client, "mcp");
  if (!client.config || (kind !== "mcp" && client.name !== "OpenCode")) return;
  const jsonc = join(root, "opencode.jsonc");
  return {
    path: client.name === "OpenCode" && existsSync(jsonc) ? jsonc : resolve(root, client.config),
    group: kind === "mcp" ? client.group : kind === "model" ? "provider" : "lsp",
  };
}
export const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export function safeName(value: string) {
  return /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,119}$/u.test(value) && !(value in Object.prototype);
}
export function physicalPath(path: string): string {
  // A client's configured directory may be a symbolic link to a shared library.
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(physicalPath(parent), basename(path));
}
export function readFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("目标不是普通文件或过大");
  return readFileSync(path, "utf8");
}
export function saveFile(path: string, before: string, after: string) {
  if (before === after) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, after, { flag: "wx", mode: 0o600 });
    if (readFile(path) !== before) throw new Error("目标已变化，请重新预览");
    if (before) writeFileSync(path + "." + randomUUID() + ".agentroam.bak", before, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function isToml(group: string) { return ["mcp_servers", "profiles", "model_providers", "model"].includes(group); }
function configRoot(text: string, group: string) {
  const errors: ParseError[] = [];
  const root = isToml(group) ? parseToml(text) : parse(text || "{}", errors, { allowTrailingComma: true });
  if (errors.length || !root || typeof root !== "object" || Array.isArray(root)) throw new Error("原生配置格式无效");
  return root;
}
export function configGroup(text: string, group: string): Record<string, unknown> {
  const root = configRoot(text, group);
  const section = group === "mcp.servers" ? root.mcp?.servers : root[group];
  if (section === undefined) return {};
  if (!section || typeof section !== "object" || Array.isArray(section)) throw new Error("原生配置分组无效");
  return section;
}
export function patchGroup(text: string, group: string, key: string, value: Record<string, unknown>) {
  let result: string;
  if (isToml(group)) {
    const marker = "# AgentRoam " + digest(group === "mcp_servers" ? key : [group, key]);
    const start = text.indexOf(marker + " begin\n");
    const end = text.indexOf(marker + " end\n", start);
    const block = marker + " begin\n" + stringify({ [group]: { [key]: value } }) + "\n" + marker + " end\n";
    if (start !== -1 && end < start) throw new Error("找不到同步区块");
    result = start < 0 ? text + "\n" + block : text.slice(0, start) + block + text.slice(end + marker.length + 5);
  } else {
    const source = text || "{}";
    result = applyEdits(source, modify(source, [...group.split("."), key], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
  }
  const before = configRoot(text, group);
  const after = configRoot(result, group);
  // Reject duplicate keys and marker collisions that change unrelated settings.
  const expected = group === "mcp.servers"
    ? { ...before, mcp: { ...before.mcp, servers: { ...before.mcp?.servers, [key]: value } } }
    : { ...before, [group]: { ...before[group], [key]: value } };
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(after)), JSON.parse(JSON.stringify(expected)))) {
    throw new Error("写入校验失败，原文件已保留");
  }
  return result;
}
