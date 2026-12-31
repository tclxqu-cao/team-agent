import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TASK_NOTIFICATION_PREFERENCES } from "@agent/core/browser";
import type { AgentApi } from "../../contracts/agent-api.d.ts";
import { changedSettingsPatch, createSettingsStore, hasTaskNotificationChanges, useSettingsStore } from "./settingsStore";

const settings = (overrides: Record<string, unknown> = {}) => ({
  modelProvider: "openai",
  modelId: "step-5-preview",
  apiKey: "stored",
  baseUrl: "https://example.com/v1",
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
  it("keeps a server conversation's settings reads and save baseline independent of the local client", async () => {
    const clients = ["local", "server"].map((modelId, revision) => ({
      getSettings: vi.fn(async () => settings({ modelId, revision })),
      saveSettings: vi.fn(async () => undefined),
    }));
    const [local, server] = clients.map(client => createSettingsStore(() => client as unknown as AgentApi));
    await local.getState().loadFromSystem();
    await server.getState().loadFromSystem();
    server.getState().setField("contextWindow", 128);
    await server.getState().saveToSystem();

    expect(local.getState().modelId).toBe("local");
    expect(server.getState().modelId).toBe("server");
    expect(clients[1].saveSettings).toHaveBeenCalledWith({ contextWindow: 128, revision: 1 });
    expect(clients[0].saveSettings).not.toHaveBeenCalled();
  });

  it("tracks general settings changes against each workspace's own revision", async () => {
    const device = createSettingsStore(() => ({ getSettings: async () => settings({ autoCreateWorktree: false }) }) as unknown as AgentApi);
    const cloud = createSettingsStore(() => ({ getSettings: async () => settings({ autoCreateWorktree: true }) }) as unknown as AgentApi);
    await Promise.all([device.getState().loadFromSystem(), cloud.getState().loadFromSystem()]);
    expect(device.getState().hasGeneralChanges()).toBe(false);
    expect(cloud.getState().hasGeneralChanges()).toBe(false);
    device.getState().setField("autoCreateWorktree", true);
    expect(device.getState().hasGeneralChanges()).toBe(true);
    expect(cloud.getState().hasGeneralChanges()).toBe(false);
  });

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
    const current = settings({ contextWindow: 128 });

    expect(changedSettingsPatch(baseline, current)).toEqual({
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
