import { languageMcpLaunch } from "@agent/native-runtime";
import { importedSkill, planAssets, skillBundle, writeAssets, type Bundle } from "./skill-bundle";
import { encodeProvider, providerEntries, externalModelEntries } from "./native-providers";
import { readNativeModelFiles } from "./native-model-files";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { stringify, parse as parseToml } from "smol-toml";
import { SkillLoader, type SkillMeta } from "@agent/core";
import type { SettingKind, SyncItem, SyncResponse, SyncRequest } from "@agent/shared/contracts/native-settings";
import type { BusinessCatalog } from "./business-catalog";
import { sharedSettings } from "./shared-settings";
import { clients, configGroup, destination, digest, patchGroup, physicalPath, readFile, safeName, saveFile } from "./native-files";

type Settings = ReturnType<typeof sharedSettings>;
type Entry = { name: string; key: string; bundle?: Bundle; note?: string; encode: (client: string) => string | Record<string, unknown> };
const withoutEmpty = (obj: unknown) => JSON.parse(JSON.stringify(obj));
const message = (e: unknown) => e instanceof Error && /^[\u4e00-\u9fa5]/.test(e.message) ? e.message : "无法读写原生配置，请检查格式和权限";
function frontMatter(name: string, description: string, prompt: string) {
  return ["---", "name: " + name, "description: " + JSON.stringify(description || name), "---", prompt].join("\n");
}

// One discovery pass per request, including a status check for multiple skills.
function skillFiles(c: BusinessCatalog) {
  let discovery: Promise<SkillMeta[]> | undefined;
  return async (id: string) => {
    discovery ??= c.call("listSkills", []) as Promise<SkillMeta[]>;
    return (await discovery).find(x => x.name === id)?.filePath;
  };
}
async function localEntry(c: BusinessCatalog, settings: Settings, kind: SettingKind, id: string, findSkill = skillFiles(c)): Promise<Entry> {
  const key = "ar-" + digest(id).slice(0, 12);
  if (kind === "skill") {
    const stored = await c.skills.get(id);
    const copy = importedSkill(c.baseDir, id);
    const file = existsSync(copy) && stored ? copy : await findSkill(id);
    if (file && !file.includes("://") && !file.startsWith("builtin:") && existsSync(file)) {
      const content = readFile(file);
      const bundle = skillBundle(file);
      const edited = stored?.prompt && new SkillLoader().loadFromFileSync(file).prompt !== stored.prompt;
      return { name: id, key: id, bundle, note: bundle.files.length ? "包含 " + bundle.files.length + " 个附件" : undefined,
        encode: () => edited ? frontMatter(id, stored!.description, stored!.prompt) : content };
    }
    if (stored?.prompt) return { name: id, key: id, encode: () => frontMatter(id, stored.description, stored.prompt) };
  }
  if (kind === "agent") {
    const a = await c.agents.get(id);
    if (a?.systemPrompt) {
      const name = a.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || key;
      const description = a.description || a.name;
      return { name: a.name, key: name, note: "仅同步角色说明与指令，工具和模型由客户端管理", encode: client =>
        client === "Codex" ? stringify({ name, description, developer_instructions: a.systemPrompt })
          : frontMatter(name, description, a.systemPrompt) };
    }
  }
  if (kind === "model") {
    const p = settings.read().profiles.find(x => x.id === id);
    if (p) {
      const env = "AGENTROAM_" + digest(id).slice(0, 12).toUpperCase() + "_API_KEY";
      return { name: p.name, key, note: "不复制密钥，需设置 " + env, encode: client => encodeProvider(p, key, client) };
    }
  }
  if (kind === "lsp") {
    const l = await c.lsp.get(id);
    if (l) return { name: l.name, key: safeName(l.name) ? l.name : key, encode: client => {
      if (client === "OpenCode") return { command: [l.command, ...l.args], extensions: l.fileTypes, env: l.env };
      return { ...languageMcpLaunch(),
        env: { AGENTROAM_LANGUAGE_SERVER: JSON.stringify({ ...l, enabled: true }) },
        ...(client === "Copilot" ? { type: "local" } : ["Antigravity", "Grok"].includes(client) ? {} : { type: "stdio" }) };
    } };
  }
  if (kind === "mcp") {
    const m = await c.mcp.get(id);
    if (m) return { name: m.name, key: safeName(m.name) ? m.name : key, note: "会写入启动参数、环境变量或请求头", encode: client => {
      const stdio = m.transport === "stdio";
      const url = m.url || m.sseUrl;
      if (stdio ? !m.command : !url) throw new Error("请先补充启动命令或服务地址");
      if (client === "OpenCode") return stdio
        ? { type: "local", command: [m.command, ...(m.args ?? [])], environment: m.env }
        : { type: "remote", url, headers: m.headers };
      const local = { command: m.command, args: m.args, env: m.env };
      if (client === "ZCode") return stdio ? { ...local, type: "stdio" } : { type: m.transport === "sse" ? "sse" : "http", url, headers: m.headers };
      if (client === "Antigravity") return stdio ? local : { serverUrl: url, headers: m.headers };
      if (client === "Grok") {
        if (m.transport === "sse") throw new Error("不支持旧版 SSE");
        return stdio ? local : { url, headers: m.headers };
      }
      if (client === "Codex") {
        if (m.transport === "sse") throw new Error("不支持旧版 SSE");
        return stdio ? local : { url, http_headers: m.headers };
      }
      return stdio ? { ...local, type: client === "Copilot" ? "local" : "stdio" }
        : { type: m.transport === "sse" ? "sse" : "http", url, headers: m.headers };
    } };
  }
  throw new Error("配置不存在或内容为空，请先保存");
}

