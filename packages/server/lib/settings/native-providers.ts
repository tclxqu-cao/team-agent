import type { ModelProfile } from "@agent/core";
import { parse as parseToml } from "smol-toml";
import { join } from "node:path";
import { configGroup, digest, readFile } from "./native-files";

function record(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
function endpoint(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && !url.search && !url.hash) return value;
  } catch {}
}

export function encodeProvider(profile: ModelProfile, key: string, client: string) {
  const { modelId, name, provider } = profile;
  const anthropic = provider === "anthropic";
  const url = endpoint(profile.baseUrl || ({ openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com", deepseek: "https://api.deepseek.com" } as Record<string, string>)[provider]);
  if (!url || !modelId || !["anthropic", "openai", "magpie", "deepseek"].includes(provider)) throw new Error("缺少可同步的 API 地址或协议");
  const env = "AGENTROAM_" + digest(profile.id).slice(0, 12).toUpperCase() + "_API_KEY";
  if (client === "Grok") return {
    name, model: modelId, base_url: url, env_key: env, api_backend: anthropic ? "messages" : "chat_completions",
  };
  if (client === "Codex") {
    if (provider !== "openai") throw new Error("Codex 需要支持 Responses API 的 OpenAI 配置");
    return { profile: { model: modelId, model_provider: key }, provider: { name, base_url: url, env_key: env, wire_api: "responses" } };
  }
  if (client === "Qoder") {
    if (anthropic) throw new Error("暂不支持该协议");
    return { displayName: name, baseUrl: url, protocol: "openai", model: modelId, models: [{ model: modelId, displayName: name }] };
  }
  if (client === "ZCode") {
    return { enabled: true, kind: anthropic ? "anthropic" : "openai-compatible", source: "custom", name, options: { baseURL: url }, models: { [modelId]: { name } } };
  }
  return { name, npm: anthropic ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible",
    options: { baseURL: url, apiKey: "{env:" + env + "}" }, models: { [modelId]: { name } } };
}

// Only import concrete provider endpoints. Never transfer account tokens or environment expressions.
export function providerEntries(text: string, group: string) {
  const providers = configGroup(text, group);
  const profiles = group === "profiles" ? configGroup(text, "model_providers") : {};
  if (group === "profiles") {
    const config = parseToml(text);
    if (config.model && config.model_provider) providers["(默认)"] = config;
  }
  return Object.entries(providers).flatMap(([key, raw]) => {
    const v = record(raw);
    const ref = record(profiles[String(v.model_provider)]);
    const options = record(v.options);
    const baseUrl = endpoint(options.baseURL ?? v.baseUrl ?? v.base_url ?? ref.base_url);
    const protocol = String(v.protocol ?? v.kind ?? v.npm ?? v.api_backend ?? ref.wire_api ?? "");
    const provider = /anthropic|^messages$/i.test(protocol) ? "anthropic" : /openai|^(responses|chat_completions)$/i.test(protocol) ? "openai" : "";
    if (!baseUrl || !provider || v.enabled === false) return [];
    const models = Array.isArray(v.models) ? v.models.map(m => record(m).model ?? record(m).id) : Object.keys(record(v.models));
    if (!models.length && v.model) models.push(v.model);
    return models.flatMap(modelId => {
      if (typeof modelId !== "string" || !modelId || modelId.length > 256 || /:\/\/|[\x00-\x1f]/.test(modelId)) return [];
      const name = key + " · " + modelId;
      return [{ id: digest([key, modelId]), name, value: { modelId, baseUrl, provider } }];
    });
  });
}

export function externalModelEntries(home: string, target: string) {
  const items: { id: string; name: string; value: Record<string, unknown> }[] = [];
  function add(modelId: unknown, provider: string, baseUrl?: string) {
    if (!baseUrl || typeof modelId !== "string" || !modelId || modelId.length > 256 || /:\/\/|[\x00-\x1f]/.test(modelId)) return;
    if (items.some(x => x.value.modelId === modelId)) return;
    items.push({ id: digest([target, modelId]), name: target + " · " + modelId, value: { modelId, provider, baseUrl } });
  }
  if (target === "Claude Code") {
    const config = JSON.parse(readFile(join(home, ".claude/settings.json")) || "{}");
    const baseUrl = endpoint(config.env?.ANTHROPIC_BASE_URL);
    add(config.model, "anthropic", baseUrl);
    for (const opt of config.modelPicker?.options ?? []) add(opt.model, "anthropic", baseUrl);
  }
  if (target === "WorkBuddy") {
    const models = JSON.parse(readFile(join(home, ".workbuddy/models.json")) || "[]");
    for (const model of models) {
      const url = endpoint(model.url);
      if (url?.endsWith("/chat/completions")) add(model.id, "openai", url.slice(0, -"/chat/completions".length));
    }
  }
  return items;
}
