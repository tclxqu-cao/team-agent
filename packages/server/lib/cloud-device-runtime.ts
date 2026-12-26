import { cloudAuthService } from "./cloud-auth-service";
import { createCloudNodeDirectory } from "./cloud-node-directory.mjs";
import { readAccountDevices, invokeAccountDevice } from "./cloud-device-router.mjs";
import { requestWorkspaceDevices } from "./cloud-workspace-device-bridge.mjs";
import { getServerBaseDir } from "./host/server-data-dir";

export const cloudModeEnabled = () => ["1", "true", "yes"].includes(String(process.env.AGENTROAM_CLOUD_MODE || "").toLowerCase());

export interface CloudNodeCatalog {
  agents: string[];
  projects: { id: string; name: string; agentType?: string }[];
  sessions: { id: string; projectId: string; title: string; agentType: string; status: string; updated: string }[];
}

interface CloudNode {
  id: string;
  name: string;
  origin: string | null;
  online: boolean;
  catalog: CloudNodeCatalog | null;
}

export function accountCloudDevices(userId: string): CloudNode[] {
  return readAccountDevices(cloudAuthService, createCloudNodeDirectory(getServerBaseDir()), userId);
}

export async function workspaceCloudDevices(userId: string): Promise<CloudNode[]> {
  const socket = process.env.AGENTROAM_CLOUD_DEVICE_SOCKET;
  if (!socket) return accountCloudDevices(userId);
  if (userId !== process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT) throw new Error("账号工作区不匹配");
  return requestWorkspaceDevices(socket, "/devices");
}

export async function callCloudDevice<T>(userId: string, deviceId: string, command: object, signal?: AbortSignal): Promise<T> {
  const socket = process.env.AGENTROAM_CLOUD_DEVICE_SOCKET;
  if (socket) {
    if (userId !== process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT) throw new Error("账号工作区不匹配");
    return requestWorkspaceDevices(socket, "/call", { deviceId, command }, signal);
  }
  return invokeAccountDevice(cloudAuthService, createCloudNodeDirectory(getServerBaseDir()), userId, deviceId, command, signal);
}
