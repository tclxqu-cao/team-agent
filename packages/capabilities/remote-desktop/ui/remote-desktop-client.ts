import type { AgentApi, DesktopLiveStatus } from "@agent/shared/contracts/agent-api";

export interface RemoteDesktopStatus {
  platform?: string | null;
  supported: boolean;
  installed: boolean;
  enabled: boolean;
  online: boolean;
  screen: boolean | null;
  accessibility: boolean | null;
  error?: string | null;
  unlock?: "available" | "missing" | "unsupported";
  component?: { path: string; version: string; fingerprint?: string; installed?: boolean; updatePending?: boolean };
}

export type RemoteDesktopAction = "enable" | "disable" | "authorize" | "recheck" | "restart";
export type RemotePermission = "screen" | "accessibility";

export interface RemoteDesktopClient {
  read(): Promise<RemoteDesktopStatus>;
  act(action: RemoteDesktopAction, permission?: RemotePermission): Promise<RemoteDesktopStatus>;
  subscribe?(update: (status: RemoteDesktopStatus) => void): () => void;
}

function fromDesktop(status: DesktopLiveStatus): RemoteDesktopStatus {
  return {
    platform: status.platform, supported: status.supported !== false, installed: status.installed !== false,
    enabled: status.enabled, online: status.sessionOnline, error: status.error,
    screen: status.permissionScreen === "unknown" ? null : status.permissionScreen === "granted",
    accessibility: status.accessibilityTrusted,
  };
}

type DesktopLiveApi = Pick<AgentApi, "desktopLiveSetup" | "desktopLiveGetStatus" | "onDesktopLiveStatus" |
  "desktopLiveSetEnabled" | "desktopLiveOpenPermission" | "desktopLiveRecheck" | "desktopLiveRestart">;

export function desktopRemoteClient(api: DesktopLiveApi): RemoteDesktopClient {
  return {
    async read() {
      const { status, supported } = await api.desktopLiveSetup();
      return { ...fromDesktop(status), supported };
    },
    subscribe: update => api.onDesktopLiveStatus(status => update(fromDesktop(status))),
    async act(action, permission) {
      switch (action) {
        case "enable":
        case "disable": return fromDesktop(await api.desktopLiveSetEnabled(action === "enable"));
        case "recheck": return fromDesktop(await api.desktopLiveRecheck());
        case "authorize":
          if (!permission) throw new Error("请选择要授予的权限");
          // The desktop also persists the user's choice for the startup guide.
          await api.desktopLiveSetEnabled(true);
          await api.desktopLiveOpenPermission(permission);
          break;
        case "restart": await api.desktopLiveRestart(); break;
      }
      return fromDesktop(await api.desktopLiveGetStatus());
    },
  };
}
