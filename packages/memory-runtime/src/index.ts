import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { cachedEmbeddingModel, hasCachedEmbeddingModel, type DownloadableModel } from "./model-cache.js";
import { deferLocalService } from "./deferred-service.js";

type Engine = "openviking" | "wiki";

interface Component {
  schema: 1;
  engine: Engine;
  python: string;
  pythonRuntime?: "shared";
  module: string;
  pythonPath: string;
  model?: string;
  modelDownload?: DownloadableModel;
  embeddingModule?: string;
  dimension?: number;
}

interface Options {
  baseDir: string;
  componentsDir?: string;
  localEmbedding?: { path: string; dimension: number; revision: string };
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}

const keys = {
  openviking: { url: "AGENTROAM_OPENVIKING_URL", token: "AGENTROAM_OPENVIKING_API_KEY" },
  wiki: { url: "AGENTROAM_WIKI_URL", token: "AGENTROAM_WIKI_API_KEY" },
} as const;

async function localPort(): Promise<number> {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  await new Promise<void>((complete, reject) => socket.close(error => error ? reject(error) : complete()));
  if (!address || typeof address === "string") throw new Error("Unable to allocate a memory service port");
  return address.port;
}

function member(root: string, path: string) {
  if (typeof path !== "string" || !path || isAbsolute(path)) throw new Error("Invalid component path");
  const result = resolve(root, path);
  const rel = relative(root, result);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("Path escapes memory component");
  return result;
}

async function health(engine: Engine, endpoint: string, token?: string, writes = false): Promise<boolean> {
  try {
    const wikiProbe = writes ? `/v1/agentroam/memory/documents?prefix=global/${"0".repeat(64)}`
      : "/v1/search?q=agentroam-health&limit=1";
    const route = engine === "openviking" ? "/health" : wikiProbe;
    const url = new URL(endpoint.replace(/\/$/, "") + route);
    const headers: Record<string, string> = token
      ? engine === "openviking" ? { "X-API-Key": token } : { Authorization: `Bearer ${token}` }
      : {};
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(1000), redirect: "error" });
    if (!response.ok) return false;
    const output = await response.json() as { status?: string; healthy?: boolean; candidates?: unknown[]; paths?: unknown[] };
    return engine === "openviking" ? output.status === "ok" && typeof output.healthy === "boolean" && output.healthy
      : Array.isArray(writes ? output.paths : output.candidates);
  } catch { return false; }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const ended = once(child, "exit").catch(() => undefined);
  child.kill("SIGTERM");
  const responded = await Promise.race([ended.then(() => true), delay(2500, false, { ref: false })]);
  if (!responded) child.kill("SIGKILL");
}

