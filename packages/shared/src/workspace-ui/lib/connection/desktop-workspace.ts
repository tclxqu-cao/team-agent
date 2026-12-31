import type { CloudAccountStatus, SharedServiceApi } from "./shared-service";
import type { PairingRoute } from "../../../contracts/tunnel-status";

export interface DesktopWorkspaceScope { accountId: string; target: string }
export const desktopWorkspacePrefix = "/api/desktop/workspace";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function readDesktopWorkspaceScope(search: string): DesktopWorkspaceScope | undefined {
  const query = new URLSearchParams(search);
  const accountId = query.get("workspaceAccount");
  const target = query.get("workspaceDevice");
  if (accountId && uuid.test(accountId) && target && (target === "cloud" || uuid.test(target))) return { accountId, target };
}

export function desktopWorkspacePath(scope: DesktopWorkspaceScope, path: string) {
  return `${desktopWorkspacePrefix}/${scope.accountId}/${scope.target}${path}`;
}

export function localPublicWorkspace(account: CloudAccountStatus | null): DesktopWorkspaceScope | undefined {
  if (!account?.loggedIn || !account.accountId || !account.deviceId) return;
  const local = account.directory?.devices.find(device => device.id === account.deviceId);
  if (local?.online && local.origin) return { accountId: account.accountId, target: account.deviceId };
}

export function isDesktopLocalAddress(origin: string, serviceUrl: string, routes: readonly PairingRoute[]): boolean {
  const candidate = new URL(origin);
  const service = new URL(serviceUrl);
  return candidate.origin === service.origin
    || (candidate.protocol === service.protocol && candidate.port === service.port
      && routes.some(route => route.address === candidate.hostname));
}

export function scopedSharedService(api: SharedServiceApi, scope?: DesktopWorkspaceScope): SharedServiceApi {
  if (!scope) return api;
  return {
    ...api,
    request: (path, method, body) => api.request(desktopWorkspacePath(scope, path), method, body),
    stream: (id, path, lastEventId) => api.stream(id, desktopWorkspacePath(scope, path), lastEventId),
  };
}

export function openDesktopWorkspace(scope?: DesktopWorkspaceScope, sessionId?: string, view?: "remote-desktop"): void {
  const url = new URL(window.location.href);
  url.search = "";
  if (scope) {
    url.searchParams.set("workspaceAccount", scope.accountId);
    url.searchParams.set("workspaceDevice", scope.target);
  }
  if (sessionId) url.searchParams.set("session", sessionId);
  if (view) url.searchParams.set("workspaceView", view);
  // A fresh renderer owns the transport and caches for the selected device.
  if (url.href !== window.location.href) window.location.assign(url.href);
}
