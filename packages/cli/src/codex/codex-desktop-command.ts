import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { CliOptions } from "../args.js";
import { resolveCodexRuntime, type CodexRuntimeResolution, type ResolveCodexRuntimeOptions } from "./codex-runtime-manager.js";
import { readServiceConfig, resolveServicePaths, type ServiceConfig } from "../service/service-files.js";
import { detectPlatform } from "../platform.js";

import { configureCodexSharing, inspectCodexSharing } from "./codex-sharing.js";
import { runWindowsCodexDesktop } from "./codex-desktop-windows.js";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../install/start-codex-desktop-shared.sh", import.meta.url));

interface DesktopCommandContext {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  readConfig?: () => Promise<ServiceConfig | null>;
  codexResolver?: (options: ResolveCodexRuntimeOptions) => Promise<CodexRuntimeResolution>;
  execute?: typeof execFileAsync;
  configureSharing?: typeof configureCodexSharing;
  inspectSharing?: typeof inspectCodexSharing;
  log?: (message: string) => void;
}

export async function runCodexDesktopCommand(options: CliOptions, context: DesktopCommandContext = {}): Promise<void> {
  const platform = context.platform ?? process.platform;
  if (platform === "win32") { await runWindowsCodexDesktop(options, context); return; }
  if (platform !== "darwin") throw new Error("当前系统不支持官方 Codex 桌面共享后端入口");
  const log = context.log ?? console.log;
  const environment = { ...(context.environment ?? process.env) };
  const service = await (context.readConfig ?? (() => readServiceConfig(resolveServicePaths())))();
  if (service?.dataDir === options.dataDir) {
    if (!environment.AGENT_CODEX_BIN && service.codexPath) environment.AGENT_CODEX_BIN = service.codexPath;
    if (!environment.CODEX_HOME && service.codexHome) environment.CODEX_HOME = service.codexHome;
  }
  if (options.desktopSharingStatus || options.desktopRepair) {
    if (options.desktopRepair) await (context.configureSharing ?? configureCodexSharing)(options, { platform, environment });
    log(JSON.stringify(await (context.inspectSharing ?? inspectCodexSharing)({ platform, environment })));
    return;
  }
  // A dry run reads the installed configuration and never installs a runtime.
  if (!options.desktopDryRun) {
    const codex = await (context.codexResolver ?? resolveCodexRuntime)({
      dataDir: options.dataDir,
      target: detectPlatform(platform, process.arch, process.versions.node),
      environment: { ...environment },
      platform,
      nodeExecutable: process.execPath,
      onProgress: (message) => log(`… ${message}`),
    });
    environment.AGENT_CODEX_BIN = codex.executable;
    await (context.configureSharing ?? configureCodexSharing)(options, { platform, environment });
  }
  const args = [scriptPath];
  if (!options.desktopDryRun) {
    environment.AGENTROAM_CODEX_DESKTOP_PREFLIGHT_NODE = process.execPath;
    environment.AGENTROAM_CODEX_DESKTOP_PREFLIGHT = fileURLToPath(new URL("./codex-desktop-preflight.js", import.meta.url));
    environment.AGENTROAM_CODEX_DESKTOP_FORCE_STOP = fileURLToPath(new URL("./codex-desktop-force-stop.js", import.meta.url));
  }
  if (options.desktopRestart) args.push("--restart");
  if (options.desktopDryRun) args.push("--dry-run");
  try {
    const { stdout, stderr } = await (context.execute ?? execFileAsync)("/bin/bash", args, {
      env: environment, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024,
    });
    if (stdout.trim()) log(stdout.trimEnd());
    if (stderr.trim()) log(stderr.trimEnd());
  } catch (error) {
    const detail = error as Error & { stderr?: string };
    throw new Error(detail.stderr?.trim() || detail.message, { cause: error });
  }
}
