import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TASK_NOTIFICATION_PREFERENCES } from "@agent/core/browser";
import { changedSettingsPatch, hasTaskNotificationChanges, useSettingsStore } from "./settingsStore";

const settings = (overrides: Record<string, unknown> = {}) => ({
  modelProvider: "openai",
  modelId: "step-5-preview",
  apiKey: "stored",
  baseUrl: "https://example.com/v1",
  maxIterations: 10,
  contextWindow: 100,
  workingDirectory: "/workspace",
  isConfigured: true,
  profiles: [],
  activeProfileId: "step",
  reasoningEffort: "off" as const,
  taskNotifications: DEFAULT_TASK_NOTIFICATION_PREFERENCES,
  ...overrides,
});

describe("settings revision merge", () => {
  it("keeps the reminder action highlighted after failure and resets it on revert or successful save", async () => {
    const initial = useSettingsStore.getState();
    let saved = settings();
    const saveSettings = vi.fn(async patch => { saved = { ...saved, ...patch }; });
    vi.stubGlobal("window", { agentApi: { getSettings: async () => saved, saveSettings } });
    try {
      await initial.loadFromSystem();
      const changed = () => hasTaskNotificationChanges(useSettingsStore.getState().taskNotifications);
      const edited = { ...saved.taskNotifications, soundEnabled: false };
      expect(changed()).toBe(false);
      initial.setField("taskNotifications", edited);
      expect(changed()).toBe(true);
      initial.setField("taskNotifications", { ...saved.taskNotifications });
      expect(changed()).toBe(false);
      initial.setField("taskNotifications", edited);
      saveSettings.mockRejectedValueOnce(new Error("offline"));
      await expect(initial.saveToSystem()).rejects.toThrow("offline");
      expect(changed()).toBe(true);
      await initial.saveToSystem();
      expect(changed()).toBe(false);
      expect(saveSettings).toHaveBeenLastCalledWith({ taskNotifications: edited, revision: undefined });
    } finally {
      useSettingsStore.setState(initial);
      vi.unstubAllGlobals();
    }
  });

  it("replays only fields changed by the current editor", () => {
    const baseline = settings();
    const current = settings({ maxIterations: 20, contextWindow: 128 });

    expect(changedSettingsPatch(baseline, current)).toEqual({
      maxIterations: 20,
      contextWindow: 128,
    });
  });

  it("detects nested profile edits without resending unchanged settings", () => {
    const baseline = settings({ profiles: [{ id: "step", modelId: "old" }] });
    const current = settings({ profiles: [{ id: "step", modelId: "new" }] });

    expect(changedSettingsPatch(baseline, current)).toEqual({
      profiles: [{ id: "step", modelId: "new" }],
    });
  });
});
