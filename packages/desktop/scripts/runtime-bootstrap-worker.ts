import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  ensureManagedNode,
  buildServiceEnvironmentPath,
  createController,
  replaceManagedService,
  ServiceUpgradeError,
  readServiceConfig,
  resolveServicePaths,
  compareAgentRoamVersions,
  acquireUpdateLock,
  updatePaths,
} from "agentroam/desktop-bootstrap";
import cliPackage from "agentroam/package.json";
import desktopPackage from "../package.json";
import { verifyDesktopRuntime } from "./runtime-inventory.mjs";
import { bundledRuntimePackages } from "./bundled-runtime.mjs";
import { runtimeServiceArguments } from "./runtime-service-args.mjs";
import { prepareBundledMacRemoteComponent } from "./bundled-remote-component.mjs";

const execute = promisify(execFile);
const progress = (message: string) => process.stdout.write(`${JSON.stringify({ message })}\n`);

async function main() {
  const target = process.platform === "darwin" && process.arch === "arm64" ? "darwin-arm64"
    : process.platform === "win32" && process.arch === "x64" ? "windows-amd64" : null;
  if (!target) throw new Error("当前系统不支持自动准备运行环境。");
  const runtimePackage = target === "darwin-arm64" ? "agentroam-runtime-darwin-arm64" : "agentroam-runtime-win32-x64";
  const runtimeVersion = cliPackage.optionalDependencies[runtimePackage];
  const directory = join(dirname(fileURLToPath(import.meta.url)), "../runtime");
  if (process.argv[2] === "--remote-component") {
    if (target === "darwin-arm64") await prepareBundledMacRemoteComponent(directory, cliPackage.version, runtimeVersion, process.argv[3]);
    return;
  }
  const paths = resolveServicePaths();
  const previous = await readServiceConfig(paths);
  const upgrading = previous && compareAgentRoamVersions(cliPackage.version, previous.version) > 0;
  if (!upgrading && process.argv[2] === "--upgrade-only") return;
  if (previous && !upgrading) {
    await execute(previous.nodePath, runtimeServiceArguments(previous.cliPath, previous.dataDir, homedir(), true), { windowsHide: true, timeout: 6 * 60_000, env: cliEnvironment() });
    return;
  }
  const release = await acquireUpdateLock(updatePaths(previous?.dataDir ?? paths.dataDir).lockFile);
  try {
    if (previous) {
      const registered = await readServiceConfig(paths);
      if (!registered || registered.version !== previous.version || registered.cliPath !== previous.cliPath || resolve(registered.dataDir) !== resolve(previous.dataDir)) {
        throw new Error("后台服务配置已变化，请重新尝试升级");
      }
    }
    await prepareRuntime(target, runtimeVersion, directory, previous);
  } finally { await release(); }
}

function cliEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  return environment;
}

