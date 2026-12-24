import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { MemoryEngineId, MemoryEngineSettings, MemoryEngineOptions, WikiRetrievalSettings } from "@agent/shared/contracts/memory-engine-settings";
import { readMemoryExtractionProfiles } from "./extraction-profiles.mjs";
import { inspectLocalMemoryModel, memoryComponentsDirectory, wikiLocalModelFiles } from "./local-generation.mjs";

type RuntimeSettings = Omit<MemoryEngineSettings, "configuredEngine" | "restartRequired"> & { legacyWikiBinding: boolean };

function wikiPaths(record: { wikiVault?: unknown }): { wikiVault: string } {
  return { wikiVault: typeof record.wikiVault === "string" ? record.wikiVault.trim() : "" };
}

function wikiRetrieval(value: unknown): WikiRetrievalSettings {
  const settings = value as Partial<WikiRetrievalSettings> | undefined;
  return {
    rerankModelPath: typeof settings?.rerankModelPath === "string" ? settings.rerankModelPath.trim() : "",
    queryExpansionModelPath: typeof settings?.queryExpansionModelPath === "string" ? settings.queryExpansionModelPath.trim() : "",
  };
}

async function validateRoot(value: unknown): Promise<string> {
  if (typeof value !== "string") throw new Error("记忆根目录配置无效");
  const path = value.trim();
  if (!path) return "";
  if (!isAbsolute(path) || path.includes("\0")) throw new Error("根目录须填写网关机器上的绝对路径");
  const resolved = await realpath(path).catch(() => "");
  if (!resolved || !await stat(resolved).then(info => info.isDirectory(), () => false)) throw new Error("根目录不存在或无法访问");
  return resolved;
}

function engineView(runtime: RuntimeSettings, config: Record<string, unknown>): MemoryEngineSettings {
  const configuredEngine = !runtime.managedByEnvironment && isMemoryEngine(config.engine) ? config.engine : runtime.activeEngine;
  const configuredPaths = runtime.wikiPathsLocked ? runtime.wikiPaths : wikiPaths(config);
  const retrieval = wikiRetrieval(config.wikiRetrieval);
  const embeddingModelPath = runtime.embeddingModelLocked ? runtime.embeddingModelPath
    : typeof config.embeddingModelPath === "string" ? config.embeddingModelPath.trim() : "";
  const openVikingRoot = runtime.openVikingRootLocked ? runtime.openVikingRoot
    : typeof config.openVikingRoot === "string" ? config.openVikingRoot.trim() : "";
  const { legacyWikiBinding, ...publicState } = runtime;
  const autoRecall = !runtime.autoRecallLocked && typeof config.autoRecall === "boolean" ? config.autoRecall : runtime.autoRecall;
  const autoExtract = !runtime.autoExtractLocked && typeof config.autoExtract === "boolean" ? config.autoExtract : runtime.autoExtract;
  const extractionProfileId = runtime.extractionProfileLocked ? runtime.extractionProfileId
    : typeof config.extractionProfileId === "string" ? config.extractionProfileId : null;
  const extractionModelPath = runtime.extractionProfileLocked ? runtime.extractionModelPath
    : typeof config.extractionModelPath === "string" ? config.extractionModelPath : "";
  return { ...publicState, configuredEngine, wikiPaths: configuredPaths, wikiRetrieval: retrieval, embeddingModelPath, openVikingRoot,
    autoRecall, autoExtract, extractionProfileId, extractionModelPath,
    restartRequired: configuredEngine !== runtime.activeEngine
      || autoRecall !== runtime.autoRecall || autoExtract !== runtime.autoExtract
      || extractionProfileId !== runtime.extractionProfileId
      || extractionModelPath !== runtime.extractionModelPath
      || (configuredEngine === "openviking" && openVikingRoot !== runtime.openVikingRoot)
      || (configuredEngine === "wiki" && (configuredPaths.wikiVault !== runtime.wikiPaths.wikiVault
        || embeddingModelPath !== runtime.embeddingModelPath
        || retrieval.rerankModelPath !== runtime.wikiRetrieval.rerankModelPath
        || retrieval.queryExpansionModelPath !== runtime.wikiRetrieval.queryExpansionModelPath
        || (!runtime.wikiPathsLocked && legacyWikiBinding !== Boolean(config.wikiProjectRoot && config.wikiPathPrefix)))),
  };
}

