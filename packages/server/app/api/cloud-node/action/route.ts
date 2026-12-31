import { createCloudNodeActionHttp, readCloudNodeAccount, resolveCloudNodeDataDir } from "@agent/cloud";
import { executeCloudNodeCommand, loadCloudNodeCatalog } from "../../../../lib/cloud-node-operations";
import { DevicePairingStore } from "../../../../lib/pairing/device-pairing-store.mjs";
import { DEVICE_COOKIE } from "../../../../lib/pairing/device-pairing-gateway.mjs";
import { getServerBaseDir } from "../../../../lib/host/server-data-dir";

export const dynamic = "force-dynamic";
let browserStore: DevicePairingStore | undefined;

export const { GET, POST } = createCloudNodeActionHttp({
  loadAccount: () => readCloudNodeAccount(resolveCloudNodeDataDir(getServerBaseDir())),
  getBrowserStore: () => browserStore ??= new DevicePairingStore(getServerBaseDir()),
  deviceCookie: DEVICE_COOKIE,
  executeCloudNodeCommand,
  loadCloudNodeCatalog,
});
