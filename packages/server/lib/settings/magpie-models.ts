import { randomUUID } from "node:crypto";
import type { ModelProfile } from "@agent/core";
import { SettingsValidationError, STORED_SECRET, type SharedSettings } from "./shared-settings";

export function normalizeMagpieBaseUrl(value: unknown): string {
  try {
    if (typeof value !== "string") throw new Error();
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    const path = url.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    url.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
    return url.toString();
  } catch {
    throw new SettingsValidationError("请输入 Magpie 的 HTTP 或 HTTPS API 地址");
  }
}

export function resolveMagpieConnection(input: Record<string, unknown>, settings: SharedSettings) {
  const baseUrl = normalizeMagpieBaseUrl(input.baseUrl);
  const { connectionId, legacyProfileId } = input;
  if (legacyProfileId !== undefined && connectionId !== undefined) {
    throw new SettingsValidationError("请选择一条 Magpie 配置");
  }
  const existingProfiles = connectionId !== undefined
    ? settings.profiles.filter(profile => profile.provider === "magpie" && profile.magpieConnectionId === connectionId)
    : settings.profiles.filter(profile => profile.id === legacyProfileId && profile.provider === "openai" && profile.baseUrl.trim());
  if ((connectionId !== undefined || legacyProfileId !== undefined) && !existingProfiles.length) {
    throw new SettingsValidationError("Magpie 配置已变更，请重新加载设置", 409);
  }
  const existing = existingProfiles[0];
  const enteredKey = input.apiKey;
  if (typeof enteredKey !== "string" || enteredKey.length > 16_384 || /[\r\n]/.test(enteredKey)) {
    throw new SettingsValidationError("API 密钥无效");
  }
  const trimmedKey = enteredKey.trim();
  let apiKey = trimmedKey === STORED_SECRET ? "" : trimmedKey;
  if (!apiKey && existing?.baseUrl && normalizeMagpieBaseUrl(existing.baseUrl) === baseUrl) {
    apiKey = existing.apiKey;
  }
  if (!apiKey) throw new SettingsValidationError("请输入 Magpie API 密钥");
  return { baseUrl, apiKey, existingProfiles };
}

interface CatalogModel {
  id: string;
  name: string;
  providerId?: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}

function positiveLimit(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? Math.min(value, max) : undefined;
}

export async function fetchMagpieModels(baseUrl: string, apiKey: string, signal: AbortSignal): Promise<CatalogModel[]> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal: requestSignal,
    });
  } catch {
    throw new SettingsValidationError("连接 Magpie 失败，请检查 API 地址和网关状态", 502);
  }
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? "Magpie 拒绝访问，请检查 API 密钥"
      : `拉取 Magpie 模型失败（HTTP ${response.status}）`;
    throw new SettingsValidationError(message, 502);
  }
  const payload: { data?: unknown } | null = await response.json().catch(() => null);
  if (!Array.isArray(payload?.data)) {
    throw new SettingsValidationError("Magpie 返回的模型列表格式无效", 502);
  }
  const models = new Map<string, CatalogModel>();
  for (const entry of payload.data) {
    if (typeof entry?.id !== "string" || !entry.id.trim() || models.has(entry.id)) continue;
    const name = [entry.magpie_label, entry.display_name].find(value => typeof value === "string" && value.trim());
    const contextWindowTokens = [entry.context_window, entry.context_length, entry.max_context_window]
      .map(value => positiveLimit(value, 1024, 2_000_000))
      .find(value => value !== undefined);
    models.set(entry.id, {
      id: entry.id,
      name: name?.trim() || entry.id,
      providerId: typeof entry.owned_by === "string" ? entry.owned_by : undefined,
      contextWindowTokens,
      maxOutputTokens: positiveLimit(entry.max_output_tokens, 256, 131_072),
    });
  }
  return [...models.values()];
}

export function selectMagpieProfiles(
  input: Record<string, unknown>,
  connection: ReturnType<typeof resolveMagpieConnection>,
  catalog: CatalogModel[],
  settings: SharedSettings,
) {
  const ids = input.modelIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(id => typeof id === "string")) {
    throw new SettingsValidationError("请选择至少一个 Magpie 模型");
  }
  const models = new Map(catalog.map(model => [model.id, model]));
  const connectionId = connection.existingProfiles[0]?.magpieConnectionId ?? randomUUID();
  const previousProfiles = new Map(connection.existingProfiles.map(profile => [profile.modelId, profile]));
  const selected: ModelProfile[] = [...new Set<string>(ids)].map(modelId => {
    const model = models.get(modelId);
    if (!model) throw new SettingsValidationError("所选模型已不在 Magpie 目录中，请重新拉取");
    const previous = previousProfiles.get(modelId);
    return {
      id: previous?.id ?? randomUUID(),
      name: previous?.provider === "openai" ? previous.name || model.name : model.name,
      provider: "magpie",
      modelId,
      apiKey: connection.apiKey,
      baseUrl: connection.baseUrl,
      magpieConnectionId: connectionId,
      contextWindowTokens: model.contextWindowTokens,
      maxOutputTokens: model.maxOutputTokens,
    };
  });
  const profiles = [
    ...settings.profiles.filter(profile => !connection.existingProfiles.includes(profile)),
    ...selected,
  ];
  return {
    profiles,
    activeProfileId: profiles.some(profile => profile.id === settings.activeProfileId)
      ? settings.activeProfileId : selected[0].id,
    revision: settings.revision,
  };
}