type NativeEntry = { id: string; name?: string; value: unknown };
function nativeEntries(home: string, target: typeof clients[number], kind: SettingKind): NativeEntry[] {
  const dest = destination(home, target, kind);
  if (!dest) return kind === "model" ? externalModelEntries(home, target.name) : [];
  if (dest.group) {
    if (kind === "model") {
      const entries = providerEntries(readFile(dest.path), dest.group);
      if (target.name === "OpenCode" && dest.path.endsWith(".jsonc")) {
        const fallback = providerEntries(readFile(dest.path.slice(0, -1)), dest.group);
        entries.push(...fallback.filter(entry => !entries.some(item => entry.id === item.id)));
      }
      return entries;
    }
    const paths = [dest.path];
    if (kind === "mcp" && target.name === "Qoder") paths.push(join(home, target.root, "settings.json"));
    const entries = new Map<string, unknown>();
    for (const path of paths) {
      for (const [id, value] of Object.entries(configGroup(readFile(path), dest.group))) {
        if (safeName(id) && !entries.has(id)) entries.set(id, value);
      }
    }
    return Array.from(entries).flatMap(([id, value]): NativeEntry[] => {
      const raw = (value as { env?: Record<string, unknown> } | null)?.env?.AGENTROAM_LANGUAGE_SERVER;
      if (kind === "lsp" && dest.group !== "lsp") {
        if (!id.startsWith("agentroam-lsp-") || typeof raw !== "string") return [];
        const l = JSON.parse(raw);
        return [{ id, name: l.name, value: { command: l.command, args: l.args, extensions: l.fileTypes, language: l.language, env: l.env } }];
      }
      return kind === "mcp" && raw && id.startsWith("agentroam-lsp-") ? [] : [{ id, value }];
    });
  }
  const ext = target.name === "Codex" ? ".toml" : ".md";
  const dirs = kind === "skill" && target.name === "Codex" ? ["", ".system"]
    : kind === "agent" && target.name === "Qoder" ? ["", "sample"] : [""];
  return dirs.flatMap(dir => {
    const base = join(dest.path, dir);
    if (!existsSync(base)) return [];
    return readdirSync(base).flatMap(file => {
      const name = kind === "skill" ? file : file.endsWith(ext) ? file.slice(0, -ext.length) : "";
      if (!safeName(name) && !(kind === "agent" && /^[【】\p{L}\p{N}_. -]+$/u.test(name) && !name.startsWith("."))) return [];
      const path = kind === "skill" ? join(base, file, "SKILL.md") : join(base, file);
      return existsSync(path) ? [{ id: join(dir, name), name, value: path }] : [];
    });
  });
}