function isMemoryEngine(value: unknown): value is MemoryEngineId {
  return value === "openviking" || value === "wiki" || value === "keyword";
}

async function readObject(path: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("记忆引擎配置须为 JSON 对象");
  return value as Record<string, unknown>;
}

async function runtimeSettings(baseDir: string): Promise<RuntimeSettings> {
  const snapshot = await readObject(join(baseDir, ".agent-data", "memory", "connection.json"))
    .catch(() => null);
  const settings = snapshot?.engineSettings as Partial<RuntimeSettings> | undefined;
  if (snapshot?.schema !== 1 || !isMemoryEngine(settings?.activeEngine)
    || !Array.isArray(settings.availableEngines) || typeof settings.activeAvailable !== "boolean"
    || typeof settings.managedByEnvironment !== "boolean") {
    throw new Error("当前网关未提供记忆引擎状态");
  }
  const { activeEngine, activeAvailable, managedByEnvironment, availableEngines, restartSupported } = settings;
  return { activeEngine, activeAvailable, managedByEnvironment, restartSupported: restartSupported === true,
    wikiPaths: wikiPaths(settings.wikiPaths ?? {}), wikiPathsLocked: settings.wikiPathsLocked === true,
    wikiRetrieval: wikiRetrieval(settings.wikiRetrieval), wikiLocalModelFiles: await wikiLocalModelFiles(),
    embeddingModelPath: settings.embeddingModelPath ?? "",
    embeddingModelName: settings.embeddingModelName ?? "",
    embeddingModelLocked: settings.embeddingModelLocked === true,
    wikiRetrievalAvailable: { rerank: settings.wikiRetrievalAvailable?.rerank === true,
      expansion: settings.wikiRetrievalAvailable?.expansion === true },
    autoRecall: settings.autoRecall !== false,
    autoExtract: settings.autoExtract ?? settings.autoExtractionEnabled === true,
    autoRecallLocked: settings.autoRecallLocked === true,
    autoExtractLocked: settings.autoExtractLocked === true,
    autoExtractionEnabled: settings.autoExtractionEnabled === true,
    extractionModelConfigured: settings.extractionModelConfigured === true,
    extractionProfileLocked: settings.extractionProfileLocked === true,
    extractionProfileId: settings.extractionProfileId ?? null,
    extractionModelPath: settings.extractionModelPath ?? "",
    extractionProfiles: readMemoryExtractionProfiles(baseDir).map(({ id, name }) => ({ id, name })),
    defaultWikiVault: join(baseDir, ".agent-data", "memory", "wiki", "vault"),
    openVikingRoot: settings.openVikingRoot ?? "",
    openVikingRootLocked: settings.openVikingRootLocked === true,
    defaultOpenVikingRoot: join(baseDir, ".agent-data", "memory", "openviking", "data"),
    legacyWikiBinding: settings.legacyWikiBinding === true,
    availableEngines: availableEngines.filter(isMemoryEngine) };
}

function configPath(baseDir: string) {
  return join(process.env.AGENTROAM_DATA_DIR || baseDir, "memory-engine.json");
}

function readConfig(path: string): Promise<Record<string, unknown>> {
  return readObject(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return {};
    throw new Error("无法读取记忆引擎配置");
  });
}

export async function readMemoryEngineSettings(baseDir: string): Promise<MemoryEngineSettings> {
  const runtime = await runtimeSettings(baseDir);
  return engineView(runtime, await readConfig(configPath(baseDir)));
}

