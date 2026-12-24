import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { MemoryService, type MemoryAccess, type MemoryEngine } from "@agent/memory";
import { DocumentMemory } from "./documents.js";
import { MemoryHttp } from "./http.js";
import { OpenVikingMemoryDocuments, scopedOpenVikingHttp } from "./openviking.js";
import { WikiMemoryDocuments } from "./wiki.js";

/** The detached broker and stdio tools can outlive or be launched separately from the gateway. */
export const memoryRuntimeKeys = [
  "AGENTROAM_MEMORY_ENGINE", "AGENTROAM_OPENVIKING_URL", "AGENTROAM_OPENVIKING_API_KEY",
  "AGENTROAM_OPENVIKING_SCOPED", "AGENTROAM_OPENVIKING_AUTO_EXTRACT", "AGENTROAM_OPENVIKING_INSTANCE",
  "AGENTROAM_MEMORY_AUTO_RECALL", "AGENTROAM_MEMORY_AUTO_EXTRACT", "AGENTROAM_OPENVIKING_VLM_URL", "AGENTROAM_OPENVIKING_VLM_MODEL", "AGENTROAM_OPENVIKING_VLM_KEY",
  "AGENTROAM_WIKI_INSTANCE", "AGENTROAM_WIKI_URL", "AGENTROAM_WIKI_API_KEY", "AGENTROAM_WIKI_PROJECT_ROOT", "AGENTROAM_WIKI_PATH_PREFIX",
  "AGENTROAM_WIKI_RETRIEVAL_URL", "AGENTROAM_WIKI_RETRIEVAL_KEY", "AGENTROAM_WIKI_EXPANSION_ENABLED", "AGENTROAM_WIKI_RERANKING_ENABLED",
] as const;

export function memoryRuntimeEnvironment(baseDir: string): NodeJS.ProcessEnv {
  try {
    const config = JSON.parse(readFileSync(join(baseDir, ".agent-data", "memory", "connection.json"), "utf8"));
    if (config.schema === 1 && config.env && typeof config.env === "object") {
      return Object.fromEntries(memoryRuntimeKeys.map(key => [key, typeof config.env[key] === "string" ? config.env[key] : undefined]));
    }
  } catch {}
  return process.env;
}

export function configuredMemoryService(keyword: MemoryAccess, env: NodeJS.ProcessEnv = process.env): MemoryService {
  const providers: Partial<Record<MemoryEngine, MemoryAccess>> = { keyword };
  const openVikingUrl = env.AGENTROAM_OPENVIKING_URL?.trim();
  const wikiUrl = env.AGENTROAM_WIKI_URL?.trim();
  const selected = env.AGENTROAM_MEMORY_ENGINE?.trim() || undefined;
  if (selected !== undefined && selected !== "keyword" && selected !== "openviking" && selected !== "wiki") {
    throw new Error("AGENTROAM_MEMORY_ENGINE must be keyword, openviking, or wiki");
  }
  const primary: MemoryEngine = selected || (openVikingUrl ? "openviking" : "keyword");
  if (primary === "openviking" && openVikingUrl) {
    const key = env.AGENTROAM_OPENVIKING_API_KEY;
    const headers: Record<string, string> = key ? { "X-API-Key": key } : {};
    const scopeHttp = env.AGENTROAM_OPENVIKING_SCOPED === "1" && key
      ? (scope: import("@agent/memory").MemoryScopeRef) => scopedOpenVikingHttp(openVikingUrl, key, scope)
      : undefined;
    const http = scopeHttp && key ? scopedOpenVikingHttp(openVikingUrl, key) : new MemoryHttp(openVikingUrl, headers);
    providers.openviking = new DocumentMemory(new OpenVikingMemoryDocuments(http, undefined, scopeHttp));
  }
  if (primary === "wiki" && wikiUrl) {
    const key = env.AGENTROAM_WIKI_API_KEY;
    const project = env.AGENTROAM_WIKI_PROJECT_ROOT?.trim();
    const prefix = env.AGENTROAM_WIKI_PATH_PREFIX?.trim().replace(/\/+$/, "");
    if ((project || prefix) && (!project || !isAbsolute(project) || !prefix || prefix.includes("\\")
      || prefix.split("/").some(part => !part || part === "." || part === ".."))) {
      throw new Error("Wiki knowledge requires an absolute project root and a safe vault-relative prefix");
    }
    const retrievalUrl = env.AGENTROAM_WIKI_RETRIEVAL_URL;
    const retrieval = retrievalUrl && env.AGENTROAM_WIKI_RETRIEVAL_KEY ? {
      http: new MemoryHttp(retrievalUrl, { Authorization: `Bearer ${env.AGENTROAM_WIKI_RETRIEVAL_KEY}` }),
      expansion: env.AGENTROAM_WIKI_EXPANSION_ENABLED === "1", reranking: env.AGENTROAM_WIKI_RERANKING_ENABLED === "1",
    } : undefined;
    providers.wiki = new DocumentMemory(new WikiMemoryDocuments(
      new MemoryHttp(wikiUrl, key ? { Authorization: `Bearer ${key}` } : {}),
      project && prefix ? { projectRoot: resolve(project), prefix } : undefined,
      retrieval,
    ));
  }
  return new MemoryService({ primary, recall: [] }, providers);
}
