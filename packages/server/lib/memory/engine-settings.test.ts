import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SQLiteSettingsStore } from "@agent/core";
import { readMemoryEngineSettings, saveMemoryEngine } from "./engine-settings";

let root: string;
let connection: string;
const runtime = {
  activeEngine: "openviking",
  activeAvailable: true,
  availableEngines: ["openviking", "keyword"],
  managedByEnvironment: false,
  restartSupported: true,
  wikiPaths: { wikiVault: "" },
  wikiRetrieval: { rerankModelPath: "", queryExpansionModelPath: "" },
  wikiRetrievalAvailable: { expansion: false, rerank: false },
  wikiLocalModelFiles: { embedding: [], expansion: [], rerank: [] },
  embeddingModelPath: "",
  embeddingModelName: "",
  embeddingModelLocked: false,
  wikiPathsLocked: false,
  openVikingRoot: "",
  openVikingRootLocked: false,
  autoRecall: true,
  autoExtract: false,
  autoRecallLocked: false,
  autoExtractLocked: false,
  autoExtractionEnabled: false,
  extractionModelConfigured: false,
  extractionProfileLocked: false,
  extractionProfileId: null,
  extractionModelPath: "",
  extractionProfiles: [],
};

const defaults = () => ({ ...runtime, defaultWikiVault: join(root, ".agent-data", "memory", "wiki", "vault"),
  defaultOpenVikingRoot: join(root, ".agent-data", "memory", "openviking", "data") });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-memory-settings-"));
  vi.stubEnv("AGENTROAM_DATA_DIR", root);
  vi.stubEnv("HOME", root);
  const directory = join(root, ".agent-data", "memory");
  await mkdir(directory, { recursive: true });
  connection = join(directory, "connection.json");
  await writeFile(connection, JSON.stringify({ schema: 1, engineSettings: runtime, env: { hidden: "credential" } }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("stages the selection without replacing the running engine or existing settings", async () => {
  const path = join(root, "memory-engine.json");
  await writeFile(path, JSON.stringify({ embeddingModel: "local", autoExtract: false }));
  expect(await readMemoryEngineSettings(root)).toEqual({ ...defaults(), configuredEngine: "openviking", restartRequired: false });
  expect(await saveMemoryEngine(root, "keyword")).toEqual({ ...defaults(), configuredEngine: "keyword", restartRequired: true });
  expect(await readMemoryEngineSettings(root)).toEqual({ ...defaults(), configuredEngine: "keyword", restartRequired: true });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ engine: "keyword", embeddingModel: "local", autoExtract: false });
});

it("rejects unavailable and invalid engines without changing the saved choice", async () => {
  await expect(saveMemoryEngine(root, "wiki")).rejects.toThrow("未安装或连接");
  await expect(saveMemoryEngine(root, "invalid")).rejects.toThrow("有效的记忆引擎");
  expect((await readMemoryEngineSettings(root)).configuredEngine).toBe("openviking");
});

it("preserves explicit environment overrides and prevents a misleading save", async () => {
  await writeFile(join(root, "memory-engine.json"), JSON.stringify({ engine: "keyword" }));
  await writeFile(connection, JSON.stringify({ schema: 1, engineSettings: { ...runtime, managedByEnvironment: true } }));
  expect((await readMemoryEngineSettings(root)).configuredEngine).toBe("openviking");
  await expect(saveMemoryEngine(root, "keyword")).rejects.toThrow("启动环境");
});

it("validates existing Wiki directories and restarts when the active Wiki path changes", async () => {
  const vault = realpathSync(root);
  await mkdir(join(vault, "projects", "demo"), { recursive: true });
  await writeFile(connection, JSON.stringify({ schema: 1, engineSettings: {
    ...runtime, activeEngine: "wiki", availableEngines: ["wiki", "keyword"],
  } }));
  const paths = { wikiVault: vault };
  await expect(saveMemoryEngine(root, "wiki", { wikiVault: "relative" })).rejects.toThrow("绝对路径");
  expect(await saveMemoryEngine(root, "wiki", paths)).toMatchObject({
    configuredEngine: "wiki", activeEngine: "wiki", restartRequired: true, wikiPaths: paths,
  });
  expect(await readMemoryEngineSettings(root)).toMatchObject({ restartRequired: true, wikiPaths: paths });
});

