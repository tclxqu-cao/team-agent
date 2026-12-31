import { startMemoryRuntime } from "@agent/memory-runtime";
import { readMemoryExtractionProfiles } from "./extraction-profiles.mjs";
import { providerMemoryCompletion, startMemoryCompletionBridge } from "./completion-bridge.mjs";
import {
  inspectLocalMemoryModel, localMemoryCompletion, localWikiQueryExpansion, localWikiReranking, memoryComponentsDirectory,
} from "./local-generation.mjs";
import fsp from "node:fs/promises";
import path from "node:path";

export async function startGatewayMemory(serverBaseDir, globalLogger) {
  const memoryHome = process.env.AGENTROAM_DATA_DIR || serverBaseDir;
  const engineManagedByEnvironment = Boolean(process.env.AGENTROAM_MEMORY_ENGINE?.trim());
  const autoRecallManagedByEnvironment = process.env.AGENTROAM_MEMORY_AUTO_RECALL !== undefined;
  const autoExtractManagedByEnvironment = process.env.AGENTROAM_MEMORY_AUTO_EXTRACT !== undefined;
  const extractionProfileManagedByEnvironment = Boolean(process.env.AGENTROAM_OPENVIKING_VLM_URL?.trim() || process.env.AGENTROAM_OPENVIKING_VLM_MODEL?.trim());
  let extractionProfileId = null;
  let extractionModelPath = "";
  let extractionBridge;
  let wikiRetrievalBridge;
  let wikiRetrieval;
  let embeddingModelPath = "";
  let localEmbedding;
  const embeddingManagedByEnvironment = Boolean(process.env.AGENTROAM_OPENVIKING_EMBEDDING_URL
    || process.env.AGENTROAM_OPENVIKING_EMBEDDING_MODEL_PATH);
  const wikiRetrievalAvailable = { expansion: false, rerank: false };
  const openVikingRootManagedByEnvironment = process.env.AGENTROAM_OPENVIKING_ROOT !== undefined;
  const wikiPathsManagedByEnvironment = ["AGENTROAM_WIKI_VAULT", "AGENTROAM_WIKI_PROJECT_ROOT", "AGENTROAM_WIKI_PATH_PREFIX"]
    .some(key => process.env[key] !== undefined);
  const componentsDir = await memoryComponentsDirectory(memoryHome);
  try {
    const settings = JSON.parse(await fsp.readFile(path.join(memoryHome, "memory-engine.json"), "utf8"));
    wikiRetrieval = settings.wikiRetrieval;
    embeddingModelPath = typeof settings.embeddingModelPath === "string" ? settings.embeddingModelPath.trim() : "";
    if (!engineManagedByEnvironment && ["openviking", "wiki", "keyword"].includes(settings.engine)) {
      process.env.AGENTROAM_MEMORY_ENGINE = settings.engine;
    }
    for (const [field, key] of Object.entries({
      openVikingRoot: "AGENTROAM_OPENVIKING_ROOT", openVikingUrl: "AGENTROAM_OPENVIKING_URL", wikiUrl: "AGENTROAM_WIKI_URL", wikiVault: "AGENTROAM_WIKI_VAULT",
      wikiProjectRoot: "AGENTROAM_WIKI_PROJECT_ROOT", wikiPathPrefix: "AGENTROAM_WIKI_PATH_PREFIX",
      embeddingUrl: "AGENTROAM_OPENVIKING_EMBEDDING_URL", embeddingModel: "AGENTROAM_OPENVIKING_EMBEDDING_MODEL",
    })) if (typeof settings[field] === "string") process.env[key] ??= settings[field];
    if (typeof settings.autoRecall === "boolean") {
      process.env.AGENTROAM_MEMORY_AUTO_RECALL ??= settings.autoRecall ? "1" : "0";
    }
    if (typeof settings.autoExtract === "boolean") {
      process.env.AGENTROAM_MEMORY_AUTO_EXTRACT ??= settings.autoExtract ? "1" : "0";
    }
    if (!extractionProfileManagedByEnvironment && typeof settings.extractionModelPath === "string" && settings.extractionModelPath) {
      extractionModelPath = settings.extractionModelPath;
      const localModel = await inspectLocalMemoryModel(extractionModelPath, componentsDir);
      extractionBridge = await startMemoryCompletionBridge("local-gguf", localMemoryCompletion(localModel));
    } else if (!extractionProfileManagedByEnvironment && typeof settings.extractionProfileId === "string") {
      extractionProfileId = settings.extractionProfileId;
      const model = readMemoryExtractionProfiles(serverBaseDir).find(profile => profile.id === extractionProfileId);
      if (model?.provider === "anthropic" || model?.provider === "aihub") {
        extractionBridge = await startMemoryCompletionBridge(model.modelId, await providerMemoryCompletion(model));
      } else if (model) {
        process.env.AGENTROAM_OPENVIKING_VLM_URL ??= model.baseUrl;
        process.env.AGENTROAM_OPENVIKING_VLM_MODEL ??= model.modelId;
        process.env.AGENTROAM_OPENVIKING_VLM_KEY ??= model.apiKey;
      } else globalLogger.warn("The configured memory extraction profile has no compatible endpoint");
    } else {
      if (typeof settings.extractionUrl === "string") process.env.AGENTROAM_OPENVIKING_VLM_URL ??= settings.extractionUrl;
      if (typeof settings.extractionModel === "string") process.env.AGENTROAM_OPENVIKING_VLM_MODEL ??= settings.extractionModel;
    }
  } catch (error) {
    if (extractionProfileId || extractionModelPath) globalLogger.warn("The selected memory extraction model could not be initialized");
  }
  if (extractionBridge) {
    process.env.AGENTROAM_OPENVIKING_VLM_URL = extractionBridge.url;
    process.env.AGENTROAM_OPENVIKING_VLM_MODEL = extractionBridge.model;
    process.env.AGENTROAM_OPENVIKING_VLM_KEY = extractionBridge.token;
  }
  if (process.env.AGENTROAM_MEMORY_ENGINE === "wiki" && embeddingModelPath
    && !embeddingManagedByEnvironment && !process.env.AGENTROAM_OPENVIKING_EMBEDDING_URL && !process.env.AGENTROAM_WIKI_URL) {
    try { localEmbedding = await inspectLocalMemoryModel(embeddingModelPath, componentsDir, "embedding"); }
    catch { globalLogger.warn("The selected Wiki embedding model is unavailable"); }
  }
  const memoryRuntime = await startMemoryRuntime({
    localEmbedding,
    baseDir: serverBaseDir,
    componentsDir,
    warn: message => globalLogger.warn(message),
  });
  if (process.env.AGENTROAM_MEMORY_ENGINE === "wiki" && wikiRetrieval) {
    const configure = (value, purpose, factory) => typeof value === "string" && value.trim()
      ? inspectLocalMemoryModel(value, componentsDir, purpose).then(factory).catch(() => {
        globalLogger.warn("A selected Wiki retrieval model could not be initialized", { purpose });
      }) : undefined;
    const [expand, rank] = await Promise.all([
      configure(wikiRetrieval.queryExpansionModelPath, "generate", localWikiQueryExpansion),
      configure(wikiRetrieval.rerankModelPath, "rerank", localWikiReranking),
    ]);
    if (expand || rank) {
      wikiRetrievalBridge = await startMemoryCompletionBridge("wiki-retrieval", undefined, { expand, rank });
      process.env.AGENTROAM_WIKI_RETRIEVAL_URL = wikiRetrievalBridge.url;
      process.env.AGENTROAM_WIKI_RETRIEVAL_KEY = wikiRetrievalBridge.token;
      process.env.AGENTROAM_WIKI_EXPANSION_ENABLED = expand ? "1" : "0";
      process.env.AGENTROAM_WIKI_RERANKING_ENABLED = rank ? "1" : "0";
      wikiRetrievalAvailable.expansion = Boolean(expand);
      wikiRetrievalAvailable.rerank = Boolean(rank);
    }
  }
  const availableEngines = ["keyword", ...(await Promise.all(["openviking", "wiki"].map(async engine => {
    if (memoryRuntime.statuses[engine] !== "unavailable") return engine;
    const bundled = await fsp.stat(path.join(componentsDir, engine, "component.json")).catch(() => null);
    return bundled?.isFile() ? engine : null;
  }))).filter(Boolean)];
  // Native tool processes and a detached broker use the gateway's current engine across restarts.
  const { memoryRuntimeKeys, memoryExtractionAvailable } = await import("@agent/memory-providers");
  const memoryConnectionDir = path.join(serverBaseDir, ".agent-data", "memory");
  await fsp.mkdir(memoryConnectionDir, { recursive: true, mode: 0o700 });
  const memoryConnectionTmp = path.join(memoryConnectionDir, `connection.${process.pid}.tmp`);
  await fsp.writeFile(memoryConnectionTmp, JSON.stringify({
    schema: 1, env: Object.fromEntries(memoryRuntimeKeys.map(key => [key, process.env[key]])),
    engineSettings: {
      activeEngine: process.env.AGENTROAM_MEMORY_ENGINE,
      wikiPaths: {
        wikiVault: process.env.AGENTROAM_WIKI_VAULT || "",
      },
      wikiRetrieval,
      wikiRetrievalAvailable,
      embeddingModelPath: localEmbedding?.path || "",
      embeddingModelName: memoryRuntime.embeddingModelName ?? "",
      embeddingModelLocked: embeddingManagedByEnvironment || Boolean(process.env.AGENTROAM_OPENVIKING_EMBEDDING_URL)
        || memoryRuntime.statuses.wiki === "external",
      openVikingRoot: process.env.AGENTROAM_OPENVIKING_ROOT || "",
      openVikingRootLocked: openVikingRootManagedByEnvironment || memoryRuntime.statuses.openviking === "external",
      legacyWikiBinding: Boolean(process.env.AGENTROAM_WIKI_PROJECT_ROOT && process.env.AGENTROAM_WIKI_PATH_PREFIX),
      wikiPathsLocked: wikiPathsManagedByEnvironment || memoryRuntime.statuses.wiki === "external",
      autoRecall: process.env.AGENTROAM_MEMORY_AUTO_RECALL !== "0",
      autoExtract: process.env.AGENTROAM_MEMORY_AUTO_EXTRACT === "1"
        || (process.env.AGENTROAM_MEMORY_AUTO_EXTRACT === undefined && memoryExtractionAvailable(process.env)),
      autoRecallLocked: autoRecallManagedByEnvironment,
      autoExtractLocked: autoExtractManagedByEnvironment,
      autoExtractionEnabled: memoryExtractionAvailable(process.env),
      extractionModelConfigured: Boolean(process.env.AGENTROAM_OPENVIKING_VLM_URL && process.env.AGENTROAM_OPENVIKING_VLM_MODEL),
      extractionProfileId,
      extractionModelPath,
      extractionProfileLocked: extractionProfileManagedByEnvironment,
      activeAvailable: process.env.AGENTROAM_MEMORY_ENGINE === "keyword"
        || ["bundled", "external"].includes(memoryRuntime.statuses[process.env.AGENTROAM_MEMORY_ENGINE]),
      managedByEnvironment: engineManagedByEnvironment,
      restartSupported: Boolean(process.connected && process.env.AGENTROAM_GATEWAY_SUPERVISED === "1"),
      availableEngines,
    },
  }), { mode: 0o600 });
  await fsp.rename(memoryConnectionTmp, path.join(memoryConnectionDir, "connection.json"));
  globalLogger.info("memory engines initialized", memoryRuntime.statuses);

  return {
    async close() {
      await memoryRuntime.close();
      extractionBridge?.close();
      wikiRetrievalBridge?.close();
    },
  };
}
