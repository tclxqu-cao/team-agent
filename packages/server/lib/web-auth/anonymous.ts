import { AsyncLocalStorage } from "node:async_hooks";
import { SQLiteAnonymousWebStore } from "@agent/core";
import { getServerBaseDir } from "../host/server-data-dir";
import { webConsoleStore } from "./http";

export const WEB_ANON_USERNAME = "local";
export const WEB_ANON_DEVICE_ID = "browser";

export interface AnonymousPrincipal {
  userId: string;
  username: string;
  deviceId: string;
}

const anonymousWebStore = new SQLiteAnonymousWebStore(getServerBaseDir());
const cloudAccountContext = new AsyncLocalStorage<string>();
export function currentCloudAccountId(): string | null { return cloudAccountContext.getStore() ?? null; }
export function setCloudAccountOwner(userId: string | null): void {
  if (userId) cloudAccountContext.enterWith(userId);
}
const cloudModeEnabled = () => ["1", "true", "yes"].includes(String(process.env.AGENTROAM_CLOUD_MODE || "").toLowerCase());
/** Legacy shared workspace owner, not an authentication mechanism. The gateway authorizes each device. */
export function anonymousPrincipal(): AnonymousPrincipal {
  const accountId = currentCloudAccountId();
  if (cloudModeEnabled() && accountId) {
    return { userId: accountId, username: accountId, deviceId: WEB_ANON_DEVICE_ID };
  }
  const principal = anonymousWebStore.getOrCreatePrincipal();
  return {
    userId: principal.userId,
    username: WEB_ANON_USERNAME,
    deviceId: WEB_ANON_DEVICE_ID,
  };
}

/** Cloud mode reads the account identity injected by the authenticated gateway.
 * Direct Next access without that gateway must fail closed. */
export function requestPrincipal(request: Request): AnonymousPrincipal {
  if (!cloudModeEnabled()) return anonymousPrincipal();
  const internalToken = process.env.AGENT_CLOUD_INTERNAL_TOKEN?.trim();
  const gatewayToken = request.headers.get("x-agentroam-cloud-gateway")?.trim();
  if ((!internalToken && !gatewayToken) || !internalToken || gatewayToken !== internalToken
      || request.headers.get("x-agentroam-auth-kind") !== "account") {
    throw new Error("Invalid cloud gateway identity");
  }
  const userId = request.headers.get("x-agentroam-user-id")?.trim();
  if (!userId) throw new Error("Cloud account identity required");
  setCloudAccountOwner(userId);
  return anonymousPrincipal();
}

export { webConsoleStore };
