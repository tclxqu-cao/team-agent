import type { WebAuthService } from "@agent/core";
import type { CloudDeviceDirectory, CloudNode } from "../domain/node-catalog";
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

export function createCloudDeviceHttp({
  accountCloudDevices, checkSharedWrite, issueGrant, listDevices,
}: {
  accountCloudDevices: (userId: string) => CloudNode[];
  checkSharedWrite: (request: Request) => Response | null | undefined;
  issueGrant: CloudDeviceDirectory["issue"];
  listDevices: WebAuthService["listDevices"];
}) {
  function listCloudDevicesForRequest(request: Request): CloudDeviceSummary[] | null {
    const userId = cloudAccountUserId(request);
    if (!userId) return null;
    const routes = new Map(accountCloudDevices(userId).map(device => [device.id, device]));
    return listDevices(userId)
      .filter(device => device.revokedAt === null)
      .map(device => {
        const route = routes.get(device.id);
        return { ...cloudDeviceSummary(device), online: route?.online ?? false };
      });
  }

  async function list(request: Request) {
    const devices = listCloudDevicesForRequest(request);
    if (!devices) {
      return Response.json({ error: { code: "UNAUTHENTICATED", message: "请先登录" } }, { status: 401 });
    }
    return Response.json({ devices });
  }

  async function catalog(request: Request, { params }: { params: { id: string } }) {
    const userId = cloudAccountUserId(request);
    if (!userId) return Response.json({ error: { message: "请先登录" } }, { status: 401 });
    const device = accountCloudDevices(userId).find(candidate => candidate.id === params.id);
    if (!device) return Response.json({ error: { message: "设备不存在" } }, { status: 404 });
    return Response.json({ catalog: device.catalog }, { headers: { "cache-control": "private, no-store" } });
  }

  async function open(request: Request, { params }: { params: { id: string } }) {
    const user = cloudAccountUserId(request);
    const sessionId = request.headers.get("x-agentroam-session-id");
    if (!user || !sessionId) return Response.json({}, { status: 401 });
    const rejected = checkSharedWrite(request);
    if (rejected) return rejected;
    const device = accountCloudDevices(user).find(node => node.id === params.id);
    if (!device) return Response.json({ error: { message: "设备不存在" } }, { status: 404 });
    if (!device.online || !device.origin) return Response.json({ error: { message: "电脑离线或尚未连接中继" } }, { status: 409 });
    const target = new URL("/cloud-console", device.origin);
    const session = new URL(request.url).searchParams.get("session");
    target.hash = new URLSearchParams({
      grant: issueGrant(user, device.id, { action: "browser", sessionId, ...(session && session.length <= 400 ? { session } : {}) }),
    }).toString();
    return Response.json({ url: target.href }, { headers: { "cache-control": "no-store" } });
  }

  return { list, catalog, open, listCloudDevicesForRequest };
}