async function prepareRuntime(target: "darwin-arm64" | "windows-amd64", runtimeVersion: string, directory: string, previous: Awaited<ReturnType<typeof readServiceConfig>>) {
  const dataDir = previous?.dataDir ?? resolveServicePaths().dataDir;
  const memoryDirectory = resolve(directory, "../memory-engines");
  const componentManifests = await Promise.all(["openviking", "wiki"].map(engine =>
    readFile(join(memoryDirectory, engine, "component.json"), "utf8").then(() => true).catch(() => false)));
  if (componentManifests.some(Boolean)) {
    await mkdir(dataDir, { recursive: true });
    const pointer = join(dataDir, "memory-components-location.json");
    const temporaryPointer = pointer + "." + process.pid;
    await writeFile(temporaryPointer, JSON.stringify({ directory: memoryDirectory }), { mode: 0o600 });
    await rename(temporaryPointer, pointer);
  }

  let bundled: string[];
  try {
    bundled = await bundledRuntimePackages(directory, target, cliPackage.version, runtimeVersion);
  } catch {
    throw Object.assign(new Error("Desktop runtime bundle is incompatible"), { code: "RUNTIME_INCOMPATIBLE" });
  }
  progress("正在准备 Node.js 运行环境…");
  const node = await ensureManagedNode({ dataDir, target, onProgress: () => {} });
  const bin = dirname(node.executable);
  const npm = process.platform === "win32" ? join(bin, "node_modules/npm/bin/npm-cli.js") : join(bin, "../lib/node_modules/npm/bin/npm-cli.js");
  const installation = join(dataDir, "desktop-cli", `${desktopPackage.version}-${cliPackage.version}`);
  const cli = join(installation, "node_modules/agentroam/bin/agentroam.mjs");
  const searchPath = [previous?.environmentPath || process.env.PATH, target === "darwin-arm64" ? join(homedir(), ".local/bin") : ""].filter(Boolean).join(delimiter);
  const environment: NodeJS.ProcessEnv = { ...cliEnvironment(), PATH: buildServiceEnvironmentPath(node.executable, searchPath, process.platform), AGENTROAM_MANAGED_NODE: node.executable, AGENTROAM_DATA_DIR: dataDir, AGENTROAM_INSTALL_REMOTE_DESKTOP: "skip" };
  if (!environment.AGENT_CODEX_BIN && previous?.codexPath) environment.AGENT_CODEX_BIN = previous.codexPath;
  await mkdir(installation, { recursive: true });
  let installed = false;
  try {
    installed = JSON.parse(await readFile(join(installation, "node_modules/agentroam/package.json"), "utf8")).version === cliPackage.version;
    if (installed) await verifyDesktopRuntime(installation, target, runtimeVersion);
  } catch { installed = false; }
  if (!installed) {
    progress("正在安装终端、远程桌面和后台服务组件…");
    // Only this versioned bootstrap directory belongs to the desktop installer.
    // Removing its modules lets a retry repair partial/corrupted npm installs.
    await rm(join(installation, "node_modules"), { recursive: true, force: true });
    await execute(node.executable, [npm, "install", "--prefix", installation, ...bundled, "--registry=https://registry.npmjs.org", "--include=optional", "--omit=dev", "--no-audit", "--no-fund"], { env: environment, cwd: homedir(), windowsHide: true, timeout: 12 * 60_000, maxBuffer: 2 * 1024 * 1024 });
  }
  progress("正在校验终端和远程桌面组件…");
  await verifyDesktopRuntime(installation, target, runtimeVersion);
  progress("正在检查终端并准备 Codex，首次下载可能需要几分钟…");
  await execute(node.executable, [cli, "doctor", "--data-dir", dataDir], { env: environment, cwd: homedir(), windowsHide: true, timeout: 5 * 60_000, maxBuffer: 2 * 1024 * 1024 });
  progress("正在启动 AgentRoam 后台服务…");
  const registered = await readServiceConfig(resolveServicePaths());
  if (registered?.installedAt !== previous?.installedAt || registered?.cliPath !== previous?.cliPath) {
    throw new Error("后台服务配置已变化，请重新尝试升级");
  }
  if (previous) {
    await replaceManagedService(createController(process.platform), previous, {
      ...previous, version: cliPackage.version, cliPath: cli, nodePath: node.executable, environmentPath: environment.PATH,
      codexPath: environment.AGENT_CODEX_BIN, installedAt: new Date().toISOString(),
    });
    process.stdout.write(`${JSON.stringify({ serviceDataDir: join(dataDir, "data") })}\n`);
  } else {
    await execute(node.executable, runtimeServiceArguments(cli, dataDir, homedir(), false), { env: environment, cwd: homedir(), windowsHide: true, timeout: 6 * 60_000, maxBuffer: 2 * 1024 * 1024 });
  }
  progress("运行组件已准备好，正在连接工作区…");
}

main().catch((error: unknown) => {
  if (error && typeof error === "object" && "code" in error && error.code === "RUNTIME_INCOMPATIBLE") {
    process.stdout.write(`${JSON.stringify({ error: "runtime-incompatible" })}\n`);
  } else if (error instanceof ServiceUpgradeError) {
    process.stdout.write(`${JSON.stringify({ error: error.recovered ? "upgrade-rolled-back" : "upgrade-failed" })}\n`);
  }
  // Child output can include pairing grants. Only expose the safe stage message.
  process.stderr.write("运行环境准备失败，请检查网络后重试。\n");
  process.exitCode = 1;
});
