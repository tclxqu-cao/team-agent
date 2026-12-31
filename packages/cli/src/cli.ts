import { printLocalDesktopUrl } from './service/local-desktop-url.js';
import { localServiceRequest } from "./service/local-service-request.js";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { readFile, rm } from "node:fs/promises";
import { parseArgs } from "./args.js";
import { ensureCloudflared } from "./cloudflared/installer.js";
import { resolveCodexRuntime } from "./codex/codex-runtime-manager.js";
import { probeSQLiteRuntime, probeTerminalRuntime, repairNativeRuntimePermissions } from "./runtime/native-runtime.js";
import { findRoutedLanUrl } from "./network.js";
import { installedDataDir, pairingAdmin, printPairingCode, printPairingRoutes, printPairingVia, type PairedDevice, type PendingPairing, terminalText } from "./service/device-pairing.js";
import { detectPlatform, type PlatformTarget } from "./platform.js";
import { AGENTROAM_VERSION, resolvePlatformRuntime, resolvePlatformTui } from "./runtime/platform-packages.js";
import { acquireSleepInhibitor } from "./power/sleep-inhibitor.js";
import { CODEX_PREPARATION_TIMEOUT_MS, RuntimeManager, type RuntimeHandle } from "./runtime/runtime-manager.js";
import { withTimeout } from "./abort.js";
import { ServiceRuntimeReporter } from "./service/runtime-state.js";
import { runServiceCommand } from "./service/service-command.js";
import { resolveServicePaths, writePrivateText } from "./service/service-files.js";
import { managedUpgrade, resetUpgradeAuthorization } from "./service/upgrade-authorization.js";
import { finishManagedUpgrade } from "./service/upgrade-service.js";
import { TunnelController, attachTunnelControl } from "./tunnel/tunnel-controller.js";
import type { RelaySelection } from "./tunnel/relay-orchestrator.js";
import { currentCliPath, formatAvailableUpdate, getAvailableUpdateVersion, startUpdate } from "./update/update-command.js";
import { formatUpdateStatus, readUpdateState, updatePaths } from "./update/update-state.js";
import { runUpdateWorker } from "./update/update-worker.js";
import { updateBeforeStartup } from "./update/startup-update.js";
import { lockInstanceStartup, stopPreviousInstances } from "./service/instance-takeover.js";
import { runUnlockServiceCommand } from "./service/unlock-service.js";
import { createCliErrorLog } from "./error-log.js";
import { runCodexDesktopCommand } from "./codex/codex-desktop-command.js";
import { setupCodexDesktop } from "./codex/codex-desktop-setup.js";
import { runDesktopCommand } from "./service/desktop-authorization.js";
import { runMeshCommand } from "./mesh/mesh-command.js";
import { attachMeshControl, createMeshRuntime } from "./mesh/mesh-runtime.js";
import { normalizeCloudServer, readCloudAccount, readDefaultCloudAccountUrl, runAccountCommand } from "./account/cloud-account.js";
import { withCliProgress } from "../bin/cli-progress.mjs";

const VERSION = AGENTROAM_VERSION;

async function resolveAccountServer(explicit?: string) {
  const configured = explicit || process.env.AGENTROAM_CLOUD_ACCOUNT_URL?.trim() || await readDefaultCloudAccountUrl();
  return configured ? normalizeCloudServer(configured) : undefined;
}