export async function startMemoryRuntime(options: Options) {
  const env = options.env ?? process.env;
  const required = env.AGENTROAM_MEMORY_ENGINE?.trim();
  const stdio = env.AGENTROAM_MEMORY_DEBUG === "1" ? ["ignore", "inherit", "inherit"] as ["ignore", "inherit", "inherit"] : "ignore";
  const children = new Map<string, ChildProcess>();
  const statuses: Record<Engine, string> = { openviking: "unavailable", wiki: "unavailable" };
  let closing = false;
  let openVikingBundled = false;
  const shutdown = new AbortController();
  let deferred: Awaited<ReturnType<typeof deferLocalService>> | undefined;
  let embeddingProxy: Awaited<ReturnType<typeof deferLocalService>> | undefined;
  let sharedStartup: Promise<string> | undefined;
  let sharedChild: ChildProcess | undefined;
  type Embedding = { url: string; key: string; model: string; revision: string; dimension: number };
  const localToken = randomBytes(32).toString("hex");
  const modelDirectory = join(options.baseDir, ".agent-data", "memory", "openviking", "models");

  const externalUrl = env.AGENTROAM_OPENVIKING_EMBEDDING_URL?.trim();
  let shared: Embedding | undefined = externalUrl ? {
    url: externalUrl, key: env.AGENTROAM_OPENVIKING_EMBEDDING_KEY || "local",
    model: env.AGENTROAM_OPENVIKING_EMBEDDING_MODEL || "embedding",
    revision: externalUrl, dimension: Number(env.AGENTROAM_OPENVIKING_EMBEDDING_DIMENSION || 768),
  } : undefined;
  let sharedComponent: { root: string; spec: Component } | undefined;
  if (!shared && options.componentsDir && required !== "keyword") {
    // Prefer the common component. Older packages kept the same inference files under OpenViking.
    for (const folder of ["embedding", "openviking"]) {
      const root = join(options.componentsDir, folder);
      const spec = await readFile(join(root, "component.json"), "utf8")
        .then(raw => JSON.parse(raw) as Component).catch(() => undefined);
      if (spec?.schema !== 1 || !spec.embeddingModule || (!spec.model && !spec.modelDownload)) continue;
      sharedComponent = { root, spec };
      break;
    }
  }
  const prepareSharedEmbedding = (): Promise<string> => {
    if (sharedStartup) return sharedStartup;
    const component = sharedComponent;
    if (!component) throw new Error("Local embedding component is unavailable");
    const { root, spec } = component;
    sharedStartup = (async () => {
      const path = member(root, spec.embeddingModule!);
      const model = options.localEmbedding?.path ?? (spec.modelDownload
        ? await cachedEmbeddingModel(spec.modelDownload, modelDirectory,
          env.AGENTROAM_OPENVIKING_EMBEDDING_MODEL_PATH?.trim(), shutdown.signal)
        : member(root, spec.model!));
      await Promise.all([access(path), access(model)]);
      const port = await localPort();
      shutdown.signal.throwIfAborted();
      sharedChild = spawn(process.execPath, [path, model, String(port)], {
        env: { ...env, AGENTROAM_EMBEDDING_TOKEN: localToken }, stdio, windowsHide: true,
      });
      const child = sharedChild;
      child.on("error", () => {});
      child.once("exit", () => { if (child === sharedChild) sharedStartup = undefined; });
      const url = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 40_000;
      while (!closing && Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        try {
          const response = await fetch(url + "/health", {
            headers: { Authorization: `Bearer ${localToken}` }, signal: AbortSignal.timeout(400),
          });
          if (response.ok) return url;
        } catch {}
        await delay(150);
      }
      await stop(child);
      throw new Error("Local embedding process did not become ready");
    })().catch(error => { sharedStartup = undefined; throw error; });
    return sharedStartup;
  };

  const enableLocalEmbedding = async () => {
    if (shared || !sharedComponent) return;
    const { spec } = sharedComponent;
    embeddingProxy = await deferLocalService(localToken, prepareSharedEmbedding, { embedding: true, warn: options.warn });
    shared = { url: embeddingProxy.endpoint + "/v1", key: localToken, model: "embedding",
      revision: options.localEmbedding?.revision ?? spec.modelDownload?.sha256 ?? spec.model!,
      dimension: options.localEmbedding?.dimension ?? spec.dimension ?? 768 };
  };

  const publish = (engine: Engine, endpoint: string, token: string, workspace: string) => {
    env[keys[engine].url] = endpoint;
    env[keys[engine].token] = token;
    if (engine === "openviking") {
      env.AGENTROAM_OPENVIKING_SCOPED = "1";
      env.AGENTROAM_OPENVIKING_INSTANCE = env.AGENTROAM_OPENVIKING_ROOT?.trim() ? resolve(env.AGENTROAM_OPENVIKING_ROOT) : workspace;
      if (!env.AGENTROAM_OPENVIKING_VLM_URL || !env.AGENTROAM_OPENVIKING_VLM_MODEL) env.AGENTROAM_OPENVIKING_AUTO_EXTRACT = "0";
      else env.AGENTROAM_OPENVIKING_AUTO_EXTRACT ??= "1";
    }
    if (engine === "wiki") env.AGENTROAM_WIKI_INSTANCE = resolve(env.AGENTROAM_WIKI_VAULT || join(workspace, "vault"));
    statuses[engine] = "bundled";
  };

  const prepareComponent = async (engine: Engine, root: string, spec: Component, lazyToken?: string) => {
    if (spec.schema !== 1 || spec.engine !== engine
      || spec.module !== (engine === "openviking" ? "openviking.server.agentroam_bootstrap" : "obsidian_wiki.agentroam_service")) {
      throw new Error("Invalid memory component manifest");
    }
    const pythonRoot = spec.pythonRuntime === "shared" ? join(dirname(root), "python") : root;
    const python = member(pythonRoot, spec.python);
    const pythonPath = member(root, spec.pythonPath);
    await Promise.all([access(python), access(pythonPath)]);
    const workspace = join(options.baseDir, ".agent-data", "memory", engine);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const port = await localPort();
    const token = lazyToken ?? randomBytes(32).toString("hex");
    const args = ["-m", spec.module];
    const config = join(workspace, "ov.conf");
    const procEnv: NodeJS.ProcessEnv = { ...env, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: pythonPath };
    delete procEnv.PYTHONHOME;
    if (engine === "wiki") {
      Object.assign(procEnv, {
        WIKI_API_KEY: token, WIKI_PORT: String(port), OBSIDIAN_VAULT_PATH: env.AGENTROAM_WIKI_VAULT || join(workspace, "vault"),
        ...(shared && { WIKI_EMBEDDING_URL: shared.url, WIKI_EMBEDDING_KEY: shared.key,
          WIKI_EMBEDDING_MODEL: shared.model, WIKI_EMBEDDING_REVISION: shared.revision,
          WIKI_EMBEDDING_DIMENSION: String(shared.dimension), WIKI_EMBEDDING_CACHE: join(workspace, "vectors.sqlite3") }),
      });
    } else {
      // Keep OpenViking indexing behind model readiness. Wiki can fall back to its graph while it loads.
      const source = sharedComponent && !externalUrl
        ? { ...shared!, url: (await prepareSharedEmbedding()) + "/v1" }
        : shared;
      const model = !source && spec.model ? member(root, spec.model) : undefined;
      if (!source && !model) throw new Error("OpenViking component has no embedding model");
      const embedding = source
        ? { provider: "openai", api_base: source.url, api_key: "${AGENTROAM_OV_EMBED_KEY}", model: source.model,
          dimension: source.dimension, input: "text", encoding_format: "float" }
        : { provider: "local", model: "bge-small-zh-v1.5-f16", model_path: model, dimension: 512, input: "text" };
      if (model) await access(model);
      const vlmUrl = env.AGENTROAM_OPENVIKING_VLM_URL;
      const vlmModel = env.AGENTROAM_OPENVIKING_VLM_MODEL;
      const hasExtractionModel = Boolean(vlmUrl && vlmModel);
      // OpenViking validates a Cluster VLM in trusted mode even for vector-only workspaces.
      // Without a configured model, use a local unavailable endpoint and disable extraction.
      const vlm = hasExtractionModel
        ? { provider: "openai", api_base: vlmUrl, model: vlmModel, api_key: "${AGENTROAM_OV_VLM_KEY}", timeout: 90 }
        : { provider: "openai", api_base: `http://127.0.0.1:${port}/agentroam-extraction-disabled`,
          model: "extraction-disabled", api_key: "local", timeout: 2, max_retries: 0 };
      Object.assign(procEnv, { AGENTROAM_OV_ROOT_KEY: token,
        AGENTROAM_OV_EMBED_KEY: source?.key || "local",
        AGENTROAM_OV_VLM_KEY: env.AGENTROAM_OPENVIKING_VLM_KEY || "local" });
      await writeFile(config, JSON.stringify({
        server: { host: "127.0.0.1", port, auth_mode: "trusted", root_api_key: "$" + "{AGENTROAM_OV_ROOT_KEY}" },
        storage: { workspace: env.AGENTROAM_OPENVIKING_ROOT?.trim() ? resolve(env.AGENTROAM_OPENVIKING_ROOT) : join(workspace, "data") },
        embedding: { dense: embedding },
        vlm,
        memory: { extraction_enabled: hasExtractionModel && env.AGENTROAM_MEMORY_AUTO_EXTRACT !== "0" && env.AGENTROAM_OPENVIKING_AUTO_EXTRACT !== "0", session_auto_commit: { enabled: false } },
      }, null, 2), { mode: 0o600 });
      args.push("--config", config, "--port", String(port));
    }
    const endpoint = `http://127.0.0.1:${port}`;
    const start = () => {
      const child = spawn(python, args, { cwd: workspace, env: procEnv, stdio, windowsHide: true });
      child.on("error", () => { if (!closing) options.warn?.(`${engine} process failed to start`); });
      children.set(engine, child);
      return child;
    };
    shutdown.signal.throwIfAborted();
    let child = start();
    const deadline = Date.now() + 45_000;
    while (!closing && Date.now() < deadline) {
      if (await health(engine, endpoint, token, true)) {
        if (!lazyToken) publish(engine, endpoint, token, workspace);
        let failures = 0;
        const watch = () => child.once("exit", () => {
          if (closing || ++failures > 2) return;
          void delay(500 * failures, undefined, { ref: false }).then(() => {
            if (!closing) { child = start(); watch(); }
          });
        });
        watch();
        return endpoint;
      }
      if (child.exitCode !== null) break;
      await delay(200);
    }
    await stop(child);
    throw new Error("Memory component did not pass its readiness check");
  };

  for (const engine of ["openviking", "wiki"] as const) {
    const endpoint = env[keys[engine].url]?.trim();
    const useBundle = required === engine || (!required && engine === "openviking");
    if (endpoint) {
      if (await health(engine, endpoint, env[keys[engine].token], useBundle)) { statuses[engine] = "external"; continue; }
      if (!useBundle || !options.componentsDir) {
        options.warn?.(`Configured ${engine} service is unavailable`);
        delete env[keys[engine].url];
        delete env[keys[engine].token];
        continue;
      }
    }
    if (!useBundle || !options.componentsDir) continue;
    const root = join(options.componentsDir, engine);
    try {
      const spec = JSON.parse(await readFile(join(root, "component.json"), "utf8")) as Component;
      if (engine === "openviking") openVikingBundled = true;
      await enableLocalEmbedding();
      const lazyModel = sharedComponent?.spec.modelDownload;
      if (engine === "openviking" && lazyModel && !externalUrl) {
        const token = randomBytes(32).toString("hex");
        deferred = await deferLocalService(token, () => prepareComponent(engine, root, spec, token), { warn: options.warn });
        const workspace = join(options.baseDir, ".agent-data", "memory", engine);
        publish(engine, deferred.endpoint, token, workspace);
        if (env.AGENTROAM_OPENVIKING_EMBEDDING_MODEL_PATH || hasCachedEmbeddingModel(lazyModel, modelDirectory)) deferred.warm();
      } else await prepareComponent(engine, root, spec);
    } catch (error) {
      options.warn?.(`Bundled ${engine} is unavailable${env.AGENTROAM_MEMORY_DEBUG === "1" && error instanceof Error ? `: ${error.message}` : ""}`);
      delete env[keys[engine].url];
      delete env[keys[engine].token];
    }
  }
  if (!required) env.AGENTROAM_MEMORY_ENGINE = env.AGENTROAM_OPENVIKING_URL || openVikingBundled ? "openviking" : "keyword";
  return {
    statuses,
    embeddingModelName: externalUrl ? shared?.model : shared
      ? options.localEmbedding ? basename(options.localEmbedding.path)
        : sharedComponent?.spec.modelDownload?.file ?? sharedComponent?.spec.model
      : undefined,
    close: async () => {
      closing = true;
      shutdown.abort();
      await deferred?.close();
      await Promise.all([...children.values()].map(stop));
      await embeddingProxy?.close();
      if (sharedChild) await stop(sharedChild);
    },
  };
}