it("saves an OpenViking root and requires a restart even when the engine is unchanged", async () => {
  const storage = { openVikingRoot: realpathSync(root) };
  expect(await saveMemoryEngine(root, "openviking", storage)).toMatchObject({
    ...storage, activeEngine: "openviking", configuredEngine: "openviking", restartRequired: true,
  });
});

it("offers configured providers and persists a Magpie model without exposing credentials", async () => {
  const profile = { id: "local", name: "Local model", baseUrl: "http://127.0.0.1:9001/v1",
    provider: "magpie", modelId: "fixture-model", apiKey: "example" };
  new SQLiteSettingsStore(root).set("profiles", JSON.stringify([
    profile,
    { ...profile, id: "openai", name: "Default OpenAI endpoint", provider: "openai", baseUrl: "" },
    { ...profile, id: "anthropic", name: "Anthropic", provider: "anthropic", baseUrl: "" },
    { ...profile, id: "aihub", name: "AI Hub", provider: "aihub", baseUrl: "", apiKey: "" },
    { ...profile, id: "incomplete", provider: "magpie", baseUrl: "" },
  ]));
  const result = await saveMemoryEngine(root, "openviking", { autoRecall: false, autoExtract: true, extractionProfileId: "local" });
  expect(result).toMatchObject({ autoRecall: false, autoExtract: true, restartRequired: true, extractionProfileId: "local" });
  expect(result.extractionProfiles).toEqual([
    { id: "local", name: "Local model" }, { id: "openai", name: "Default OpenAI endpoint" },
    { id: "anthropic", name: "Anthropic" }, { id: "aihub", name: "AI Hub" },
  ]);
  expect(JSON.parse(await readFile(join(root, "memory-engine.json"), "utf8"))).toEqual({
    engine: "openviking", autoRecall: false, autoExtract: true, extractionProfileId: "local",
  });
});

it("rejects a relative local model path and keeps the current settings", async () => {
  await expect(saveMemoryEngine(root, "keyword", { extractionModelPath: "model.gguf" })).rejects.toThrow("绝对路径");
  expect((await readMemoryEngineSettings(root)).extractionModelPath).toBe("");
});

it("preserves the effective switches when the startup environment manages them", async () => {
  await writeFile(connection, JSON.stringify({ schema: 1, engineSettings: { ...runtime, autoRecallLocked: true } }));
  await expect(saveMemoryEngine(root, "openviking", { autoRecall: false })).rejects.toThrow("启动环境");
  expect(await saveMemoryEngine(root, "openviking", { autoExtract: true })).toMatchObject({
    autoRecall: true, autoExtract: true, restartRequired: true,
  });
});


it("stages a Wiki vector model change and supports resetting to the default model", async () => {
  const path = join(root, "model.gguf");
  await writeFile(join(root, "memory-engine.json"), JSON.stringify({ engine: "wiki", embeddingModelPath: path }));
  await writeFile(connection, JSON.stringify({ schema: 1, engineSettings: {
    ...runtime, activeEngine: "wiki", availableEngines: ["wiki", "keyword"], embeddingModelName: "builtin",
  } }));
  expect(await readMemoryEngineSettings(root)).toMatchObject({ embeddingModelPath: path, restartRequired: true });
  await expect(saveMemoryEngine(root, "wiki", { embeddingModelPath: "relative.gguf" })).rejects.toThrow("绝对路径");
  expect(await saveMemoryEngine(root, "wiki", { embeddingModelPath: "" })).toMatchObject({
    embeddingModelPath: "", embeddingModelName: "builtin", restartRequired: false,
  });
});
