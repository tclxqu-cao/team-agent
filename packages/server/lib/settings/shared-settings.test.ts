import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SharedSettingsService, STORED_SECRET } from "./shared-settings";
import { resolveMagpieConnection, selectMagpieProfiles } from "./magpie-models";

const directories: string[] = [];
const temp = () => { const path = mkdtempSync(join(tmpdir(), "shared-settings-")); directories.push(path); return path; };
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("shared customer settings", () => {
  it("imports env once, persists changes across clients and never returns a secret", () => {
    const path = temp(); const first = new SharedSettingsService(path, { AGENT_API_KEY: "test-secret", AGENT_MODEL_ID: "model-before" });
    const view = first.publicView();
    expect(JSON.stringify(view)).not.toContain("test-secret");
    expect(view.apiKey).toBe(STORED_SECRET);
    const saved = first.save({ ...view, profiles: view.profiles.map((p) => ({ ...p, modelId: "model-after", apiKey: "" })) });
    const second = new SharedSettingsService(path, { AGENT_API_KEY: "other-env-secret", AGENT_MODEL_ID: "old-env-model" });
    expect(second.read()).toMatchObject({ modelId: "model-after", apiKey: "test-secret", revision: saved.revision });
  });
  it("rejects stale edits rather than overwriting another client", () => {
    const path = temp(); const a = new SharedSettingsService(path, {}); const b = new SharedSettingsService(path, {});
    const before = a.publicView(); b.save({ maxIterations: 20 });
    expect(() => a.save({ ...before, maxIterations: 30 })).toThrow("另一端");
    expect(a.read().maxIterations).toBe(20);
  });
  it("keeps the current revision when a workspace refresh saves the same directory", () => {
    const path = temp();
    const editor = new SharedSettingsService(path, {});
    const workspaceSync = new SharedSettingsService(path, {});
    const workingDirectory = join(path, "workspace");
    const before = editor.save({ workingDirectory });

    expect(workspaceSync.save({ workingDirectory })).toEqual(before);
    expect(editor.save({ revision: before.revision })).toEqual(before);
    expect(editor.save({ revision: before.revision, maxIterations: 20 }).revision).toBe(before.revision + 1);
  });
  it("validates all fields before committing", () => {
    const service = new SharedSettingsService(temp(), {});
    expect(() => service.save({ modelId: "changed", contextWindow: -2 })).toThrow();
    expect(service.read().modelId).not.toBe("changed");
    expect(() => service.save({ activeProfileId: "missing" })).toThrow();
    expect(service.read().revision).toBe(0);
  });
  it("persists the shared skill and MCP selections atomically and supports inheriting the catalog again", () => {
    const path = temp();
    const service = new SharedSettingsService(path, {});
    expect(() => service.save({ enabledSkills: ["review"], enabledMCPServers: [true] })).toThrow("enabledMCPServers");
    expect(service.read()).not.toHaveProperty("enabledSkills");
    const saved = service.save({ enabledSkills: [" review ", "review"], enabledMCPServers: [] });
    const otherClient = new SharedSettingsService(path, {});
    expect(otherClient.publicView()).toMatchObject({ enabledSkills: ["review"], enabledMCPServers: [] });
    expect(otherClient.save({ enabledSkills: ["review"], enabledMCPServers: [] })).toEqual(saved);
    const inherited = otherClient.save({ enabledSkills: null, enabledMCPServers: null });
    expect(inherited.revision).toBe(saved.revision + 1);
    expect(otherClient.save({ enabledSkills: null, enabledMCPServers: null })).toEqual(inherited);
    expect(service.read()).not.toHaveProperty("enabledSkills");
    expect(service.read()).not.toHaveProperty("enabledMCPServers");
  });
  it("accepts zero and large positive maximum iteration values", () => {
    const service = new SharedSettingsService(temp(), {});
    expect(service.save({ maxIterations: 0 }).maxIterations).toBe(0);
    expect(service.save({ maxIterations: 5_000 }).maxIterations).toBe(5_000);
    expect(() => service.save({ maxIterations: -1 })).toThrow("非负整数");
    expect(() => service.save({ maxIterations: 1.5 })).toThrow("非负整数");
  });
  it("accepts an AI Hub profile without an API key", () => {
    const service = new SharedSettingsService(temp(), {});
    const profile = {
      id: "aihub-deepseek",
      name: "AI Hub DeepSeek",
      provider: "aihub",
      modelId: "deepseek",
      apiKey: "",
      baseUrl: "",
    };

    service.save({ profiles: [profile], activeProfileId: profile.id });

    expect(service.read()).toMatchObject({
      modelProvider: "aihub",
      modelId: "deepseek",
      apiKey: "",
      isConfigured: true,
    });
  });

  it("persists a bounded per-profile output token budget", () => {
    const service = new SharedSettingsService(temp(), {});
    const profile = {
      id: "step-5-preview",
      name: "Step 5 Preview",
      provider: "openai",
      modelId: "step-5-preview",
      apiKey: "secret",
      baseUrl: "https://example.com/v1",
      maxOutputTokens: 32_768,
      requestTimeoutSeconds: 600,
    };

    service.save({ profiles: [profile], activeProfileId: profile.id });
    expect(service.read().profiles[0]?.maxOutputTokens).toBe(32_768);
    expect(service.read().profiles[0]?.requestTimeoutSeconds).toBe(600);
    expect(() => service.save({ profiles: [{ ...profile, maxOutputTokens: 131_073 }] })).toThrow("profile.maxOutputTokens");
    expect(() => service.save({ profiles: [{ ...profile, requestTimeoutSeconds: 29 }] })).toThrow("profile.requestTimeoutSeconds");
    expect(() => service.save({ profiles: [{ ...profile, requestTimeoutSeconds: 1_801 }] })).toThrow("profile.requestTimeoutSeconds");
  });

  it("keeps Magpie model IDs stable when changing the selection with a saved key", () => {
    const service = new SharedSettingsService(temp(), {});
    const input = { baseUrl: "https://gateway.example/prefix/v1/", apiKey: "magpie-test-key" };
    const catalog = [
      { id: "team/a", name: "Model A", contextWindowTokens: 512_000, maxOutputTokens: 65_536 },
      { id: "team/b", name: "Model B" },
      { id: "team/c", name: "Model C" },
    ];
    const initial = service.read();
    const first = service.save(selectMagpieProfiles(
      { modelIds: ["team/a", "team/b"] }, resolveMagpieConnection(input, initial), catalog, initial,
    ));
    const [a, b] = first.profiles;
    expect(a).toMatchObject({
      baseUrl: "https://gateway.example/prefix/v1",
      apiKey: STORED_SECRET,
      contextWindowTokens: 512_000,
      maxOutputTokens: 65_536,
    });

    const edit = { ...input, connectionId: a.magpieConnectionId, apiKey: "" };
    const latest = service.read();
    expect(() => resolveMagpieConnection({ ...edit, baseUrl: "https://another.example" }, latest)).toThrow("API 密钥");
    const second = service.save(selectMagpieProfiles(
      { modelIds: ["team/b", "team/c"] }, resolveMagpieConnection(edit, latest), catalog, latest,
    ));
    expect(second.profiles.map(profile => profile.modelId)).toEqual(["team/b", "team/c"]);
    expect(second.activeProfileId).toBe(b.id);
    expect(service.read().profiles[1].apiKey).toBe("magpie-test-key");
  });

  it("refreshes a legacy OpenAI-compatible Magpie profile with its stored key and preserves its references on save", () => {
    const service = new SharedSettingsService(temp(), {});
    const legacy = {
      id: "legacy-magpie", name: "My Magpie", provider: "openai", modelId: "group/free-model",
      baseUrl: "http://localhost:3444", apiKey: "legacy-key",
    };
    service.save({ profiles: [legacy], activeProfileId: legacy.id });
    const settings = service.read();
    const input = { legacyProfileId: legacy.id, baseUrl: "http://localhost:3444/v1/", apiKey: "" };
    const connection = resolveMagpieConnection(input, settings);
    expect(connection.apiKey).toBe("legacy-key");
    expect(service.read().profiles[0].provider).toBe("openai");
    expect(() => resolveMagpieConnection({ ...input, baseUrl: "http://localhost:3445" }, settings)).toThrow("API 密钥");
    const saved = service.save(selectMagpieProfiles({ modelIds: ["group/free-model", "vendor/other"] }, connection, [
      { id: "group/free-model", name: "Free Model", contextWindowTokens: 512_000 },
      { id: "vendor/other", name: "Other Model" },
    ], settings));
    expect(saved.activeProfileId).toBe(legacy.id);
    expect(saved.profiles[0]).toMatchObject({
      id: legacy.id, name: legacy.name, provider: "magpie", modelId: legacy.modelId,
      apiKey: STORED_SECRET, contextWindowTokens: 512_000,
    });
    expect(saved.profiles[1].magpieConnectionId).toBe(saved.profiles[0].magpieConnectionId);
    expect(resolveMagpieConnection({ connectionId: saved.profiles[0].magpieConnectionId, baseUrl: input.baseUrl, apiKey: "" }, service.read()).apiKey)
      .toBe("legacy-key");
  });
});
