import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startMemoryRuntime } from "../../packages/capabilities/memory/runtime/src/index.ts";
import { configuredMemoryService, configuredExtractionQueue, DocumentMemory } from "../../packages/capabilities/memory/providers/src/index.ts";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const componentsDir = process.env.AGENTROAM_MEMORY_COMPONENTS;
check(componentsDir, "Set AGENTROAM_MEMORY_COMPONENTS to the staged independent components");
for (const path of ["openviking/bin", "openviking/web_studio", "openviking/service/mcp", "mcp", "litellm"]) {
  await assert.rejects(access(join(componentsDir, "openviking", "packages", path)), {
    code: "ENOENT",
  }, `Unexpected bundled OpenViking module: ${path}`);
}
const baseDir = await mkdtemp(join(tmpdir(), "agentroam-memory-managed-"));
console.log("Isolated workspace:", baseDir);
const env: NodeJS.ProcessEnv = { ...process.env };
delete env.AGENTROAM_OPENVIKING_URL;
delete env.AGENTROAM_WIKI_URL;
delete env.AGENTROAM_MEMORY_ENGINE;
const warn = (message: string) => console.warn(message);
const keyword = new DocumentMemory({
  async read() { return null; }, async write() { throw new Error("Unexpected keyword write"); },
  async remove() {}, async list() { return []; },
});
const runtime = await startMemoryRuntime({ baseDir, componentsDir, env, warn });
try {
  check(runtime.statuses.openviking === "bundled" && env.AGENTROAM_MEMORY_ENGINE === "openviking", "Bundled OpenViking did not become the default");
  console.log("PASS bundled OpenViking started as default");
  const reusedEnv = { ...env };
  const reused = await startMemoryRuntime({ baseDir, componentsDir, env: reusedEnv, warn });
  check(reused.statuses.openviking === "external" && reusedEnv.AGENTROAM_OPENVIKING_URL === env.AGENTROAM_OPENVIKING_URL, "Healthy service was duplicated");
  await reused.close();
  console.log("PASS reused running OpenViking without taking ownership");

  const service = configuredMemoryService(keyword, env);
  const scope = { scope: "project", scopeId: "/memory-integration/mobile" } as const;
  const endpoint = env.AGENTROAM_OPENVIKING_URL!;
  const modelStatus = async () => (await fetch(endpoint + "/health")).json() as Promise<{ modelReady?: boolean }>;
  if ((await modelStatus()).modelReady === false) {
    const deadline = Date.now() + 16 * 60_000;
    while (!(await modelStatus()).modelReady && Date.now() < deadline) {
      await service.search("移动端验收", { scopes: [scope] });
      await delay(2000);
    }
    check((await modelStatus()).modelReady, "On-demand embedding model did not become ready");
    console.log("PASS first memory query prepared the local embedding model");
  }
  const other = { ...scope, scopeId: "/memory-integration/other" };
  const name = "ui-review-screenshot";
  await service.set({ ...scope, type: "project", name, description: "手机界面验收", content: "手机界面修改完毕后验收报告需要附真实设备截图。" });
  check((await service.search("移动端视觉改版交付时应提供什么图片证据", { scopes: [scope] })).some(hit => hit.entry.name === name), "Managed write was not searchable");
  await service.delete(name, { scopes: [scope] });
  console.log("PASS bundled semantic search, write and forget");

  const marker = "Lantern Harbor " + randomUUID().slice(0, 8);
  const spool = join(baseDir, "smoke-jobs");
  const queue = configuredExtractionQueue(spool, async () => [
    { role: "user", content: `For this project, remember my standing preference. Every mobile review report must include an actual device screenshot and the footer phrase "${marker}". Follow this in all future project reviews.` },
    { role: "assistant", content: `I'll include an actual device screenshot and the "${marker}" footer in each future mobile review for this project.` },
    { role: "user", content: "Yes, keep this choice for future reviews in this project." },
  ], () => console.warn("Extraction queued for retry"), () => service, env);
  check(queue, "Managed OpenViking has no model configured for extraction");
  queue.start();
  try {
    await queue.enqueue({ sessionId: "synthetic-mobile", runId: "turn-1", start: 0, end: 3 }, scope);
    const paths = (await readdir(spool, { recursive: true })).filter((file): file is string => typeof file === "string" && file.endsWith(".json"));
    check(paths.length === 1, "Durable extraction receipt was not written");
    let finished = false;
    for (let retry = 0; retry < 200; retry++) {
      const job = JSON.parse(await readFile(join(spool, paths[0]), "utf8"));
      if (job.receipt.stage === "complete") {
        check(!(await readdir(join(env.AGENTROAM_OPENVIKING_ROOT || join(baseDir, ".agent-data/memory/openviking/data"), "viking"), { recursive: true })).some(file => String(file).split(/[\\/]/).includes(job.receipt.sessionId)), "Raw session files were retained");
        finished = true;
        break;
      }
      await delay(700);
    }
    check(finished, "Asynchronous extraction did not finish");
    const hits = await service.search("Which footer phrase and evidence belong in each mobile review?", { scopes: [scope] });
    const extracted = hits.find(hit => hit.entry.content.includes(marker));
    check(extracted, "Scoped extracted preference is missing");
    const denied = await service.search(marker, { scopes: [other, { scope: "global", scopeId: "" }] });
    check(denied.every(hit => !hit.entry.content.includes(marker)), "Extracted project preference leaked");
    console.log("PASS queued full transcript, deletion after extraction, scoped and isolated recall");
    await service.delete(extracted.entry.name, { scopes: [scope] });
    check(await service.get(extracted.entry.name, { scopes: [scope] }) === null, "Extracted memory was not forgotten");
    console.log("PASS scoped forgetting of automatically extracted memory");
  } finally { queue.stop(); }
} finally { await runtime.close(); }

const wikiEnv = { ...process.env, AGENTROAM_MEMORY_ENGINE: "wiki" };
delete wikiEnv.AGENTROAM_WIKI_URL;
delete wikiEnv.AGENTROAM_OPENVIKING_URL;
const wiki = await startMemoryRuntime({ baseDir, componentsDir, env: wikiEnv, warn });
try {
  check(wiki.statuses.wiki === "bundled", "Bundled Wiki did not start");
  const store = configuredMemoryService(keyword, wikiEnv);
  const scope = { scope: "global", scopeId: "" } as const;
  await store.set({ ...scope, name: "wiki-smoke", description: "Wiki local vault", type: "user", content: "截图确认" });
  check((await store.search("截图确认", { scopes: [scope] }))[0]?.entry.name === "wiki-smoke", "Wiki bundled recall failed");
  console.log("PASS bundled Wiki selection, local vault creation, write and recall");
} finally { await wiki.close(); }
