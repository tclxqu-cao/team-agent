import { cloudDeviceRelayOrigin } from "./cloud-node-directory.mjs";

export function readAccountDevices(auth, directory, userId) {
  return auth.listDevices(userId).filter(device => !device.revokedAt).map(device => {
    const route = directory.read(userId, device.id);
    const origin = cloudDeviceRelayOrigin(device.id, route?.origin);
    return {
      id: device.id, name: device.name, origin,
      online: Boolean(origin && Date.now() - Date.parse(device.lastSeenAt) < 45_000),
      catalog: route?.catalog ?? null,
    };
  });
}

export async function invokeAccountDevice(auth, directory, userId, deviceId, command, signal) {
  const device = readAccountDevices(auth, directory, userId).find(candidate => candidate.id === deviceId);
  if (!device) throw new Error("电脑不存在或已撤销授权");
  if (!device.online || !device.origin) throw new Error("目标电脑离线或尚未连接中继");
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
    return reply.result;
  } finally {
    directory.discard(grant);
  }
}