async function importEntry(c: BusinessCatalog, settings: Settings, kind: SettingKind, name: string, raw: unknown) {
  const id = randomUUID();
  const duplicate = () => { throw new Error("AgentRoam 已有同名配置"); };
  if (kind === "skill" && typeof raw === "string") {
    const skill = await new SkillLoader().loadFromFile(raw);
    if ((await c.skills.listAll()).some(x => x.name.toLowerCase().replace(/\s+/g, "-") === skill.name.toLowerCase().replace(/\s+/g, "-"))) duplicate();
    const copy = importedSkill(c.baseDir, skill.name);
    const assets = planAssets(skillBundle(raw), copy, () => null);
    writeAssets(assets, () => saveFile(copy, readFile(copy), readFile(raw)));
    await c.skills.save(skill);
    return;
  }
  if (kind === "agent" && typeof raw === "string") {
    const a = raw.endsWith(".toml") ? parseToml(readFile(raw)) : new SkillLoader().loadFromFileSync(raw);
    const systemPrompt = "prompt" in a ? a.prompt : a.developer_instructions;
    if (!systemPrompt || typeof systemPrompt !== "string") throw new Error("缺少角色指令");
    if ((await c.agents.list()).some(x => x.name === name)) duplicate();
    await c.call("createAgentDef", [{ name, systemPrompt, description: String(a.description || "") }]);
    return;
  }
  if (!raw || typeof raw !== "object") throw new Error("无法导入此格式");
  const v = raw as Record<string, unknown>;
  const command = Array.isArray(v.command) ? v.command[0] : v.command;
  const args = Array.isArray(v.command) ? v.command.slice(1) : v.args ?? [];
  if (kind === "mcp") {
    if ((await c.mcp.listAll()).some(x => x.name === name)) duplicate();
    if (!command && !v.url && !v.serverUrl) throw new Error("缺少服务地址或命令");
    await c.call("mcpSave", [{ id, name, enabled: false, command, args, env: v.environment ?? v.env,
      url: v.url ?? v.serverUrl, headers: v.headers ?? v.http_headers, transport: command ? "stdio" : v.type === "sse" ? "sse" : "streamableHttp" }]);
  } else if (kind === "lsp" && command) {
    if ((await c.lsp.listAll()).some(x => x.name === name)) duplicate();
    await c.call("lspSave", [{ name, command, args, fileTypes: v.extensions ?? [], language: v.language ?? name, env: v.env, enabled: false }]);
  } else if (kind === "model") {
    const current = settings.read();
    if (current.profiles.some(x => x.name === name)) duplicate();
    settings.save({ revision: current.revision, profiles: [...current.profiles, { id, name, provider: v.provider, modelId: v.modelId, baseUrl: v.baseUrl, apiKey: "" }] });
  } else throw new Error("暂不支持导入此配置");
}

type Plan = { assets?: ReturnType<typeof planAssets>; item: SyncItem; path?: string; before?: string; after?: string; owner?: string; stamp?: string };
function planSync(home: string, settings: Settings, entry: Entry, kind: SettingKind, id: string): Plan[] {
  return clients.map(client => {
    const item: SyncItem = { id, name: entry.name, target: client.name, kind };
    try {
      const dest = destination(home, client, kind);
      if (!dest) throw new Error("暂不支持该格式");
      if (!safeName(entry.key)) throw new Error("名称含不支持的字符");
      const entryKey = kind === "lsp" && dest.group !== "lsp" ? "agentroam-lsp-" + entry.key : entry.key;
      const root = physicalPath(dest.path);
      const path = dest.group ? root : kind === "skill" ? join(root, entryKey, "SKILL.md")
        : join(root, entryKey + (client.name === "Codex" ? ".toml" : ".md"));
      if (!dest.group && physicalPath(path) !== path) throw new Error("条目文件指向其他位置，请在客户端检查");
      const before = readFile(path);
      const codexProfile = dest.group === "profiles";
      const readValue = (text: string) => {
        if (!dest.group) return text || undefined;
        const value = configGroup(text, dest.group)[entryKey];
        if (!codexProfile) return value;
        const provider = configGroup(text, "model_providers")[entryKey];
        return value || provider ? { profile: value, provider } : undefined;
      };
      const previous = readValue(before);
      const owner = "nativeOwner:" + digest([path, dest.group, entryKey]);
      const value = withoutEmpty(entry.encode(client.name));
      const after = isDeepStrictEqual(previous, value) ? before : codexProfile ? patchGroup(patchGroup(before, "model_providers", entryKey, value.provider), "profiles", entryKey, value.profile)
        : dest.group ? patchGroup(before, dest.group, entryKey, value) : value as string;
      const next = readValue(after);
      const assets = entry.bundle && planAssets(entry.bundle, path, key => settings.store.get(key));
      const stamp = digest([kind, id, next]);
      const same = isDeepStrictEqual(previous, next);
      if (!same && previous !== undefined && settings.store.get(owner) !== digest([kind, id, previous])) throw new Error("同名配置已存在或已被修改");
      item.note = same && !assets?.length ? "内容一致" : previous === undefined ? "新增" : "更新";
      return { item, path, owner, stamp, before, assets, after: same ? before : after };
    } catch (error) { return { item: { ...item, disabled: true, note: message(error) } }; }
  });
}

