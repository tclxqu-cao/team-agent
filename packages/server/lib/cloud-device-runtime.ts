import { cloudAuthService } from "./cloud-auth-service";
import { cloudDeviceRelayOrigin, createCloudNodeDirectory } from "./cloud-node-directory.mjs";
import { getServerBaseDir } from "./server-data-dir";

export const cloudModeEnabled = () => ["1", "true", "yes"].includes(String(process.env.AGENTROAM_CLOUD_MODE || "").toLowerCase());

export interface CloudNodeCatalog {
  agents: string[];
  projects: { id: string; name: string; agentType?: string }[];
  sessions: { id: string; projectId: string; title: string; agentType: string; status: string; updated: string }[];
}

export function accountCloudDevices(userId: string) {
  const directory = createCloudNodeDirectory(getServerBaseDir());
  return cloudAuthService.listDevices(userId).filter(device => !device.revokedAt).map(device => {
    const route = directory.read(userId, device.id);
    const origin = cloudDeviceRelayOrigin(device.id, route?.origin);
    return {
      id: device.id, name: device.name, origin,
      online: Boolean(origin && Date.now() - Date.parse(device.lastSeenAt) < 45_000),
      catalog: (route?.catalog ?? null) as CloudNodeCatalog | null,
    };
  });
}

export async function callCloudDevice<T>(userId: string, deviceId: string, command: object, signal?: AbortSignal): Promise<T> {
  const device = accountCloudDevices(userId).find(candidate => candidate.id === deviceId);
  if (!device) throw new Error("电脑不存在或已撤销授权");
  if (!device.online || !device.origin) throw new Error("目标电脑离线或尚未连接中继");
  const directory = createCloudNodeDirectory(getServerBaseDir());
  const grant = directory.issue(userId, deviceId, command);
  const timeout = AbortSignal.timeout(60_000);
  try {
    const response = await fetch(new URL("/api/cloud-node/action", device.origin), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant }),
      redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const reply = await response.json().catch(() => null);
    if (!response.ok || !reply || !("result" in reply)) {
      throw Object.assign(new Error(reply?.error?.message ?? "目标电脑暂时不可访问"), {
        code: reply?.error?.code, recovery: reply?.error?.recovery,
      });
    }
    return reply.result as T;
  } finally {
    directory.discard(grant);
  }
}
