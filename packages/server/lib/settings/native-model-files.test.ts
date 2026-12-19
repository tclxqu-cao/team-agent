import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readNativeModelFiles } from "./native-model-files";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "native-model-files-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
function file(path: string, value: unknown) {
  const dest = join(root, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, typeof value === "string" ? value : JSON.stringify(value));
  return dest;
}

describe("native model file discovery", () => {
  it("uses Codex selected profile and reads Claude picker options without exposing provider credentials", () => {
    const toml = 'model="base"\nprofile="custom"\n[profiles.custom]\nmodel="other"\n[model_providers.example]\napi_key="secret"\n';
    const path = file(".codex/config.toml", toml);
    file(".claude/settings.json", { env: { TOKEN: "secret" }, model: "custom/model[1m]",
      modelPicker: { options: [{ model: "custom/model[1m]", label: "My Model" }] } });
    const result = readNativeModelFiles(root);
    expect(result.codex?.models).toContainEqual({ id: "other", configuredDefault: true });
    expect(result.codex?.models).toContainEqual({ id: "base" });
    expect(result["claude-code"]?.models).toContainEqual({ id: "custom/model[1m]", name: "My Model" });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(readFileSync(path, "utf8")).toBe(toml);
  });

  it("handles both OpenCode config schemas and native clients with different provider formats", () => {
    file(".config/opencode/opencode.jsonc", '{ // local\n"providers":{"one":{"models":[{"id":"a"}],"settings":{"apiKey":"secret"}}},}');
    file(".config/opencode/opencode.json", { provider: { two: { models: { a: { name: "Other" } } } } });
    file(".zcode/v2/config.json", { provider: { z: { models: { c: {} } }, disabled: { enabled: false, models: { d: {} } } } });
    file(".qoder/settings.json", { providers: { q: { models: [{ model: "g", displayName: "G" }] } } });
    file(".workbuddy/models.json", [{ id: "wb", apiKey: "secret" }]);
    file(".grok/config.toml", '[models]\ndefault="grok-a"\n[model."grok-b"]\nkey="secret"');
    file(".deepseek/config.toml", 'default_text_model="ds"');
    const data = readNativeModelFiles(root);
    expect(data.opencode?.models.map(m => m.providerID)).toEqual(["two", "one"]);
    expect(data.zcode?.models).toEqual([{ id: "c", providerID: "z" }]);
    expect(data.qoder?.models).toEqual([{ id: "g", providerID: "q", name: "G" }]);
    expect(data.workbuddy?.models).toEqual([{ id: "wb" }]);
    expect(data.grok?.models.map(m => m.id)).toEqual(["grok-a", "grok-b"]);
    expect(data["deepseek-harness"]?.models[0].configuredDefault).toBe(true);
    expect(JSON.stringify(data)).not.toContain("secret");
  });

  it("isolates malformed files without returning parser context", () => {
    file(".codex/config.toml", 'model = "secret');
    file(".claude/settings.json", { model: "new" });
    const data = readNativeModelFiles(root);
    expect(data.codex?.readError).toBe(true);
    expect(data["claude-code"]?.models).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain("secret");
  });
});
