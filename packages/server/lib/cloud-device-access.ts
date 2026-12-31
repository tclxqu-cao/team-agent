import { createCloudDeviceHttp, createCloudNodeDirectory } from "@agent/cloud";
import { cloudAuthService } from "./cloud-auth-service";
import { accountCloudDevices } from "./cloud-device-runtime";
import { getServerBaseDir } from "./host/server-data-dir";
import { checkSharedWrite } from "./settings/shared-write-request";

export { cloudAccountUserId, cloudDeviceSummary } from "@agent/cloud";
export type { CloudDeviceSummary } from "@agent/cloud";

export const cloudDeviceHttp = createCloudDeviceHttp({
  accountCloudDevices,
  checkSharedWrite,
  issueGrant: (userId, deviceId, command) => createCloudNodeDirectory(getServerBaseDir()).issue(userId, deviceId, command),
  listDevices: userId => cloudAuthService.listDevices(userId),
});
export const { listCloudDevicesForRequest } = cloudDeviceHttp;
