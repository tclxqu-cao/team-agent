import { join } from "node:path";
import { parse as parseJson, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import type { ConfiguredModel, ModelFiles } from "@agent/shared/contracts/native-settings";
import { readFile } from "./native-files";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

// Only project explicit model fields. Never forward provider options, tokens,
// environment variables, parse errors (which may quote lines), or raw files.
export function readNativeModelFiles(home: string): ModelFiles {
  const files: ModelFiles = {};
  type Add = (id: unknown, name?: unknown, provider?: unknown, isDefault?: boolean) => void;
  function read(type: keyof ModelFiles, path: string, project: (data: Record<string, unknown>, add: Add, raw: unknown) => void) {
    const catalog = files[type] ??= { models: [] as ConfiguredModel[] };
    try {
      const text = readFile(join(home, path));
      if (!text) return;
      const errors: ParseError[] = [];
      const value = path.endsWith(".toml") ? parseToml(text) : parseJson(text, errors, { allowTrailingComma: true });
      if (errors.length) throw new Error("Invalid model configuration");
      project(record(value), (id, name, provider, configuredDefault) => {
        if (typeof id !== "string" || !id.trim() || id.length > 256 || /[\x00-\x1f]|:\/\//.test(id)) return;
        catalog.models.push({
          id: id.trim(),
          ...(typeof name === "string" && name.trim() ? { name: name.trim().slice(0, 160) } : {}),
          ...(typeof provider === "string" && provider ? { providerID: provider } : {}),
          ...(configuredDefault ? { configuredDefault: true } : {}),
        });
      }, value);
    } catch { catalog.readError = true; }
  }

  read("codex", ".codex/config.toml", (config, add) => {
    const profiles = record(config.profiles);
    const active = typeof config.profile === "string" ? record(profiles[config.profile]) : {};
    const defaultModel = active.model ?? config.model;
    add(defaultModel, undefined, undefined, true);
    if (config.model !== defaultModel) add(config.model);
    for (const profile of Object.values(profiles)) add(record(profile).model);
  });
  read("claude-code", ".claude/settings.json", (config, add) => {
    add(config.model, undefined, undefined, true);
    for (const option of array(record(config.modelPicker).options)) add(record(option).model, record(option).label);
  });
  const providers = (config: Record<string, unknown>, add: Add) => {
    for (const group of [config.provider, config.providers]) {
      for (const [provider, data] of Object.entries(record(group))) {
        if (record(data).enabled === false || array(config.disabled_providers).includes(provider)) continue;
        const models = record(data).models;
        for (const [id, model] of Object.entries(record(models))) {
          if (record(model).enabled !== false) add(id, record(model).name, provider);
        }
        for (const item of array(models)) {
          const model = record(item);
          if (model.enabled !== false) add(model.model ?? model.id, model.displayName ?? model.name, provider);
        }
      }
    }
  };
  for (const suffix of ["json", "jsonc"]) {
    read("opencode", ".config/opencode/opencode." + suffix, (config, add) => {
      providers(config, add);
      add(config.model, undefined, undefined, true);
    });
  }
  read("zcode", ".zcode/v2/config.json", providers);
  read("qoder", ".qoder/settings.json", (config, add) => {
    providers(config, add);
    add(record(config.model).name, undefined, undefined, true);
  });
  read("workbuddy", ".workbuddy/models.json", (_, add, raw) => {
    for (const model of array(raw)) add(record(model).id, record(model).name);
  });
  read("deepseek-harness", ".deepseek/config.toml", (config, add) => add(config.default_text_model, undefined, undefined, true));
  read("grok", ".grok/config.toml", (config, add) => {
    add(record(config.models).default, undefined, undefined, true);
    for (const id of Object.keys(record(config.model))) add(id);
  });
  // VS Code Copilot and Antigravity expose their catalogs through the runtime.
  return files;
}
