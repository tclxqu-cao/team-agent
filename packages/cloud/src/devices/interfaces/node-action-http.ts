import { timingSafeEqual } from "node:crypto";
import { isCloudNodeGrant } from "../domain/relay-address.mjs";
import type { CloudNodeCatalog } from "../domain/node-catalog";
import type { readCloudNodeAccount } from "../infrastructure/node-heartbeat.mjs";

export function createCloudNodeActionHttp({
  loadAccount, getBrowserStore, deviceCookie, loadCloudNodeCatalog, executeCloudNodeCommand,
}: {
  loadAccount: () => ReturnType<typeof readCloudNodeAccount>;
  getBrowserStore: () => {
    isLocked: () => boolean;
    issueCloudBrowser: (accountId: string, nodeId: string, sessionId: string) => { token: string };
  };
  deviceCookie: string;
  loadCloudNodeCatalog: () => Promise<CloudNodeCatalog>;
  executeCloudNodeCommand: (command: unknown) => Promise<unknown>;
}) {
  async function GET(request: Request) {
    const expected = process.env.AGENTROAM_LOCAL_SERVICE_TOKEN ?? "";
    const received = request.headers.get("x-agentroam-desktop-token") ?? "";
    if (!expected || Buffer.byteLength(expected) !== Buffer.byteLength(received)
        || !timingSafeEqual(Buffer.from(expected), Buffer.from(received))) return Response.json({}, { status: 403 });
    return Response.json(await loadCloudNodeCatalog());
  }

  async function POST(request: Request) {
    if (process.env.AGENTROAM_CLOUD_MODE === "1") return Response.json({}, { status: 404 });
    if (Number(request.headers.get("content-length")) > 200) return Response.json({}, { status: 413 });
    const reader = request.body?.getReader();
    if (!reader) return Response.json({}, { status: 400 });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > 200) {
          await reader.cancel();
          return Response.json({}, { status: 413 });
        }
        chunks.push(item.value);
      }
    } catch { return Response.json({}, { status: 400 }); }
    const text = Buffer.concat(chunks).toString("utf8");
    let grant: unknown;
    try { grant = JSON.parse(text).grant; } catch { return Response.json({}, { status: 400 }); }
    if (!isCloudNodeGrant(grant)) return Response.json({}, { status: 404 });
    const account = await loadAccount();
    if (!account) return Response.json({}, { status: 404 });
    try {
      const response = await fetch(new URL("/api/cloud-auth/devices/self/claim", account.serverUrl), {
        method: "POST",
        headers: { authorization: "Bearer " + account.token, "content-type": "application/json" },
        body: JSON.stringify({ grant }),
        redirect: "error",
        signal: AbortSignal.timeout(6_000),
      });
      if (!response.ok) return Response.json({}, { status: 404 });
      const claim = await response.json();
      if (claim.deviceId !== account.nodeId || claim.accountId !== account.accountId) return Response.json({}, { status: 404 });
      const browserStore = getBrowserStore();
      if (browserStore.isLocked()) return Response.json({ error: { message: "目标电脑已关闭远程访问" } }, { status: 403 });
      if (claim.command?.action === "browser" && typeof claim.command.sessionId === "string") {
        const opened = browserStore.issueCloudBrowser(account.accountId, account.nodeId, claim.command.sessionId);
        return Response.json({ result: { browser: true, session: claim.command.session } }, {
          headers: { "cache-control": "no-store",
            "set-cookie": `${deviceCookie}=${opened.token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=900` },
        });
      }
      return Response.json({ result: await executeCloudNodeCommand(claim.command) });
    } catch (error) {
      const cause = error as { message?: string; code?: string; recovery?: string };
      return Response.json({ error: { message: cause.message || "设备执行失败", code: cause.code, recovery: cause.recovery } }, { status: 409 });
    }
  }

  return { GET, POST };
}