export async function main(argv: string[]): Promise<void> {
  if (argv[0] === "mcp" && argv[1] === "todo") {
    const { runTodoMcpCommand } = await import("./runtime/todo-mcp-command.js");
    return runTodoMcpCommand(argv.slice(2));
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`AgentRoam
  agentroam [start] [--local-only] [--test-no-pairing] [--data-dir PATH]
  agentroam start --relay self-hosted --relay-url https://connect.example.com
  agentroam pair                    生成设备授权，公网连接可用时显示二维码
  agentroam pair --no-qr            生成需由电脑批准的数字配对码
  agentroam pair --list-routes      查看可选配对线路和本机 IP
  agentroam pair --via <线路或 IP>   按所选地址生成扫码授权
  agentroam pair --url <服务器地址>   生成 App 扫码直连授权（终端显示）
  agentroam approvals               查看待批准请求和核对短语
  agentroam approve <请求ID> --phrase <核对短语>
  agentroam deny <请求ID>             拒绝请求
  agentroam lock                    紧急锁定全部远程访问
  agentroam unlock                  本机解锁（需要重新配对）
  agentroam audit                   查看安全审计记录
  agentroam devices                 查看已授权设备
  agentroam revoke <设备ID>          移除一台设备
  agentroam revoke --all            全部退出并取消待用配对码
  agentroam service install|start|stop|restart|status|url|logs|uninstall
  agentroam update                    安装可用的 CLI 更新（含预览版）
  agentroam update --check            检查当前是否有新版本
  agentroam update --status           查看最近一次手动更新的进度或结果
  agentroam update <版本>             安装指定的可用更新
  首次启动时通过 AGENTROAM_MESH_ACTIVATION_CODE 提供一次性组网激活码
  agentroam mesh status             查看组网入网状态
  agentroam mesh onboard            加入自建 Headscale 控制面（安装后自动执行）
  agentroam mesh qr                 生成手机加入组网的一次性二维码（15 分钟）
  agentroam mesh nodes              查看控制面节点
  agentroam mesh offboard           退出组网并清除本机入网状态
  agentroam desktop authorize       本机弹窗授权远程桌面，无需浏览器；可重复执行
  agentroam desktop status          重新检查远程桌面权限和共享状态
  agentroam desktop disable         关闭远程桌面共享，保留系统权限
  agentroam unlock-service install|uninstall|status  管理 Windows 远程解锁服务（安装时弹出 UAC）
  agentroam account login [--server <服务器>]  浏览器登录并自动登记这台电脑
  agentroam service install [--server <服务器>]  配置账号服务器时安装后打开浏览器登录
  agentroam account register [--server <服务器>]  使用邀请码注册并自动登记这台电脑
  agentroam account status                  查看当前服务器账号和设备
  agentroam account logout                  撤销本机设备并清除登录
  agentroam codex-desktop [--dry-run]  通过共享后端启动官方 Codex 桌面端（macOS）
  agentroam codex-desktop --restart   退出并重新连接官方桌面端，会中断它的全部运行会话
  agentroam codex-desktop --status    输出实际共享连接状态（JSON）
  agentroam codex-desktop --repair    修复默认共享和自动恢复，保留运行中的桌面任务
  agentroam codex-desktop --setup     空闲桌面自动重新连接；有任务或状态未知时询问是否重启
  agentroam service install --setup-codex-desktop  扫码前配置官方桌面共享连接（macOS）
设备命令支持 --data-dir PATH；配对码有效期 5 分钟，设备授权有效期 30 天。`);
    return;
  }
  const options = parseArgs(argv);
  // Foreground start remains alive after readiness; only its startup stages load.
  if (options.command === "start" || options.command === "update-worker") return executeCommand(options, argv);
  const label = options.command === "service" ? `Processing background service: ${options.serviceAction}`
    : options.command === "desktop" ? "Checking remote desktop authorization"
    : options.command === "codex-desktop" ? "Configuring Codex Desktop connection"
    : options.command === "doctor" ? "Checking runtime components"
    : options.command === "update" ? "Checking and preparing updates"
    : options.command === "unlock-service" ? "Configuring Windows unlock service; watch for the administrator prompt"
    : options.command === "account" ? "Connecting this device to your AgentRoam server"
    : "Processing device authorization";
  await withCliProgress(label, () => executeCommand(options, argv));
}

