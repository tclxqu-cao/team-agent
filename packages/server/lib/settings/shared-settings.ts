import { SQLiteSettingsStore, getDatabase, resolveTaskNotificationPreferences, type SettingsData, type ModelProfile, type ModelBalanceQuery } from "@agent/core";
import { getServerBaseDir } from "../host/server-data-dir";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const STORED_SECRET = "__agentroam_stored_secret__";
export type SharedSettings = SettingsData & {
  activeAgentIds: string[];
  enabledSkills?: string[];
  enabledMCPServers?: string[];
  revision: number;
};

const capabilityKeys = ["enabledSkills", "enabledMCPServers"] as const;

export class SettingsValidationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function modelBalanceQuery(value: unknown): ModelBalanceQuery | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new SettingsValidationError("额度查询配置无效");
  const { path, field, unit, divisor } = value as Record<string, unknown>;
  if (typeof path !== "string" || path.length > 1024 || !/^\/(?![\/\\])[^\\#\s]*$/.test(path)) {
    throw new SettingsValidationError("额度接口须填写当前 API 地址下的路径，例如 /api/usage/token");
  }
  if (typeof field !== "string" || field.length > 200 || !/^[\w$-]+(?:\.[\w$-]+)*$/.test(field)) {
    throw new SettingsValidationError("请输入额度字段，例如 data.total_available");
  }
  if (unit !== undefined && (typeof unit !== "string" || unit.length > 16 || /[\x00-\x1f\x7f]/.test(unit))) {
    throw new SettingsValidationError("额度单位最多填写 16 个字符");
  }
  if (divisor !== undefined && (typeof divisor !== "number" || !Number.isFinite(divisor) || divisor <= 0)) {
    throw new SettingsValidationError("额度除数必须大于 0");
  }
  return { path, field, ...(unit === undefined ? {} : { unit }), ...(divisor === undefined ? {} : { divisor }) };
}

/** The only persistent source of Customer Agent configuration for both clients. */
export class SharedSettingsService {
  readonly store: SQLiteSettingsStore;
  constructor(private readonly baseDir: string, env: NodeJS.ProcessEnv = process.env) {
    this.store = new SQLiteSettingsStore(baseDir);
    if (this.store.get("sharedSettingsInitialized") === null) {
      getDatabase(baseDir).db.transaction(() => {
        // Import legacy server env only once, and never replace existing data.
        if (!this.store.get("profiles") && !this.store.get("apiKey") && env.AGENT_API_KEY) {
          const profile: ModelProfile = { id: "server-default", name: "服务端默认", provider: env.AGENT_MODEL_PROVIDER || "openai", modelId: env.AGENT_MODEL_ID || "gpt-4o", apiKey: env.AGENT_API_KEY, baseUrl: env.AGENT_BASE_URL || "" };
          this.store.saveAll({ ...this.store.getAll(), profiles: [profile], activeProfileId: profile.id, modelProvider: profile.provider, modelId: profile.modelId, apiKey: profile.apiKey, baseUrl: profile.baseUrl, isConfigured: true });
        }
        this.store.set("sharedSettingsInitialized", "1");
      })();
    }
  }

  read(): SharedSettings {
    let activeAgentIds: string[] = [];
    try { activeAgentIds = JSON.parse(this.store.get("activeAgentIds") || "[]"); } catch {}
    const settings: SharedSettings = { ...this.store.getAll(), activeAgentIds, revision: Number(this.store.get("sharedSettingsRevision") || 0) };
    for (const key of capabilityKeys) {
      const value = this.store.get(key);
      if (value && value !== "null") settings[key] = JSON.parse(value);
    }
    return settings;
  }

  publicView(): SharedSettings & { settingsSpaceId: string; allowLegacyBrowserImport: boolean } {
    const settings = this.read();
    const account = process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT;
    const cloud = /^(1|true|yes)$/i.test(process.env.AGENTROAM_CLOUD_MODE ?? "");
    const scope = cloud ? JSON.stringify([this.baseDir, account ?? null]) : this.baseDir;
    const settingsSpaceId = createHash("sha256").update(scope).digest("hex").slice(0, 24);
    return { ...settings, settingsSpaceId, allowLegacyBrowserImport: !cloud, apiKey: settings.apiKey ? STORED_SECRET : "", profiles: settings.profiles.map((profile) => ({ ...profile, apiKey: profile.apiKey ? STORED_SECRET : "" })) };
  }

