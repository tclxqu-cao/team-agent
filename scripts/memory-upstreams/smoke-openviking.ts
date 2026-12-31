import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { extractThenDelete, MemoryService, type ExtractionReceipt } from "../../packages/capabilities/memory/domain/src/index.ts";
import { MemoryHttp, OpenVikingMemory, OpenVikingTemporaryExtraction, scopedOpenVikingHttp } from "../../packages/capabilities/memory/providers/src/index.ts";

const endpoint = process.env.AGENTROAM_OPENVIKING_URL;
if (!endpoint) throw new Error("Set AGENTROAM_OPENVIKING_URL to an isolated smoke-test instance");
const key = process.env.AGENTROAM_OPENVIKING_API_KEY;
const http = new MemoryHttp(endpoint, key ? { "X-API-Key": key } : {});

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const smokeId = randomUUID();
const scope = { scope: "project", scopeId: `openviking-smoke-${smokeId}` } as const;
const alternate = { ...scope, scopeId: scope.scopeId + "-other" };
const ovUrl = endpoint;
const documents = new OpenVikingMemory(scopedOpenVikingHttp(ovUrl, key || ""), scope => scopedOpenVikingHttp(ovUrl, key || "", scope));
const name = "mobile-review";
const content = "手机界面修改完毕后，验收报告需要附真实设备截图。";
await documents.set({ ...scope, name, description: "手机界面验收要求", type: "project", content });
check((await documents.get(name, { scopes: [scope] }))?.content === content, "Initial managed read failed");
const found = await documents.search("移动端视觉改版交付时应提供什么图片证据", { scopes: [scope] });
check(found.some(hit => hit.entry.content.includes("真实设备截图")), "Semantic recall found no managed memory");
check((await documents.search("验收报告需要附真实设备截图", { scopes: [alternate] })).length === 0, "Other project saw the memory");
await documents.set({ ...scope, name, description: "手机界面验收要求", type: "project", content: content + "另外附版本号。" });
check((await documents.get(name, { scopes: [scope] }))?.content.endsWith("另外附版本号。"), "Managed memory update failed");
await documents.delete(name, { scopes: [scope] });
check(await documents.get(name, { scopes: [scope] }) === null, "Managed memory was not deleted");
console.log("PASS managed write, semantic recall, project isolation, update and delete");

const sessionId = `memory-smoke-${smokeId}`;
const engine = new OpenVikingTemporaryExtraction(http);
const initial: ExtractionReceipt = { sessionId, stage: "created" };
const marker = `Glacier Fern ${smokeId.slice(0, 8)}`;
const messages = [
  { role: "user" as const, content: `In this synthetic integration test, remember my ongoing preference: every mobile review should contain a screenshot and the footer phrase "${marker}". This is my standing preference for future review reports.` },
  { role: "assistant" as const, content: `For future mobile reviews, I will include a screenshot and use the "${marker}" footer.` },
  { role: "user" as const, content: `Yes. Use that format for all my mobile reviews going forward.` },
];
const storage = process.env.AGENTROAM_OPENVIKING_SMOKE_WORKSPACE;
const localPaths = () => storage && existsSync(join(storage, "viking")) ? readdirSync(join(storage, "viking"), { recursive: true }).map(String) : [];
let latest: ExtractionReceipt = initial;
await extractThenDelete(engine, initial, messages, async receipt => {
  latest = receipt;
  console.log("Extraction checkpoint:", receipt.stage);
  if (storage && receipt.stage === "deleting") {
    const files = localPaths().filter(path => path.split(/[\\/]/).includes(sessionId));
    check(files.some(path => path.includes("archive_") && path.endsWith("messages.jsonl")), "Archived raw messages were never written");
    check(files.some(path => path.endsWith("memory_diff.json")), "Extraction result diff was not written");
  }
});
check((latest as ExtractionReceipt).stage === "complete", "Temporary extraction did not complete");
check(!localPaths().some(path => path.split(/[\\/]/).includes(sessionId)), "Temporary session files remain");
const service = new MemoryService({ primary: "openviking", recall: [] }, { openviking: documents });
const memories = await service.search("Which phrase and evidence should I put in every mobile review report?", {
  scopes: [{ scope: "global", scopeId: "" }],
});
check(memories.some(({ entry }) => entry.content.includes(marker)), "No extracted preference survived session cleanup");
const projectOnly = await service.search(marker, { scopes: [scope] });
check(!projectOnly.some(({ entry }) => entry.content.includes(marker)), "Global preference leaked into a project-only query");
console.log("PASS full dialogue extraction, archive deletion and post-cleanup recall through MemoryService");
