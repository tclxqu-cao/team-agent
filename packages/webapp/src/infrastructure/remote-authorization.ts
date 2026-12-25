import type { HttpClient } from "@agent/shared/http/client";
import type { RemoteDesktopClient, RemoteDesktopStatus } from "@agent/shared/workspace-ui/components/live-view/browser-live-header-context";

const endpoint = "/api/remote-authorization";
type LocalStatus = RemoteDesktopStatus & { local: boolean };

/** Only the browser on the host may offer configuration. The gateway checks each request too. */
export function localRemoteDesktopClient(http: HttpClient, hostname: string, mobile: boolean): RemoteDesktopClient | null {
  if (mobile || !["127.0.0.1", "localhost", "[::1]"].includes(hostname)) return null;
  const requireLocal = (status: LocalStatus) => {
    if (status.local !== true) throw new Error("请在运行 AgentRoam 的电脑上设置远程桌面。");
    return status;
  };
  return {
    read: async () => requireLocal(await http.get<LocalStatus>(endpoint)),
    act: async (action, permission) => requireLocal(await http.post<LocalStatus>(endpoint, { action, permission })),
  };
}
