import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installGlobalLogging } from "@agent/core";
import { SharedServiceConnection } from "./service/shared-service.js";
import { DesktopRuntimeBootstrap } from "./runtime/runtime-bootstrap.js";
import { DesktopLiveCliProxy } from "./live-view/desktop-live-cli-proxy.js";
import { LitePairingService } from "./pairing/lite-pairing.js";
import { DesktopCodexSharingSetup } from "./runtime/codex-sharing-setup.js";
import { DesktopUpdateService } from "./updates/update-service.js";
import { installDesktopUpdate, trashOlderLiteApplications } from "./updates/desktop-installer.js";

const require = createRequire(import.meta.url);
const { app, BrowserWindow, ipcMain, Menu, dialog, net, shell } = require("electron") as typeof import("electron");
app.setName("AgentRoam Lite");
if (process.env.AGENTROAM_DESKTOP_USER_DATA?.trim()) app.setPath("userData", resolve(process.env.AGENTROAM_DESKTOP_USER_DATA));
const logger = installGlobalLogging({ dir: join(app.getPath("userData"), "logs"), source: "desktop-lite", minLevel: "info", handlers: { exitOnUncaughtException: false } });
logger.info("desktop lite main booting", { version: app.getVersion(), platform: process.platform });
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
const directory = fileURLToPath(new URL(".", import.meta.url));
const service = new SharedServiceConnection(join(app.getPath("userData"), "shared-service.json"));
const bootstrap = new DesktopRuntimeBootstrap(app.isPackaged, process.resourcesPath);
const sharing = new DesktopCodexSharingSetup({
  request: body => service.json("/api/agent/codex-sharing", "POST", body),
  confirm: async () => (await dialog.showMessageBox({ type: "warning", title: "切换 Codex 共享后台", buttons: ["暂不切换", "强制重启并共享"], defaultId: 0, cancelId: 0,
    message: "Codex 尚未共享，且有任务运行或无法确认空闲。", detail: "切换会强制重启 Codex 桌面，中断任务并可能丢失未发送内容，不再显示 Codex 退出确认框。共享后端和手机会话不会被结束。" })).response === 1,
  report: message => { logger.warn("Codex sharing setup incomplete", { message }); void dialog.showMessageBox({ type: "warning", message: "Codex 共享尚未完成", detail: message, buttons: ["知道了"] }); },
});
const pairing = new LitePairingService(service, bootstrap, undefined, () => sharing.prepare());
const remote = new DesktopLiveCliProxy({
  request: (path, method, body) => service.json(path, method, body),
  prepareRemoteComponent: permission => bootstrap.prepareRemoteComponent(permission),
});
let window: import("electron").BrowserWindow | null = null;
let checkedOldApplications = false;
const liteUpdateRecord = join(app.getPath("userData"), "pending-lite-app-update.json");
const updates = new DesktopUpdateService({
  version: app.getVersion(), platform: process.platform, arch: process.arch, edition: "desktop-lite",
  packaged: app.isPackaged, downloadsDirectory: join(app.getPath("userData"), "updates"),
  fetch: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
  activate: (path, version) => installDesktopUpdate(path, version, {
    platform: process.platform, edition: "desktop-lite", executable: process.execPath,
    liteUpdateRecord,
    openPath: path => shell.openPath(path), quit: () => app.quit(),
  }),
});
updates.subscribe(status => window?.webContents.send("update:status", status));

function trusted(event: import("electron").IpcMainInvokeEvent): void {
  if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error("Untrusted desktop sender");
}
ipcMain.handle("update:get-status", event => { trusted(event); return updates.getStatus(); });
ipcMain.handle("update:check", event => { trusted(event); return updates.check(); });
ipcMain.handle("update:install", event => { trusted(event); return updates.install(); });
ipcMain.handle("lite:refresh", async (event, route?: string) => {
  trusted(event);
  if (bootstrap.status().phase === "error") await bootstrap.prepareUpgrade(service);
  const invitation = await pairing.refresh(route);
  logger.info("lite QR invitation ready");
  return invitation;
});
ipcMain.handle("lite:progress", event => { trusted(event); return bootstrap.status(); });
ipcMain.handle("lite:tunnel-status", event => { trusted(event); return service.tunnelStatus(); });
ipcMain.handle("lite:pairing-routes", event => { trusted(event); return service.pairingRoutes(); });
ipcMain.handle("lite:tunnel-connect", event => { trusted(event); return service.connectTunnel(); });
ipcMain.handle("lite:authorization", (event, action: unknown, permission: unknown) => {
  trusted(event);
  if (action === "status") return remote.refresh();
  if (action === "enable" || action === "recheck" || action === "restart") return remote.action(action);
  if (action === "authorize" && (permission === "screen" || permission === "accessibility")) return remote.action(action, permission);
  throw new Error("Invalid authorization action");
});

function createWindow(): void {
  window = new BrowserWindow({ width: 480, height: 760, minWidth: 400, minHeight: 680, title: "AgentRoam Lite · 手机连接", backgroundColor: "#0c141a", autoHideMenuBar: true,
    webPreferences: { preload: join(directory, "lite-preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.on("render-process-gone", (_event, details) => logger.error("lite renderer process gone", undefined, { reason: details.reason, exitCode: details.exitCode }));
  window.webContents.on("preload-error", (_event, _path, error) => logger.error("lite preload failed", error));
  window.webContents.on("did-finish-load", () => {
    logger.info("lite renderer loaded");
    if (checkedOldApplications || !app.isPackaged || process.platform !== "darwin") return;
    checkedOldApplications = true;
    void trashOlderLiteApplications({
      executable: process.execPath,
      applicationDirectories: ["/Applications", join(app.getPath("home"), "Applications")],
      updateRecord: liteUpdateRecord,
      trashItem: path => shell.trashItem(path),
      reportFailure: (path, error) => logger.warn("Could not move an older AgentRoam Lite app to Trash", { path, error: String(error) }),
    }).catch(error => logger.warn("Could not check for older AgentRoam Lite apps", { error: String(error) }));
  });
  window.on("closed", () => { window = null; });
  void window.loadFile(join(directory, "../../renderer-lite-dist/lite.html"));
}
app.on("second-instance", () => { window?.restore(); window?.show(); window?.focus(); });
app.whenReady().then(async () => {
  await service.initialize();
  void bootstrap.prepareUpgrade(service);
  app.setAccessibilitySupportEnabled(true);
  Menu.setApplicationMenu(process.platform === "win32" ? null : Menu.buildFromTemplate([
    { label: "AgentRoam Lite", submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }] },
    { role: "editMenu" },
    { role: "windowMenu" },
  ]));
  createWindow();
  updates.schedule();
}).catch(error => { logger.error("lite startup failed", error); app.quit(); });
app.on("activate", () => { if (!window) createWindow(); else { window.show(); window.focus(); } });
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
// The CLI owns the service: closing this QR window must never stop phone sessions.
app.on("before-quit", () => { remote.close(); service.closeStreams(); });