async function executeCommand(options: ReturnType<typeof parseArgs>, argv: string[]): Promise<void> {
  // CLI 进程自身的按天错误日志:<dataDir>/logs/YYYY-MM-DD.log(NDJSON,与
  // server/desktop 的 core logger 同格式)。uncaughtException 记录后按默认
  // 语义退出(1),unhandledRejection 只记录。
  const cliErrorLog = createCliErrorLog(join(options.dataDir, "logs"));
  cliErrorLog.installGlobalErrorHandlers();
  if (["pair", "devices", "revoke", "approvals", "approve", "deny", "lock", "unlock", "audit"].includes(options.command)) {
    const dataDir = argv.includes("--data-dir") ? options.dataDir : await installedDataDir(options.dataDir);
    if (options.command === "pair") {
      if (options.pairingListRoutes) await printPairingRoutes(dataDir);
      else if (options.pairingVia) await printPairingVia(dataDir, options.pairingVia);
      else await printPairingCode(dataDir, console.log, { accessUrl: options.pairingUrl, qr: options.qr });
    }
    else if (options.command === "approvals") {
      const { requests, locked } = await pairingAdmin<{ requests: PendingPairing[]; locked: boolean }>(dataDir, "requests");
      console.log(locked ? "远程访问已锁定" : requests.length ? requests.map((r) => `${r.id}  ${terminalText(r.name)}  核对短语：${r.phrase}  到期 ${new Date(r.expires).toLocaleString()}`).join("\n") : "暂无待授权请求");
    } else if (options.command === "approve" || options.command === "deny") {
      await pairingAdmin(dataDir, options.command, { id: options.approvalRequestId, phrase: options.approvalPhrase });
      console.log(options.command === "approve" ? "已批准，手机将自动进入。" : "已拒绝此设备。");
    } else if (options.command === "lock" || options.command === "unlock") {
      await pairingAdmin(dataDir, options.command);
      console.log(options.command === "lock" ? "远程访问已锁定，设备授权和待用配对已取消。已提交的本机任务不会自动终止。" : "远程访问已解锁。旧设备不会恢复授权，请执行 agentroam pair 重新配对。");
    } else if (options.command === "audit") {
      const { events } = await pairingAdmin<{ events: { at: number; action: string; actor: string | null; target: string | null; outcome: string; count: number }[] }>(dataDir, "audit");
      console.log(events.length ? events.map((e) => `${new Date(e.at).toISOString()} ${e.action} ${e.outcome} actor=${e.actor ?? "-"} target=${e.target ?? "-"} count=${e.count}`).join("\n") : "暂无审计记录");
    } else if (options.command === "devices") {
      const { devices } = await pairingAdmin<{ devices: PairedDevice[] }>(dataDir, "devices");
      console.log(devices.length ? devices.map((d) => `${d.id}  ${d.name.replace(/[\x00-\x1f\x7f-\x9f]/g, "")}  最近使用 ${new Date(d.seen).toLocaleString()}  到期 ${new Date(d.expires).toLocaleString()}`).join("\n") : "暂无已授权设备");
      console.log("移除设备：agentroam revoke <设备ID>；全部退出：agentroam revoke --all");
    } else {
      const result = await pairingAdmin<{ revoked: number }>(dataDir, "revoke", options.revokeAll ? { all: true } : { id: options.revokeDeviceId });
      console.log(`已撤销 ${result.revoked} 台设备的授权`);
    }
    return;
  }
  if (options.command === "update-worker") {
    await runUpdateWorker(options.updateStateFile!);
    return;
  }
  if (options.command === "account") {
    if (!argv.includes("--data-dir")) options.dataDir = await installedDataDir(options.dataDir);
    const signIn = options.accountAction === "login" || options.accountAction === "register";
    const serverUrl = signIn ? await resolveAccountServer(options.cloudServerUrl) : undefined;
    if (signIn && !serverUrl) throw new Error(`account ${options.accountAction} 需要 --server https://你的服务器`);
    await runAccountCommand({
      action: options.accountAction!,
      dataDir: options.dataDir,
      serverUrl,
    });
    if (signIn) {
      await localServiceRequest(options.dataDir, "/api/desktop/tunnel/connect?refresh=account", { method: "POST" }).catch(() => {});
    }
    return;
  }
  if (options.command === "service") {
    let accountServer: string | undefined;
    if (options.serviceAction === "install" && (options.cloudServerUrl || (!options.localOnly && process.stdin.isTTY && process.stdout.isTTY))) {
      const configured = await resolveAccountServer(options.cloudServerUrl);
      if (configured && (options.cloudServerUrl || !await readCloudAccount(options.dataDir))) {
        accountServer = configured;
      }
    }
    await runServiceCommand(options, {
      nodePath: process.execPath,
      cliPath: fileURLToPath(new URL("../bin/agentroam.mjs", import.meta.url)),
      version: VERSION,
    });
    if (accountServer) {
      try {
        await runAccountCommand({ action: "login", dataDir: options.dataDir, serverUrl: accountServer });
      } catch {
        throw new Error("后台服务已安装，浏览器登录未完成。可以运行 agentroam account login 重试。");
      }
      await localServiceRequest(options.dataDir, "/api/desktop/tunnel/connect?refresh=account", { method: "POST" }).catch(() => {});
    }
    return;
  }
  const target = detectPlatform();
  if (options.command === "desktop") {
    if (!argv.includes("--data-dir")) options.dataDir = await installedDataDir(options.dataDir);
    await runDesktopCommand(options);
    return;
  }

  if (options.command === "mesh") {
    if (!argv.includes("--data-dir")) options.dataDir = await installedDataDir(options.dataDir);
    await runMeshCommand({
      action: options.meshAction!,
      dataDir: options.dataDir,
      nodeName: options.meshNodeName,
      qr: options.qr,
    });
    return;
  }

  if (options.command === "codex-desktop") {
    if (!argv.includes("--data-dir")) options.dataDir = await installedDataDir(options.dataDir);
    if (options.desktopSetup) await setupCodexDesktop(options);
    else await runCodexDesktopCommand(options);
    return;
  }

  if (options.command === "unlock-service") {
    if (target !== "windows-amd64") throw new Error("远程解锁服务仅支持 Windows 10/11 x64");
    await runUnlockServiceCommand(options.unlockServiceAction!, resolvePlatformRuntime(target).runtimeRoot);
    return;
  }

  if (options.command === "update") {
    if (target !== "darwin-arm64" && target !== "windows-amd64") throw new Error(`updates are unavailable for ${target}`);
    if (options.updateCheckOnly) {
      const available = await getAvailableUpdateVersion(VERSION);
      console.log(available ? formatAvailableUpdate(VERSION, available, process.stdout) : `AgentRoam CLI ${VERSION} 已是最新版本`);
      return;
    }
    const dataDir = argv.includes("--data-dir") ? options.dataDir : await installedDataDir(options.dataDir);
    if (options.updateStatusOnly) {
      const state = await readUpdateState(updatePaths(dataDir).stateFile);
      console.log(state ? terminalText(formatUpdateStatus(state)) : "暂无 CLI 更新记录。");
      return;
    }
    const state = await startUpdate({ currentVersion: VERSION, requestedVersion: options.updateVersion ?? null, dataDir, target, cliPath: currentCliPath() });
    console.log(state ? `AgentRoam CLI ${state.targetVersion} 已开始更新，可用 agentroam update --status 查看结果。`
      : `AgentRoam CLI ${VERSION} 已是最新版本`);
    return;
  }

  if (options.command === "version") {
    console.log(`agentroam ${VERSION}`);
    return;
  }
  if (options.command === "doctor") {
    await doctor(target, options.dataDir);
    return;
  }

  const startupUpdate = process.env.AGENTROAM_SERVICE !== "1" && process.stderr.isTTY && !options.testNoPairing
    && (target === "darwin-arm64" || target === "windows-amd64")
    ? await updateBeforeStartup({ cliPath: currentCliPath(), currentVersion: VERSION, target, roots: options.roots }, argv)
    : "current";
  if (startupUpdate === "launched") return;
  console.log(`AgentRoam ${VERSION}\n✓ Node ${process.versions.node} · ${target}`);
  const sleepInhibitor = await withCliProgress("Preparing startup environment", () => acquireSleepInhibitor());
  const controller = new AbortController();
  let runtime: RuntimeHandle | null = null;
  let tunnel: TunnelController | null = null;
  let mesh: ReturnType<typeof createMeshRuntime> | undefined;
  let meshOnboarding: Promise<void> | undefined;
  let detachMesh: (() => void) | undefined;
  let detachTunnel: (() => void) | undefined;
  let closing = false;
  let releaseStartup: (() => Promise<void>) | undefined;
  let closePromise: Promise<void> | undefined;
  let reportedStarting = false;
  const serviceReporter = process.env.AGENTROAM_SERVICE === "1"
    ? new ServiceRuntimeReporter(resolveServicePaths(undefined, options.dataDir), VERSION)
    : null;

  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    controller.abort();
    closePromise = withCliProgress("Stopping local service and connections", async () => {
      detachTunnel?.();
      detachMesh?.();
      await mesh?.close();
      await tunnel?.close().catch(() => {});
      await runtime?.close().catch(() => {});
    });
    return closePromise;
  };
  const requestClose = () => void close();
  process.once("SIGINT", requestClose);
  process.once("SIGTERM", requestClose);

  try {
    releaseStartup = await withCliProgress("Waiting for startup lock", () => lockInstanceStartup(options.dataDir));
    await withCliProgress("Taking over previous instances", () => stopPreviousInstances(options.dataDir, console.log));
    if (controller.signal.aborted) return;
    const upgrade = serviceReporter && !options.testNoPairing ? await managedUpgrade(options.dataDir, VERSION) : null;
    if (upgrade) await withCliProgress("Resetting remote access for the upgrade", () => resetUpgradeAuthorization(upgrade, target));
    await serviceReporter?.starting();
    reportedStarting = Boolean(serviceReporter);
    runtime = await withCliProgress("Starting local service", () => new RuntimeManager().start(options, target));
    if (controller.signal.aborted) { await runtime.close(); return; }
    void runtime.exited.then(() => controller.abort());
    await serviceReporter?.localReady(runtime.localUrl);
    if (startupUpdate === "unmanaged") {
      void getAvailableUpdateVersion(VERSION).then(version => {
        if (version && !controller.signal.aborted) console.error(formatAvailableUpdate(VERSION, version, process.stderr));
      }).catch(() => undefined);
    }
    if (!options.testNoPairing) {
      mesh = createMeshRuntime({ dataDir: options.dataDir, localUrl: runtime.localUrl, target });
      detachMesh = runtime.onProcess(child => attachMeshControl(child, mesh!));
      meshOnboarding = mesh.run("onboard", undefined, true)
        .catch(error => { if (!closing) console.error(`⚠ 组网自动入网未完成：${error.message}`); });
    }
    const relayRuntime = runtime;
    tunnel = new TunnelController({
      relay: {
        cli: options, target, localUrl: relayRuntime.localUrl, port: relayRuntime.port,
        log: line => process.stderr.write(`${line}\n`),
        onAttempt: provider => console.log(`▲ Connecting to ${providerDisplayName(provider)} (up to 30s, then LAN fallback)…`),
        onFailure: (provider, message) => console.error(`⚠ ${providerDisplayName(provider)} unavailable: ${message}; falling back to LAN.`),
      },
      lanUrl: async () => await findRoutedLanUrl(relayRuntime.port) ?? relayRuntime.localUrl,
      publish: async status => {
        const accessUrl = status.accessUrl!;
        if (serviceReporter && status.phase !== "connecting") {
          await serviceReporter.ready({ localUrl: relayRuntime.localUrl, publicUrl: new URL(accessUrl).origin, accessUrl, provider: status.provider });
        } else await writePrivateText(resolveServicePaths(undefined, options.dataDir).urlPath, `${accessUrl}\n`);
      },
      onError: error => console.error("Tunnel status update failed:", error),
    });
    detachTunnel = runtime.onProcess(child => attachTunnelControl(child, tunnel!));
    const relay = await withCliProgress("Preparing phone access", () => tunnel!.connect(false));

    if (controller.signal.aborted) return;
    if (relay.mode !== "public") {
      console.log(`✓ Local network: ${relay.accessUrl}`);
      console.log(relay.mode === "local" ? "Local access only. Connect to Wi-Fi or Ethernet to enable phone access." : "Connect your phone to the same LAN to use this address or QR code.");
    } else {
      console.log(`✓ ${providerDisplayName(relay.provider)} tunnel ready: ${new URL(relay.accessUrl!).origin}`);
    }

    if (relay.provider === "pinggy") {
      console.log("  Pinggy free tunnels expire after 60 minutes and use a new hostname each session.");
      console.log("  The phone browser may show a one-time Pinggy security confirmation before pairing.");
    }

    const accessUrl = relay.accessUrl!;
    await releaseStartup();
    if (upgrade) void finishManagedUpgrade(upgrade, controller.signal).catch(error => {
      if (!closing) console.error("旧版 CLI 清理未完成：", error.message);
    });

    if (serviceReporter) {
      console.log("✓ Background service URL written to the private state file.");
    } else {
      console.log(`\nOpen: ${accessUrl}`);
      printLocalDesktopUrl(runtime.localUrl);
      if (!options.testNoPairing) {
        await meshOnboarding;
        if (controller.signal.aborted) return;
        await printPairingCode(options.dataDir, console.log, { signal: controller.signal, fallbackUrl: accessUrl, qr: options.qr });
      }
      console.log("Ctrl+C stops the tunnel and local server.");
    }

    await Promise.race([
      runtime.exited,
      sleepInhibitor.lost.then(async (error) => {
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
        if (!closing) throw error;
      }),
    ]);
  } finally {
    process.removeListener("SIGINT", requestClose);
    process.removeListener("SIGTERM", requestClose);
    await close();
    if (!serviceReporter && tunnel) {
      const urlPath = resolveServicePaths(undefined, options.dataDir).urlPath;
      if (await readFile(urlPath, "utf8").then(value => value.trim() === tunnel!.status().accessUrl, () => false)) await rm(urlPath, { force: true });
    }
    await releaseStartup?.();
    if (reportedStarting) await serviceReporter?.stopped().catch(() => {});
    await sleepInhibitor.release();
  }
}

