import { createCloudDeviceRuntime, createCloudNodeDirectory, requestWorkspaceDevices } from "@agent/cloud";
import { cloudAuthService } from "./cloud-auth-service";
import { getServerBaseDir } from "./host/server-data-dir";

export { cloudModeEnabled } from "@agent/cloud";
export type { CloudNodeCatalog } from "@agent/cloud";

export const { accountCloudDevices, workspaceCloudDevices, callCloudDevice } = createCloudDeviceRuntime({
  auth: cloudAuthService,
  getDirectory: () => createCloudNodeDirectory(getServerBaseDir()),
  requestWorkspaceDevices,
});
