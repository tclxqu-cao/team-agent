import type { EventEmitter } from "node:events";
import { sharedCron } from "../../../lib/calendar/shared-cron";
import { businessCatalog } from "../../../lib/settings/business-catalog";
import { getServerBaseDir } from "../../../lib/host/server-data-dir";
import { saveMemoryEngine } from "../../../lib/memory/engine-settings";
import { checkSharedWrite } from "../../../lib/settings/shared-write-request";

export const dynamic = "force-dynamic";

const gatewayEvents: EventEmitter = process;
let savingEngine = false;

async function saveEngineAndRestart(engine: unknown, paths: unknown) {
  if (!process.connected || process.env.AGENTROAM_GATEWAY_SUPERVISED !== "1") {
    return Response.json({ error: "当前网关由外部进程管理，无法自动重启" }, { status: 409 });
  }
  if (savingEngine) return Response.json({ error: "网关正在更换记忆引擎" }, { status: 409 });

  savingEngine = true;
  let restartPending = false;
  try {
    const settings = await saveMemoryEngine(getServerBaseDir(), engine, paths);
    restartPending = settings.restartRequired;
    if (restartPending) {
      // Give the save acknowledgement time to leave the gateway before it closes connections.
      setTimeout(() => gatewayEvents.emit("agentroam:restart-gateway"), 300).unref();
    }
    return Response.json(settings, { headers: { "cache-control": "no-store" } });
  } finally {
    if (!restartPending) savingEngine = false;
  }
}
export async function POST(request: Request) {
  const rejected = checkSharedWrite(request); if (rejected) return rejected;
  try {
    const { method, args } = await request.json();
    if (typeof method !== "string" || !Array.isArray(args) || args.length > 10) return Response.json({ error: "Invalid operation" }, { status: 400 });
    if (method === "saveMemoryEngine") return await saveEngineAndRestart(args[0], args[1]);
    return Response.json(method.startsWith("cron") ? sharedCron().call(method, args) : await businessCatalog().call(method, args), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Operation failed" }, { status: 400 });
  }
}
