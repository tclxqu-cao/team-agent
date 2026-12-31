import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Monitor } from "lucide-react";
import { navigateWebConsole } from "../../browser/workspace-window";
import SidebarAccountDialog from "../../workspace-ui/components/settings/account/SidebarAccountDialog";
import { connectWorkspaceComputerUrl, selectInitialWorkspaceComputer, type WorkspaceComputer } from "./workspace-device-route";

interface DeviceDirectory {
  deviceId?: string;
  devices: WorkspaceComputer[];
}

export function useBrowserWorkspaceDevices({
  accountOrigin, cloud, search, hash, connect,
}: {
  accountOrigin?: string;
  cloud: boolean;
  search: string;
  hash: string;
  connect(deviceId: string, sessionId?: string): Promise<void>;
}) {
  const [open, setOpen] = useState(() => new URLSearchParams(search).get("view") === "devices");
  const [directory, setDirectory] = useState<DeviceDirectory>();
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const [directoryError, setDirectoryError] = useState("");
  const initialized = useRef(false);
  const inFlight = useRef(false);
  const show = useCallback(() => {
    initialized.current = true;
    setError("");
    setOpen(true);
  }, []);
  const source = cloud ? "/api/cloud-devices" : accountOrigin ? "/api/web-console/server-workspace/devices" : undefined;

  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    setLoading(true);
    setDirectoryError("");
    void fetch(source, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("无法读取账号下的电脑");
      const data = await response.json() as DeviceDirectory;
      if (!controller.signal.aborted) setDirectory(data);
    }).catch(cause => {
      if (!controller.signal.aborted) setDirectoryError(cause instanceof Error ? cause.message : "无法读取账号下的电脑");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [open, source]);

  const start = useCallback(async (id: string, session?: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setConnecting(true);
    setError("");
    try {
      if (cloud) await connect(id, session);
      else if (accountOrigin) navigateWebConsole(connectWorkspaceComputerUrl(accountOrigin, id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法连接电脑");
      setOpen(true);
    } finally {
      inFlight.current = false;
      setConnecting(false);
    }
  }, [accountOrigin, cloud, connect]);

  useEffect(() => {
    if (!cloud || !directory || initialized.current || open) return;
    initialized.current = true;
    const { selected, explicit, session } = selectInitialWorkspaceComputer(search, directory.devices);
    if (selected?.online && (explicit || !hash)) void start(selected.id, session);
    else if (explicit) {
      setError(selected ? "指定的电脑当前离线" : "当前账号下找不到指定的电脑");
      setOpen(true);
    }
  }, [cloud, directory, hash, open, search, start]);

  const selectedId = directory?.deviceId;
  const dialog = source && open ? <SidebarAccountDialog title="设备切换" onClose={() => setOpen(false)}>
    <div className="workspace-device-options">
      {directory?.devices.map(device => <button key={device.id} type="button"
        aria-pressed={device.id === selectedId} disabled={connecting || (!device.online && device.id !== selectedId)}
        onClick={() => device.id === selectedId ? setOpen(false) : void start(device.id)}>
        <Monitor size={16} aria-hidden="true" /><span>{device.name}<small>{device.id === selectedId ? "当前电脑" : device.online ? "在线" : "离线"}</small></span>
        {device.id === selectedId && <Check size={15} aria-hidden="true" />}
      </button>)}
      {connecting ? <p role="status">正在连接电脑…</p> : loading && <p role="status">正在读取设备目录…</p>}
      {error && <p role="alert">{error}</p>}
      {directoryError && <p role="alert">{directoryError}</p>}
      {!loading && directory?.devices.length === 0 && <p>账号下暂无电脑</p>}
    </div>
  </SidebarAccountDialog> : null;
  return { show, dialog, name: directory?.devices.find(device => device.id === selectedId)?.name };
}
