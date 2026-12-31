export interface WorkspaceComputer {
  id: string;
  name: string;
  online: boolean;
}

export function accountWorkspaceDeviceUrl(origin: string, deviceId: string): string {
  const url = new URL("/web", origin);
  url.searchParams.set("device", deviceId);
  return url.href;
}

export function connectWorkspaceComputerUrl(origin: string, deviceId: string): string {
  const url = new URL(`/cloud-device/${encodeURIComponent(deviceId)}`, origin);
  url.searchParams.set("connect", "1");
  return url.href;
}

export function selectInitialWorkspaceComputer(search: string, devices: readonly WorkspaceComputer[]) {
  const params = new URLSearchParams(search);
  const deviceId = params.get("device");
  if (deviceId !== null) {
    const selected = devices.find(device => device.id === deviceId);
    const session = params.get("session") ?? undefined;
    return { selected, session, explicit: true };
  }
  const view = params.get("view");
  const selected = !params.has("session") && (view === null || view === "agents")
    ? devices.find(device => device.online)
    : undefined;
  return { selected, session: undefined, explicit: false };
}