export async function saveMemoryEngine(baseDir: string, engine: unknown, paths?: unknown): Promise<MemoryEngineSettings> {
  if (!isMemoryEngine(engine)) throw new Error("请选择有效的记忆引擎");
  const runtime = await runtimeSettings(baseDir);
  if (runtime.managedByEnvironment && engine !== runtime.activeEngine) throw new Error("当前引擎由启动环境指定");
  if (!runtime.availableEngines.includes(engine)) throw new Error("当前网关未安装或连接这个引擎");

  const path = configPath(baseDir);
  const current = await readConfig(path);
  const settings: Record<string, unknown> = { ...current, engine };
  if (paths !== undefined) {
    if (!paths || typeof paths !== "object" || Array.isArray(paths)) throw new Error("记忆配置无效");
    const input = paths as MemoryEngineOptions;
    if (input.wikiVault !== undefined) {
      if (engine !== "wiki" || runtime.wikiPathsLocked) throw new Error("当前引擎的根目录由启动配置管理");
      Object.assign(settings, { wikiVault: await validateRoot(input.wikiVault), wikiProjectRoot: undefined, wikiPathPrefix: undefined });
    }
    if (input.embeddingModelPath !== undefined) {
      if (engine !== "wiki" || runtime.embeddingModelLocked) throw new Error("当前引擎的向量模型由启动配置管理");
      if (typeof input.embeddingModelPath !== "string") throw new Error("向量模型路径无效");
      const path = input.embeddingModelPath.trim();
      if (path && path !== current.embeddingModelPath) {
        const components = await memoryComponentsDirectory(process.env.AGENTROAM_DATA_DIR || baseDir);
        settings.embeddingModelPath = (await inspectLocalMemoryModel(path, components, "embedding")).path;
      } else {
        settings.embeddingModelPath = path || undefined;
      }
    }
    if (input.wikiRetrieval !== undefined) {
      if (engine !== "wiki" || !input.wikiRetrieval || typeof input.wikiRetrieval !== "object" || Array.isArray(input.wikiRetrieval)) {
        throw new Error("请选择 Wiki 后配置检索模型");
      }
      const retrieval = wikiRetrieval(current.wikiRetrieval);
      const fields = [["rerankModelPath", "rerank"], ["queryExpansionModelPath", "generate"]] as const;
      for (const [field, purpose] of fields) {
        const value = input.wikiRetrieval[field];
        if (value === undefined) continue;
        if (typeof value !== "string") throw new Error("Wiki 模型路径无效");
        const modelPath = value.trim();
        if (modelPath === retrieval[field]) continue;
        const components = modelPath && await memoryComponentsDirectory(process.env.AGENTROAM_DATA_DIR || baseDir);
        retrieval[field] = components ? (await inspectLocalMemoryModel(modelPath, components, purpose)).path : "";
      }
      settings.wikiRetrieval = retrieval;
    }
    if (input.openVikingRoot !== undefined) {
      if (engine !== "openviking" || runtime.openVikingRootLocked) throw new Error("当前引擎的根目录由启动配置管理");
      settings.openVikingRoot = await validateRoot(input.openVikingRoot);
    }
    for (const key of ["autoRecall", "autoExtract"] as const) {
      const value = input[key];
      if (value === undefined) continue;
      if (typeof value !== "boolean") throw new Error("自动记忆开关配置无效");
      if ((key === "autoRecall" ? runtime.autoRecallLocked : runtime.autoExtractLocked)) throw new Error("该开关由启动环境指定");
      settings[key] = value;
    }
    if (input.extractionProfileId !== undefined) {
      if (runtime.extractionProfileLocked) throw new Error("提取模型由启动环境指定");
      const id = input.extractionProfileId;
      if (id !== null && (typeof id !== "string" ||
        (id !== current.extractionProfileId && !runtime.extractionProfiles.some(profile => profile.id === id)))) {
        throw new Error("请选择已有的兼容提取模型");
      }
      settings.extractionProfileId = id;
      if (id) settings.extractionModelPath = undefined;
    }
    if (input.extractionModelPath !== undefined) {
      if (runtime.extractionProfileLocked) throw new Error("提取模型由启动环境指定");
      if (typeof input.extractionModelPath !== "string") throw new Error("提取模型路径无效");
      const modelPath = input.extractionModelPath.trim();
      if (modelPath && input.extractionProfileId) throw new Error("请只选择一个提取模型");
      if (modelPath && modelPath !== current.extractionModelPath) {
        const components = await memoryComponentsDirectory(process.env.AGENTROAM_DATA_DIR || baseDir);
        settings.extractionModelPath = (await inspectLocalMemoryModel(modelPath, components)).path;
      } else {
        settings.extractionModelPath = modelPath || undefined;
      }
      if (modelPath) settings.extractionProfileId = undefined;
    }
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return engineView(runtime, settings);
}
