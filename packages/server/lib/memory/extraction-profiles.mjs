import { SQLiteSettingsStore } from "@agent/core";

const defaultEndpoints = new Map([
  ["openai", "https://api.openai.com/v1"],
  ["deepseek", "https://api.deepseek.com/v1"],
]);

export function readMemoryExtractionProfiles(baseDir) {
  let profiles;
  try { profiles = JSON.parse(new SQLiteSettingsStore(baseDir).get("profiles") || "[]"); }
  catch { return []; }
  if (!Array.isArray(profiles)) return [];
  return profiles.flatMap(profile => {
    if (!profile?.id || !profile.name || typeof profile.modelId !== "string" || !profile.modelId.trim()) return [];
    const defaultUrl = defaultEndpoints.get(profile.provider);
    const model = { id: profile.id, name: profile.name, provider: profile.provider, modelId: profile.modelId.trim(),
      apiKey: typeof profile.apiKey === "string" ? profile.apiKey : "", timeoutMs: profile.requestTimeoutSeconds && profile.requestTimeoutSeconds * 1000 };
    if (model.provider === "aihub") return [model];
    if (model.provider === "anthropic" && model.apiKey) return [{ ...model, baseUrl: profile.baseUrl || undefined }];
    if (!defaultUrl && profile.provider !== "magpie") return [];
    const explicitUrl = typeof profile.baseUrl === "string" && profile.baseUrl.trim();
    if (model.provider === "magpie" ? !explicitUrl || !model.apiKey : !explicitUrl && !model.apiKey) return [];
    const url = URL.parse(explicitUrl || defaultUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return [];
    return [{ ...model, baseUrl: url.href }];
  });
}