async function doctor(target: PlatformTarget, dataDir: string): Promise<void> {
  console.log(`✓ Node ${process.versions.node} · Node-API ${process.versions.napi}`);
  console.log(`✓ Platform ${target}`);
  const { runtimeRoot } = resolvePlatformRuntime(target);
  const runtimeRequire = createRequire(`${runtimeRoot}/package.json`);

  try {
    await repairNativeRuntimePermissions(runtimeRoot);
    console.log("✓ node-pty spawn-helper executable");
  } catch (error) {
    reportDoctorFailure(error);
  }

  for (const [module, probe] of [
    ["node-pty", probeTerminalRuntime],
    ["better-sqlite3", probeSQLiteRuntime],
  ] as const) {
    try {
      await withCliProgress(`Checking ${module}`, () => probe(runtimeRequire));
      console.log(`✓ ${module}`);
    } catch (error) {
      reportDoctorFailure(error, `${module}: `);
    }
  }

  try {
    resolvePlatformTui(target);
    console.log("✓ CA Agent terminal");
  } catch (error) {
    reportDoctorFailure(error, "agent-tui: ");
  }

  try {
    const codex = await withCliProgress("Checking and preparing Codex (up to 180s)", () => withTimeout(signal => resolveCodexRuntime({
      dataDir,
      target,
      signal,
      onProgress: (message) => console.log(`… ${message}`),
    }), CODEX_PREPARATION_TIMEOUT_MS, "Codex preparation timed out (180s); check your network and retry."));
    console.log(`✓ Codex ${codex.version} (${codex.source}) ${codex.executable}`);
  } catch (error) {
    reportDoctorFailure(error, "Codex: ");
  }

  try {
    const executable = await withCliProgress("Checking and preparing Cloudflare", () => ensureCloudflared(target, dataDir));
    console.log(`✓ cloudflared ${executable}`);
  } catch (error) {
    reportDoctorFailure(error, "cloudflared: ");
  }
  console.log(`✓ Data directory ${dataDir}`);
}

function reportDoctorFailure(error: unknown, prefix = ""): void {
  console.log(`✗ ${prefix}${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}

function providerDisplayName(provider: RelaySelection["provider"]): string {
  if (provider === "self-hosted") return "自建 HTTPS";
  if (provider === "cloudflare") return "Cloudflare";
  if (provider === "pinggy") return "Pinggy";
  return "Custom";
}
