import { create } from "zustand";
import type { AgentApi, ModelProfile } from "../../contracts/agent-api.d.ts";
import {
  DEFAULT_TASK_NOTIFICATION_PREFERENCES,
  resolveTaskNotificationPreferences,
  type TaskNotificationPreferences,
} from "@agent/core/browser";

interface SettingsState {
  revision?: number;
  // Legacy single-model fields (reflect active profile)
  modelProvider: string;
  modelId: string;
  apiKey: string;
  baseUrl: string;
  /** Context window in K tokens */
  contextWindow: number;
  workingDirectory: string;
  isConfigured: boolean;

  // Multi-profile
  profiles: ModelProfile[];
  activeProfileId: string;

  /** Reasoning intensity for main-loop requests ("off" = provider default) */
  reasoningEffort: "off" | "low" | "medium" | "high";
  taskNotifications: TaskNotificationPreferences;
  autoCreateWorktree: boolean;

  // Actions
  setField: (key: string, value: unknown) => void;
  loadFromSystem: () => Promise<void>;
  saveToSystem: () => Promise<void>;
  hasGeneralChanges: () => boolean;

  // Profile management
  addProfile: (profile: Omit<ModelProfile, "id">) => void;
  updateProfile: (id: string, updates: Partial<Omit<ModelProfile, "id">>) => void;
  deleteProfile: (id: string) => void;
  setActiveProfileLocal: (id: string) => void;
  switchActiveProfile: (id: string) => Promise<void>;
}

const PERSISTED_SETTING_KEYS = [
  "modelProvider", "modelId", "apiKey", "baseUrl", "contextWindow",
  "workingDirectory", "isConfigured", "profiles", "activeProfileId", "reasoningEffort",
  "taskNotifications",
  "autoCreateWorktree",
] as const;

type PersistedSettingKey = typeof PERSISTED_SETTING_KEYS[number];
type PersistedSettings = Pick<SettingsState, PersistedSettingKey>;

const defaultSnapshot: { current: PersistedSettings | null } = { current: null };

export function hasTaskNotificationChanges(current: TaskNotificationPreferences, saved = defaultSnapshot.current?.taskNotifications): boolean {
  if (!saved) return false;
  const keys = Object.keys(DEFAULT_TASK_NOTIFICATION_PREFERENCES) as (keyof TaskNotificationPreferences)[];
  return keys.some(key => current[key] !== saved[key]);
}

export function hasAutoCreateWorktreeChanges(current: boolean, saved = defaultSnapshot.current?.autoCreateWorktree): boolean {
  return saved !== undefined && current !== saved;
}

function persistedSettings(value: PersistedSettings): PersistedSettings {
  return Object.fromEntries(PERSISTED_SETTING_KEYS.map((key) => [key, value[key]])) as PersistedSettings;
}

export function changedSettingsPatch(
  baseline: PersistedSettings | null,
  current: PersistedSettings,
): Partial<PersistedSettings> {
  if (!baseline) return current;
  return Object.fromEntries(PERSISTED_SETTING_KEYS
    .filter((key) => JSON.stringify(baseline[key]) !== JSON.stringify(current[key]))
    .map((key) => [key, current[key]])) as Partial<PersistedSettings>;
}

function resolveActive(profiles: ModelProfile[], id: string): ModelProfile | null {
  return profiles.find((p) => p.id === id) ?? null;
}

export function profileIsConfigured(profile: Pick<ModelProfile, "provider" | "modelId" | "apiKey">): boolean {
  return profile.provider === "aihub"
    ? Boolean(profile.modelId)
    : Boolean(profile.apiKey && profile.modelId);
}

