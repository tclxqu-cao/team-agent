import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const chatView = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");
const modelCatalog = readFileSync(new URL("../../lib/settings/use-native-model-catalog.ts", import.meta.url), "utf8");

describe("ChatView model source boundaries", () => {
  it("does not offer CA settings profiles in a native Agent picker", () => {
    expect(chatView.includes("profileModelOptions")).toBe(false);
    expect(chatView.includes("profileProviderMatches")).toBe(false);
    expect(chatView.includes('label="设置里的模型"')).toBe(false);
  });

  it("validates native preferences as soon as the runtime catalog is loaded", () => {
    const catalog = chatView.slice(
      chatView.indexOf("  const runtimeModelOptions ="),
      chatView.indexOf("  const effectiveNativePref ="),
    );
    expect(catalog).toContain("nativeModels.map");
    expect(catalog).not.toMatch(/profiles|settingsRevision/);
    expect(catalog).toContain("nativeModelCatalog.catalogReady;");
    expect(chatView.includes("const nativeModelPickerReady = runtimeModelOptions.length > 0;")).toBe(true);
  });

  it("does not send an unvalidated saved model while the runtime catalog loads", () => {
    expect(chatView.includes(
      "supportsNativeModelSelection && nativeModelCatalogReady && effectiveNativePref.model?.id",
    )).toBe(true);
  });

  it("refreshes session-scoped models and exposes retry feedback for Qoder and Antigravity", () => {
    expect(chatView).toContain("useNativeModelCatalog(composerAgentType, isNativeRuntime, viewSessionId)");
    const notice = chatView.match(/supportsNativeModelSelection && \(([^\n]+)\) && \(\n\s*<NativeModelCatalogNotice/);
    expect(notice?.[1]).toContain('composerAgentType === "qoder"');
    expect(notice?.[1]).toContain('composerAgentType === "agy"');
    expect(chatView).toContain("onRetry={nativeModelCatalog.retry}");
    expect(modelCatalog).toContain("requestNativeModelCatalog(scope, agentType");
    expect(modelCatalog).toContain("[agentType, enabled, scope, revision, openCode]");
  });

  it("keeps the CA profile picker and profile-based run options", () => {
    expect(chatView.includes("value={activeProfileId}")).toBe(true);
    expect(chatView.includes("switchActiveProfile(value)")).toBe(true);
    expect(chatView.includes("profiles.map(profile")).toBe(true);
    expect(chatView).toContain("const profileId = !personalAgentModel && activeProfileId;");
    expect(chatView).toContain("...(profileId ? { profileId } : {})");
  });
});