export async function nativeSettings(c: BusinessCatalog, input: Record<string, unknown>, home = homedir(), settings = sharedSettings()): Promise<SyncResponse> {
  const request = input as SyncRequest;
  const history = (): SyncItem[] => JSON.parse(settings.store.get("nativeSyncHistory") || "[]");
  if (request.action === "history") {
    if (!request.current) return { items: history() };
    const items: SyncItem[] = [];
    const seen = new Set<string>();
    const cache = new Map<string, Plan[]>();
    const findSkill = skillFiles(c);
    for (const item of history()) {
      const key = JSON.stringify([item.id, item.target]);
      if (request.current !== item.kind || seen.has(key)) continue;
      seen.add(key);
      if (item.disabled) { items.push({ ...item, status: "failed" }); continue; }
      let plans = cache.get(item.id);
      if (!plans) {
        try {
          const entry = await localEntry(c, settings, item.kind, item.id, findSkill);
          plans = planSync(home, settings, entry, item.kind, item.id);
        } catch { plans = []; }
        cache.set(item.id, plans);
      }
      const plan = plans.find(p => p.item.target === item.target);
      const same = plan?.path && plan.before === plan.after && !plan.assets?.length;
      items.push({ ...item, status: same ? "synced" : "changed", note: plan?.item.note ?? "本地配置不可用" });
    }
    return { items };
  }
  const { kind } = request;
  if (!["skill", "mcp", "lsp", "agent", "model"].includes(kind)) throw new Error("无效的配置分类");
  if (request.action === "list" || request.action === "import") {
    const items: SyncItem[] = [];
    const sources = new Map<string, SyncItem>();
    for (const client of clients) {
      if (request.action === "import" && request.target !== client.name) continue;
      try {
        for (const { id, name = id, value } of nativeEntries(home, client, kind)) {
          if (request.action === "import") {
            if (request.id !== id) continue;
            await importEntry(c, settings, kind, name, value);
            return { items: [] };
          }
          // The same physical file can be discovered through multiple client roots.
          const source = typeof value === "string" && (kind === "skill" || kind === "agent")
            ? physicalPath(value) : undefined;
          const shared = source && sources.get(source);
          if (shared) {
            shared.note = (shared.note || "共享") + " · " + client.name;
            continue;
          }
          const item = { id, kind, name, target: client.name };
          if (source) sources.set(source, item);
          items.push(item);
        }
      } catch (e) {
        if (request.action === "import") throw new Error(message(e));
        items.push({ id: "", kind, target: client.name, name: message(e), disabled: true });
      }
    }
    if (request.action === "import") throw new Error("原生配置不存在");
    return kind === "model" ? { items, modelFiles: readNativeModelFiles(home) } : { items };
  }
  if (!["sync", "preview"].includes(request.action) || typeof request.id !== "string") throw new Error("无效的同步请求");
  const entry = await localEntry(c, settings, kind, request.id);
  const plans = planSync(home, settings, entry, kind, request.id);
  const revision = digest(plans);
  if (request.action === "preview") {
    for (const p of plans) {
      if (!p.path) continue;
      const peers = plans.filter(other => other !== p && other.path === p.path).map(x => x.item.target);
      p.item.note = [p.item.note, peers.length && "与 " + peers.join("、") + " 共享",
        kind === "lsp" && p.item.target !== "OpenCode" && "通过 MCP 调用语言服务器，需保留本机 AgentRoam 运行时",
        kind === "model" && ["ZCode", "Qoder"].includes(p.item.target) ? "不复制密钥，请在客户端填写" : entry.note,
        kind === "model" && p.item.target === "Codex" && "需支持 Responses API，不改变默认模型"].filter(Boolean).join(" · ");
    }
    return { items: plans.map(p => p.item), revision };
  }
  if (request.revision !== revision) throw new Error("配置已变化，请重新打开同步");
  if (!Array.isArray(request.targets) || !request.targets.length || request.targets.length > clients.length) throw new Error("请选择同步目标");
  const selected = [...new Set(request.targets)].map(target => {
    const p = plans.find(p => p.item.target === target);
    if (!p?.path || p.item.disabled) throw new Error("目标不可用，请重新选择");
    return p;
  });
  const written = new Set<string>();
  const items = selected.map(p => {
    const item = { ...p.item, time: new Date().toISOString() };
    try {
      if (!written.has(p.path!)) {
        writeAssets(p.assets ?? [], () => saveFile(p.path!, p.before!, p.after!));
        for (const a of p.assets ?? []) settings.store.set(a.owner, digest(a.asset));
        if (p.before !== p.after) settings.store.set(p.owner!, p.stamp!);
        written.add(p.path!);
      } else item.note = "共享同一份配置";
    } catch (e) { item.disabled = true; item.note = message(e); }
    return item;
  });
  settings.store.set("nativeSyncHistory", JSON.stringify([...items, ...history()].slice(0, 500)));
  return { items };
}