  save(input: Record<string, unknown>): SharedSettings {
    return getDatabase(this.baseDir).db.transaction(() => {
      const current = this.read();
      if (input.revision !== undefined && input.revision !== current.revision) throw new SettingsValidationError("设置已被另一端修改，请重新加载后保存", 409);
      const next = { ...current };
      for (const key of ["modelProvider", "modelId", "baseUrl", "workingDirectory", "activeProfileId"] as const) {
        if (input[key] !== undefined) {
          if (typeof input[key] !== "string") throw new SettingsValidationError(`${key} 必须是字符串`);
          next[key] = input[key];
        }
      }
      if (input.contextWindow !== undefined) {
        if (typeof input.contextWindow !== "number" || !Number.isFinite(input.contextWindow) || input.contextWindow < 8 || input.contextWindow > 2000) {
          throw new SettingsValidationError("contextWindow 超出范围");
        }
        next.contextWindow = input.contextWindow;
      }
      if (input.reasoningEffort !== undefined) {
        if (!["off", "low", "medium", "high"].includes(String(input.reasoningEffort))) throw new SettingsValidationError("reasoningEffort 无效");
        next.reasoningEffort = input.reasoningEffort as SettingsData["reasoningEffort"];
      }
      if (input.taskNotifications !== undefined) {
        if (!input.taskNotifications || typeof input.taskNotifications !== "object" || Array.isArray(input.taskNotifications)) {
          throw new SettingsValidationError("taskNotifications 必须是对象");
        }
        const raw = input.taskNotifications as Record<string, unknown>;
        for (const key of ["completionEnabled", "approvalEnabled", "todoEnabled", "soundEnabled", "notifyWhileForeground"] as const) {
          if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
            throw new SettingsValidationError(`taskNotifications.${key} 必须是布尔值`);
          }
        }
        next.taskNotifications = resolveTaskNotificationPreferences({
          ...next.taskNotifications,
          ...raw,
        });
      }
      if (input.autoCreateWorktree !== undefined) {
        if (typeof input.autoCreateWorktree !== "boolean") throw new SettingsValidationError("autoCreateWorktree 必须是布尔值");
        next.autoCreateWorktree = input.autoCreateWorktree;
      }
      if (input.apiKey !== undefined) next.apiKey = preserveSecret(input.apiKey, current.apiKey);
      if (input.profiles !== undefined) {
        if (!Array.isArray(input.profiles) || input.profiles.length > 100) throw new SettingsValidationError("profiles 必须是数组");
        const ids = new Set<string>();
        next.profiles = input.profiles.map((raw) => {
          if (!raw || typeof raw !== "object") throw new SettingsValidationError("profile 无效");
          for (const key of ["id", "name", "provider", "modelId", "baseUrl"]) if (typeof raw[key] !== "string") throw new SettingsValidationError(`profile.${key} 无效`);
          if (!raw.id || ids.has(raw.id)) throw new SettingsValidationError("profile.id 重复或为空");
          ids.add(raw.id);
          if (!["openai", "anthropic", "deepseek", "aihub", "magpie"].includes(raw.provider)) throw new SettingsValidationError("不支持的模型提供方");
          if (raw.magpieConnectionId !== undefined && (raw.provider !== "magpie" || typeof raw.magpieConnectionId !== "string" || !raw.magpieConnectionId)) {
            throw new SettingsValidationError("profile.magpieConnectionId 无效");
          }
          if (raw.contextWindowTokens !== undefined && (!Number.isSafeInteger(raw.contextWindowTokens) || raw.contextWindowTokens < 1024 || raw.contextWindowTokens > 2_000_000)) {
            throw new SettingsValidationError("profile.contextWindowTokens 超出范围");
          }
          if (
            raw.maxOutputTokens !== undefined
            && (typeof raw.maxOutputTokens !== "number"
              || !Number.isInteger(raw.maxOutputTokens)
              || raw.maxOutputTokens < 256
              || raw.maxOutputTokens > 131_072)
          ) throw new SettingsValidationError("profile.maxOutputTokens 超出范围");
          if (
            raw.requestTimeoutSeconds !== undefined
            && (typeof raw.requestTimeoutSeconds !== "number"
              || !Number.isInteger(raw.requestTimeoutSeconds)
              || raw.requestTimeoutSeconds < 30
              || raw.requestTimeoutSeconds > 1_800)
          ) throw new SettingsValidationError("profile.requestTimeoutSeconds 超出范围");
          const previous = current.profiles.find(profile => profile.id === raw.id);
          const apiKey = preserveSecret(raw.apiKey,
            raw.provider === "magpie" && previous?.baseUrl !== raw.baseUrl ? "" : previous?.apiKey || "");
          const balanceQuery = modelBalanceQuery(raw.balanceQuery === undefined && previous?.baseUrl === raw.baseUrl && previous?.provider === raw.provider
            ? previous?.balanceQuery : raw.balanceQuery);
          if (raw.provider === "magpie" && (!raw.baseUrl || !apiKey)) {
            throw new SettingsValidationError("请输入 Magpie API 地址和密钥");
          }
          return {
            id: raw.id,
            name: raw.name,
            provider: raw.provider,
            modelId: raw.modelId,
            baseUrl: raw.baseUrl,
            apiKey,
            ...(raw.maxOutputTokens === undefined ? {} : { maxOutputTokens: raw.maxOutputTokens }),
            ...(raw.requestTimeoutSeconds === undefined ? {} : { requestTimeoutSeconds: raw.requestTimeoutSeconds }),
            ...(raw.magpieConnectionId === undefined ? {} : { magpieConnectionId: raw.magpieConnectionId }),
            ...(raw.contextWindowTokens === undefined ? {} : { contextWindowTokens: raw.contextWindowTokens }),
            ...(balanceQuery === undefined ? {} : { balanceQuery }),
          };
        });
      }
      const active = next.profiles.find((profile) => profile.id === next.activeProfileId);
      if (next.activeProfileId && !active) throw new SettingsValidationError("找不到当前配置档案");
      if (active) Object.assign(next, { modelProvider: active.provider, modelId: active.modelId, apiKey: active.apiKey, baseUrl: active.baseUrl });
      if (input.activeAgentIds !== undefined) {
        if (!Array.isArray(input.activeAgentIds) || !input.activeAgentIds.every((id) => typeof id === "string")) throw new SettingsValidationError("activeAgentIds 无效");
        next.activeAgentIds = [...new Set(input.activeAgentIds)] as string[];
      }
      for (const key of capabilityKeys) {
        const values = input[key];
        if (values === undefined) continue;
        if (values === null) {
          delete next[key];
          continue;
        }
        if (!Array.isArray(values) || values.length > 2000
          || !values.every(value => typeof value === "string" && value.trim() && value.length <= 300)) {
          throw new SettingsValidationError(`${key} 无效`);
        }
        next[key] = [...new Set(values.map(value => value.trim()))];
      }
      next.isConfigured = next.modelProvider === "aihub"
        ? Boolean(next.modelId)
        : Boolean(next.apiKey && next.modelId);
      if (isDeepStrictEqual(next, current)) return this.publicView();

      this.store.saveAll(next);
      this.store.set("activeAgentIds", JSON.stringify(next.activeAgentIds));
      for (const key of capabilityKeys) {
        if (input[key] !== undefined) this.store.set(key, JSON.stringify(next[key] ?? null));
      }
      this.store.set("sharedSettingsRevision", String(current.revision + 1));
      return this.publicView();
    })();
  }
}

function preserveSecret(value: unknown, existing: string): string {
  if (value === undefined || value === "" || value === STORED_SECRET) return existing;
  if (typeof value !== "string" || value.length > 16_384) throw new SettingsValidationError("apiKey 无效");
  return value;
}

let singleton: SharedSettingsService | undefined;
export function sharedSettings(): SharedSettingsService {
  return singleton ??= new SharedSettingsService(getServerBaseDir());
}
