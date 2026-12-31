import { DesktopServiceOrigin } from "../web-console/computers/ComputerManagementAction";
import DesktopPermissionDialog from "./components/live-view/desktop/DesktopPermissionDialog";
import DesktopSessionPreviewBridge from "./components/workspaces/DesktopSessionPreviewBridge";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createSharedAgentApi, type CloudAccountStatus, type SharedServiceStatus } from "./lib/connection/shared-service";
import { isDesktopLiveSetupPending } from "@agent/remote-desktop/ui/desktop-live-setup";
import { readNewSessionWindow } from "./lib/sessions/new-session-window";
import { openDesktopWorkspace, readDesktopWorkspaceScope, scopedSharedService } from "./lib/connection/desktop-workspace";
import { setWorkspaceStorageScope } from "./lib/messages/workspace-storage-key";

const sessionWindow = Boolean(readNewSessionWindow(window.location.search));
const scope = readDesktopWorkspaceScope(window.location.search);

export interface DesktopWorkspaceAccount {
  account: CloudAccountStatus | null;
  onAccountChange(account: CloudAccountStatus): void;
}

export function SharedServiceRoot() {
  const [status, setStatus] = useState<SharedServiceStatus | null>(null);
  const [account, setAccount] = useState<CloudAccountStatus | null>(null);
  const currentAccount = useRef<CloudAccountStatus | null>(null);
  const [remote, setRemote] = useState(false);
  const applyAccount = useCallback((next: CloudAccountStatus) => {
    if (scope && (!next.loggedIn || next.accountId !== scope.accountId)) {
      openDesktopWorkspace();
      return false;
    }
    const previous = currentAccount.current;
    if (previous && (previous.loggedIn !== next.loggedIn || previous.accountId !== next.accountId)) {
      window.location.reload();
      return false;
    }
    setAccount(next);
    currentAccount.current = next;
    return true;
  }, []);
  const [bootstrap, setBootstrap] = useState({ phase: "idle", message: "" });
  const bootstrapStarted = useRef(false);
  const [showPermissions, setShowPermissions] = useState(false);
  const permissionsDismissedRef = useRef(false);
  useEffect(() => {
    if (sessionWindow || remote || !status?.connected) return;
    if (permissionsDismissedRef.current) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The CLI service may still be starting when the desktop launches; retry
    // until it answers so the authorization dialog can pop at startup.
    const check = async () => {
      try {
        const info = await window.agentApi.desktopLiveSetup();
        if (!active || permissionsDismissedRef.current) return;
        if (isDesktopLiveSetupPending(info)) setShowPermissions(true);
      } catch {
        if (active && !permissionsDismissedRef.current) timer = setTimeout(() => void check(), 3000);
      }
    };
    void check();
    return () => { active = false; if (timer) clearTimeout(timer); };
  }, [remote, status?.connected]);
  const [failure, setFailure] = useState("");
  const [App, setApp] = useState<React.ComponentType<{ desktopAccount?: DesktopWorkspaceAccount }> | null>(null);
  useEffect(() => {
    let closed = false;
    let checking = false;
    let transportReady = false;
    let nextAccountCheck = 0;
    const refresh = async () => {
      if (checking) return;
      checking = true;
      try {
        const progress = await window.sharedServiceApi.bootstrapStatus();
        if (!closed) setBootstrap(progress);
        if (progress.phase === "installing") return;
        const value = await window.sharedServiceApi.status();
        if (closed) return;
        if (value.connected && Date.now() >= nextAccountCheck) {
          nextAccountCheck = Date.now() + 12_000;
          try {
            const next = await window.sharedServiceApi.cloudAccountStatus();
            if (closed || !applyAccount(next)) return;
            if (!transportReady) {
              const remoteTarget = Boolean(scope && scope.target !== next.deviceId);
              setRemote(remoteTarget);
              if (scope && remoteTarget) setWorkspaceStorageScope(`desktop:${scope.accountId}:${scope.target}`);
              const service = window.sharedServiceApi;
              window.agentApi = createSharedAgentApi(scopedSharedService(service, scope), window.desktopDeviceApi, remoteTarget);
              transportReady = true;
            }
          } catch (error) {
            if (scope && !transportReady) {
              nextAccountCheck = 0;
              throw error;
            }
          }
        }
        if (closed) return;
        if (value.connected && !transportReady) {
          const service = window.sharedServiceApi;
          window.agentApi = createSharedAgentApi(service, window.desktopDeviceApi);
          transportReady = true;
        }
        if (!closed) { setStatus(value); setFailure(""); }
      }
      catch (error) { if (!closed) setFailure(error instanceof Error ? error.message : "连接失败"); }
      finally { checking = false; }
    };
    void refresh(); const timer = setInterval(refresh, 3000);
    window.addEventListener("shared-service:offline", refresh);
    return () => { closed = true; clearInterval(timer); window.removeEventListener("shared-service:offline", refresh); };
  }, [applyAccount]);
  useEffect(() => {
    if (!status || status.connected || status.choices.length || status.preferredDataDir || bootstrapStarted.current) return;
    bootstrapStarted.current = true;
    void window.sharedServiceApi.prepareRuntime().then(setBootstrap).catch(() => setBootstrap({ phase: "error", message: "运行环境准备失败，请重试。" }));
  }, [status]);
  useEffect(() => {
    if (status?.connected && !App) void (sessionWindow ? import("./NewSessionWindow") : import("./App")).then((module) => setApp(() => module.default));
  }, [status?.connected, App]);
  const select = async (id: string) => {
    try { await window.sharedServiceApi.select(id); window.location.reload(); }
    catch (error) { setFailure(error instanceof Error ? error.message : "连接失败"); }
  };
  const connected = status?.connected && !failure;
  const previewTransport = sessionWindow || remote ? undefined : window.sharedServiceApi.terminalSocket;
  const computerOrigin = remote ? account?.directory?.devices.find(device => device.id === scope?.target)?.origin
    : connected && status?.selected ? new URL(status.selected.url).origin : null;
  const app = App && <DesktopServiceOrigin.Provider value={computerOrigin ?? null}>
    <App desktopAccount={{ account, onAccountChange: applyAccount }} />
  </DesktopServiceOrigin.Provider>;
  return <>
    {showPermissions && <DesktopPermissionDialog onClose={() => { permissionsDismissedRef.current = true; setShowPermissions(false); }} />}
    {app && previewTransport ? <DesktopSessionPreviewBridge transport={previewTransport}>{app}</DesktopSessionPreviewBridge> : app}
    {!connected && <div className="service-gate">
      <section className="service-gate-card">
        <h2>{App ? "统一服务连接已断开" : "连接 AgentRoam 服务"}</h2>
        <p className="service-gate-desc">{bootstrap.message || (App ? "正在重连。后端任务继续由服务管理，当前输入保留。" : "正在检查运行环境。桌面和网页连接同一服务后，共享项目、设置和会话。")}</p>
        {bootstrap.phase === "installing" && <p role="status">首次启动正在下载必需组件，请保持网络连接。</p>}
        {bootstrap.phase === "error" && <button type="button" className="service-gate-choice" onClick={() => { void window.sharedServiceApi.prepareRuntime().then(setBootstrap).catch(() => setBootstrap({ phase: "error", message: "准备失败，请重试。" })); }}>重试准备运行环境</button>}
        {status?.preferredDataDir && <p className="service-gate-meta">上次使用：{status.preferredDataDir}</p>}
        {status?.choices.map((choice) => <button key={choice.instanceId} type="button" className="service-gate-choice" onClick={() => void select(choice.instanceId)}>
          <span>连接 {choice.url}</span>
          <small>{choice.dataDir}</small>
        </button>)}
        {failure && <p role="alert" className="service-gate-error">{failure}</p>}
        {scope && <button type="button" className="service-gate-choice" onClick={() => openDesktopWorkspace()}>返回本机</button>}
      </section>
    </div>}
  </>;
}
