import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, join } from "node:path";
import type { SharedServiceConnection } from "../service/shared-service.js";

export interface RuntimeBootstrapStatus { phase: "idle" | "installing" | "ready" | "error"; message: string; serviceDataDir?: string }

/** Installs into the user's CLI data directory; never owns or stops the background service. */
export class DesktopRuntimeBootstrap {
  private state: RuntimeBootstrapStatus = { phase: "idle", message: "" };
  private pending: Promise<RuntimeBootstrapStatus> | null = null;
  private componentPreparation?: Promise<void>;
  constructor(private readonly packaged: boolean, private readonly resourcesPath: string, private readonly executable = process.execPath, private readonly spawnWorker: typeof spawn = spawn) {}
  status(): RuntimeBootstrapStatus { return { ...this.state }; }
  async prepareRemoteComponent(permission?: "screen" | "accessibility"): Promise<void> {
    if (!this.packaged || process.platform !== "darwin" || process.arch !== "arm64") return;
    if (permission) {
      await this.componentPreparation;
      return this.runComponentWorker(permission);
    }
    // The settings page polls while the user is deciding on OS permissions.
    this.componentPreparation ??= this.runComponentWorker().catch(error => {
      this.componentPreparation = undefined;
      throw error;
    });
    return this.componentPreparation;
  }
  private async runComponentWorker(permission?: "screen" | "accessibility"): Promise<void> {
    const args = [join(this.resourcesPath, "bootstrap/runtime-bootstrap.mjs"), "--remote-component"];
    if (permission) args.push(permission);
    await new Promise<void>((resolve, reject) => {
      const child = this.spawnWorker(this.executable, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolve() : reject(new Error("远控组件更新未完成，请重新检查权限。")));
    });
  }
  prepareUpgrade(connection: Pick<SharedServiceConnection, "waitForStartup">): Promise<RuntimeBootstrapStatus> {
    if (!this.packaged) return Promise.resolve(this.status());
    const pending = this.runWorker(true);
    connection.waitForStartup(pending);
    return pending;
  }
  prepare(): Promise<RuntimeBootstrapStatus> { return this.runWorker(false); }
  private runWorker(upgradeOnly: boolean): Promise<RuntimeBootstrapStatus> {
    if (this.pending) return this.pending;
    if (!this.packaged) return Promise.resolve({ phase: "idle", message: "开发模式请先启动 agentroam 服务。" });
    this.state = { phase: "installing", message: upgradeOnly ? "正在检查 CLI 后台版本…" : "正在准备运行环境…" };
    this.pending = new Promise<RuntimeBootstrapStatus>(resolve => {
      let finished = false;
      let child: ChildProcess;
      let serviceDataDir: string | undefined;
      const finish = (success: boolean) => {
        if (finished) return;
        finished = true;
        if (success || this.state.phase !== "error") this.state = { phase: success ? "ready" : "error", message: success ? "运行组件已准备好，正在连接工作区…" : `${this.state.message.replace(/…$/, "")}未完成，请检查网络后重试。` };
        if (success && serviceDataDir) this.state.serviceDataDir = serviceDataDir;
        resolve(this.status());
      };
      try {
        const args = [join(this.resourcesPath, "bootstrap/runtime-bootstrap.mjs")];
        if (upgradeOnly) args.push("--upgrade-only");
        child = this.spawnWorker(this.executable, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      } catch { finish(false); return; }
      let buffer = "";
      child.stdout?.on("data", chunk => {
        buffer = (buffer + chunk).slice(-8192);
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          try {
            const value = JSON.parse(line);
            if (value.error === "runtime-incompatible") this.state = { phase: "error", message: "当前安装包与运行组件版本不兼容，请下载配套的新版本。" };
            if (value.error === "upgrade-rolled-back") this.state = { phase: "error", message: "CLI 升级失败，已恢复原后台，请检查服务日志后重试。" };
            if (value.error === "upgrade-failed") this.state = { phase: "error", message: "CLI 升级失败，原后台恢复未确认，请检查服务日志。" };
            if (typeof value.message === "string" && value.message.length <= 160) this.state = { phase: "installing", message: value.message };
            if (typeof value.serviceDataDir === "string" && isAbsolute(value.serviceDataDir)) serviceDataDir = value.serviceDataDir;
          } catch {}
        }
      });
      child.once("error", () => finish(false));
      child.once("exit", code => finish(code === 0));
    }).finally(() => { this.pending = null; });
    return this.pending;
  }
}
