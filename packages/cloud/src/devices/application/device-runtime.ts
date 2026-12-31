import type { WebAuthService } from "@agent/core";
import { readAccountDevices, invokeAccountDevice } from "./device-router.mjs";
import type { CloudDeviceDirectory, CloudNode } from "../domain/node-catalog";

export const cloudModeEnabled = () => ["1", "true", "yes"].includes(String(process.env.AGENTROAM_CLOUD_MODE || "").toLowerCase());

export function createCloudDeviceRuntime({
  auth, getDirectory, requestWorkspaceDevices,
}: {
  auth: Pick<WebAuthService, "listDevices">;
  getDirectory: () => CloudDeviceDirectory;
  requestWorkspaceDevices: <T>(socketPath: string, action: "/devices" | "/call", body?: object, signal?: AbortSignal) => Promise<T>;
}) {
  function accountCloudDevices(userId: string): CloudNode[] {
    return readAccountDevices(auth, getDirectory(), userId);
  }

  async function workspaceCloudDevices(userId: string): Promise<CloudNode[]> {
    const socket = process.env.AGENTROAM_CLOUD_DEVICE_SOCKET;
    if (!socket) return accountCloudDevices(userId);
    if (userId !== process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT) throw new Error("账号工作区不匹配");
    return requestWorkspaceDevices(socket, "/devices");
  }

  async function callCloudDevice<T>(userId: string, deviceId: string, command: object, signal?: AbortSignal): Promise<T> {
    const socket = process.env.AGENTROAM_CLOUD_DEVICE_SOCKET;
    if (socket) {
      if (userId !== process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT) throw new Error("账号工作区不匹配");
      return requestWorkspaceDevices(socket, "/call", { deviceId, command }, signal);
    }
    return invokeAccountDevice(auth, getDirectory(), userId, deviceId, command, signal);
  }

  return { accountCloudDevices, workspaceCloudDevices, callCloudDevice };
}
