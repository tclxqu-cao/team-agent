import { checkSharedWrite } from "../../../../../lib/settings/shared-write-request";
import { cloudAccountUserId } from "../../../../../lib/cloud-device-access";
import { accountCloudDevices } from "../../../../../lib/cloud-device-runtime";
import { createCloudNodeDirectory } from "../../../../../lib/cloud-node-directory.mjs";
import { getServerBaseDir } from "../../../../../lib/host/server-data-dir";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: { id: string } }) {
  const user = cloudAccountUserId(request);
  const sessionId = request.headers.get("x-agentroam-session-id");
  if (!user || !sessionId) return Response.json({}, { status: 401 });
  const rejected = checkSharedWrite(request);
  if (rejected) return rejected;
  const device = accountCloudDevices(user).find(node => node.id === params.id);
  if (!device) return Response.json({ error: { message: "设备不存在" } }, { status: 404 });
  if (!device.online || !device.origin) return Response.json({ error: { message: "电脑离线或尚未连接中继" } }, { status: 409 });
  const directory = createCloudNodeDirectory(getServerBaseDir());
  const target = new URL("/cloud-console", device.origin);
  const session = new URL(request.url).searchParams.get("session");
  target.hash = new URLSearchParams({
    grant: directory.issue(user, device.id, { action: "browser", sessionId, ...(session && session.length <= 400 ? { session } : {}) }),
  }).toString();
  return Response.json({ url: target.href }, { headers: { "cache-control": "no-store" } });
}