export function createSettingsStore(api: () => AgentApi | undefined, snapshot: { current: PersistedSettings | null } = { current: null }) {
  return create<SettingsState>((set, get) => ({
    modelProvider: "anthropic",
    modelId: "claude-sonnet-4-6",
    apiKey: "",
    baseUrl: "",
    contextWindow: 100,
    workingDirectory: "/",
    isConfigured: false,
    profiles: [],
    activeProfileId: "",
    reasoningEffort: "off",
    taskNotifications: DEFAULT_TASK_NOTIFICATION_PREFERENCES,
    autoCreateWorktree: true,

    setField: (key, value) =>
      set((state) => {
        const updated = { ...state, [key]: value } as SettingsState;
        // aihub 模型来源（桌面 AI Hub 网页模型）不需要 apiKey
        updated.isConfigured = updated.modelProvider === "aihub"
          ? Boolean(updated.modelId)
          : Boolean(updated.apiKey && updated.modelId);
        return updated;
      }),

    loadFromSystem: async () => {
      const service = api();
      if (!service) return;
      try {
        const s = await service.getSettings();
        const profiles = (s.profiles ?? []) as ModelProfile[];
        const activeProfileId = s.activeProfileId ?? "";
        const active = resolveActive(profiles, activeProfileId);
        const loaded: Pick<SettingsState, PersistedSettingKey | "revision"> = {
          revision: s.revision,
          modelProvider: active?.provider ?? s.modelProvider ?? "anthropic",
          modelId: active?.modelId ?? s.modelId ?? "claude-sonnet-4-6",
          apiKey: active?.apiKey ?? s.apiKey ?? "",
          baseUrl: active?.baseUrl ?? s.baseUrl ?? "",
          contextWindow: s.contextWindow ?? 100,
          workingDirectory: s.workingDirectory ?? "/",
          isConfigured: (active?.provider ?? s.modelProvider) === "aihub"
            ? Boolean(active?.modelId ?? s.modelId)
            : Boolean((active?.apiKey ?? s.apiKey) && (active?.modelId ?? s.modelId)),
          profiles,
          activeProfileId,
          reasoningEffort: (["off", "low", "medium", "high"].includes(s.reasoningEffort ?? "")
            ? (s.reasoningEffort as "off" | "low" | "medium" | "high")
            : "off"),
          taskNotifications: resolveTaskNotificationPreferences(s.taskNotifications),
          autoCreateWorktree: s.autoCreateWorktree !== false,
        };
        snapshot.current = persistedSettings(loaded);
        set(loaded);
      } catch (err) {
        console.error("Failed to load settings:", err);
      }
    },

    saveToSystem: async () => {
      const service = api();
      if (!service) return;
      const state = get();
      const current = persistedSettings(state);
      const patch = changedSettingsPatch(snapshot.current, current);
      try {
        await service.saveSettings({ ...patch, revision: state.revision });
      } catch (error) {
        if ((error as { status?: number })?.status !== 409) throw error;
        const latest = await service.getSettings();
        await service.saveSettings({ ...patch, revision: latest.revision });
      }
      await get().loadFromSystem();
    },

    hasGeneralChanges: () => {
      const saved = snapshot.current;
      const current = get();
      return Boolean(saved && (hasTaskNotificationChanges(current.taskNotifications, saved.taskNotifications)
        || hasAutoCreateWorktreeChanges(current.autoCreateWorktree, saved.autoCreateWorktree)));
    },

    addProfile: (profile) => {
      const id = crypto.randomUUID();
      const newProfile: ModelProfile = { id, ...profile };
      set((s) => ({ profiles: [...s.profiles, newProfile] }));
    },

    updateProfile: (id, updates) => {
      set((s) => ({
        profiles: s.profiles.map((p) => (p.id === id ? { ...p, ...updates } : p)),
      }));
      const state = get();
      if (state.activeProfileId === id) {
        const updated = resolveActive(state.profiles, id);
        if (updated) {
          set({
            modelProvider: updated.provider,
            modelId: updated.modelId,
            apiKey: updated.apiKey,
            baseUrl: updated.baseUrl,
            isConfigured: profileIsConfigured(updated),
          });
        }
      }
    },

    deleteProfile: (id) => {
      set((s) => {
        const profiles = s.profiles.filter((p) => p.id !== id);
        const activeProfileId = s.activeProfileId === id ? (profiles[0]?.id ?? "") : s.activeProfileId;
        const active = resolveActive(profiles, activeProfileId);
        return {
          profiles,
          activeProfileId,
          ...(active
            ? {
                modelProvider: active.provider,
                modelId: active.modelId,
                apiKey: active.apiKey,
                baseUrl: active.baseUrl,
                isConfigured: profileIsConfigured(active),
              }
            : {}),
          ...(!active
            ? {
                modelProvider: "anthropic",
                modelId: "",
                apiKey: "",
                baseUrl: "",
                isConfigured: false,
              }
            : {}),
        };
      });
    },

    setActiveProfileLocal: (id) => {
      const state = get();
      const active = resolveActive(state.profiles, id);
      if (!active) return;
      set({
        activeProfileId: id,
        modelProvider: active.provider,
        modelId: active.modelId,
        apiKey: active.apiKey,
        baseUrl: active.baseUrl,
        isConfigured: profileIsConfigured(active),
      });
    },

    switchActiveProfile: async (id) => {
      const service = api();
      if (!service) return;
      await service.setActiveProfile(id);
      await get().loadFromSystem();
    },
  }));
}

export const useSettingsStore = createSettingsStore(() => typeof window !== "undefined" ? window.agentApi : undefined, defaultSnapshot);
