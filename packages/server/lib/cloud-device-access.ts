import { accountCloudDevices } from "./cloud-device-runtime";
import { cloudAuthService } from "./cloud-auth-service";
import { createHash, timingSafeEqual } from "node:crypto";

export interface CloudDeviceSummary {
  id: string;
  nodeId: string;
  name: string;
  platform: string;
  capabilities: string[];
  createdAt: string;
  lastSeenAt: string;
  online: boolean;
  revokedAt: string | null;
}

export function cloudAccountUserId(request: Request): string | null {
  const internalToken = process.env.AGENT_CLOUD_INTERNAL_TOKEN?.trim();
  const suppliedToken = request.headers.get("x-agentroam-cloud-gateway") || "";
  if (!internalToken || !safeEqual(internalToken, suppliedToken)) return null;
  if (request.headers.get("x-agentroam-auth-kind") !== "account") return null;
  const userId = request.headers.get("x-agentroam-user-id")?.trim();
  return userId || null;
}

function safeEqual(expected: string, supplied: string): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(supplied).digest();
  return timingSafeEqual(a, b);
}

export function cloudDeviceSummary(device: {
  id: string;
  name: string;
  platform: string;
  capabilities: string[];
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}, now = Date.now()): CloudDeviceSummary {
  return {
    id: device.id,
    nodeId: device.id,
    name: device.name,
    platform: device.platform,
    capabilities: device.capabilities,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    online: !device.revokedAt && now - Date.parse(device.lastSeenAt) < 45_000,
    revokedAt: device.revokedAt,
  };
}

export function listCloudDevicesForRequest(request: Request): CloudDeviceSummary[] | null {
  const userId = cloudAccountUserId(request);
  if (!userId) return null;
  const routes = new Map(accountCloudDevices(userId).map(device => [device.id, device]));
  return cloudAuthService.listDevices(userId)
    .filter(device => device.revokedAt === null)
    .map(device => {
      const route = routes.get(device.id);
      return { ...cloudDeviceSummary(device), online: route?.online ?? false };
    });
}
