import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  attachTunnelControl, detectPlatformTarget, findRoutedLanUrl, pairingNetworkRoutes, parseArgs,
  superviseGateway, TunnelController, waitForPublicReadiness,
} from "agentroam/dev-gateway";

const serverDir = fileURLToPath(new URL(".", import.meta.url));
try { process.loadEnvFile(join(serverDir, ".env.local")); }
catch (error) { if (error.code !== "ENOENT") throw error; }

const dataDir = resolve(serverDir, process.env.AGENT_DATA_DIR?.trim() || ".");
const registry = resolve(serverDir, process.env.AGENTROAM_DISCOVERY_DIR || join(homedir(), ".agentroam", "services"));
const args = process.argv.slice(2);
const cli = parseArgs(["start", "--local-only", "--data-dir", join(dataDir, ".agent-data", "dev-relay")]);
cli.testNoPairing = args.includes("--test-no-pairing");

// launchd skips prepare:dev. Only repair an explicitly pinned source build,
// leaving packaged runtimes and custom WebApp directories alone.
const webAppDir = resolve(serverDir, "..", "webapp");
const pinnedDist = process.env.AGENT_WEB_APP_DIST?.trim();
if (pinnedDist && resolve(serverDir, pinnedDist) === join(webAppDir, "dist")) {
  await ensureWebAppDist(webAppDir).catch(error => {
    // A frontend build failure must not take down the API or the desktop client.
    console.error("[web-app] Could not restore /app/ at startup:", error.message);
  });
}

let target;
try { target = detectPlatformTarget(); }
catch { /* On other source platforms the controller can use cloudflared from PATH. */ }

let boundPort;
const runtime = superviseGateway(() => fork(join(serverDir, "ws-server.mjs"), args, {
  cwd: serverDir,
  env: {
    ...process.env,
    ...boundPort && { PORT: String(boundPort) },
    AGENT_DATA_DIR: dataDir,
    AGENTROAM_DEV_ACCOUNT_DATA_DIR: cli.dataDir,
    AGENTROAM_GATEWAY_SUPERVISED: "1",
    AGENTROAM_DISCOVERY_DIR: registry,
    AGENT_TRUST_TUNNEL_PROXY: process.env.AGENT_TRUST_TUNNEL_PROXY ?? "1",
  },
  stdio: ["inherit", "inherit", "inherit", "ipc"],
}));
const lifetime = new AbortController();
void runtime.exited.then(() => lifetime.abort());
const stop = () => {
  lifetime.abort();
  runtime.stopRestarting();
  const gateway = runtime.process;
  if (gateway.exitCode === null && gateway.signalCode === null) gateway.kill("SIGTERM");
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

let tunnel;
let detachTunnel;
try {
  const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(45_000)]);
  const localUrl = await waitForGateway(runtime.process.pid, signal);
  const port = Number(new URL(localUrl).port || 80);
  boundPort = port;
  tunnel = new TunnelController({
    relay: { cli, target, localUrl, port, log: line => console.log(line) },
    lanUrl: () => findReachableLocalUrl(localUrl, port, lifetime.signal),
    publish: async status => {
      if (status.phase === "ready" && status.mode === "public") console.log(`   public   ${status.accessUrl}`);
    },
    onError: error => console.error("开发网关线路错误：", error.message),
  });
  detachTunnel = runtime.onProcess(child => attachTunnelControl(child, tunnel));
  // Reconnect an enrolled computer after a gateway restart.
  const enrolled = await stat(join(cli.dataDir, "cloud", "account.json")).then(file => file.isFile(), () => false);
  await tunnel.connect(enrolled);
} catch (error) {
  if (!lifetime.signal.aborted) {
    console.error("开发网关线路初始化失败：", error.message);
    process.exitCode = 1;
  }
  stop();
}

try {
  const { code } = await runtime.exited;
  process.exitCode ??= code ?? 1;
} finally {
  detachTunnel?.();
  await tunnel?.close();
}

async function waitForGateway(pid, signal) {
  while (!signal.aborted) {
    const files = await readdir(registry).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files.filter(name => name.endsWith(".json"))) {
      try {
        const descriptor = JSON.parse(await readFile(join(registry, file), "utf8"));
        if (descriptor.protocol !== 1 || descriptor.pid !== pid || descriptor.dataDir !== dataDir) continue;
        const url = new URL(descriptor.url);
        if (url.protocol === "http:" && url.hostname === "127.0.0.1") return url.origin;
      } catch { /* A different gateway may have removed its descriptor. */ }
    }
    await delay(100, undefined, { signal });
  }
  signal.throwIfAborted();
}

async function ensureWebAppDist(dir) {
  const dist = join(dir, "dist");
  if (await hasWebAppEntry(dist)) return;
  console.warn(`[web-app] Missing entry or assets in ${dist}, rebuilding WebApp`);
  // launchd does not load the user's shell PATH. The build also uses bunx.
  const bunBin = join(process.env.BUN_INSTALL || join(homedir(), ".bun"), "bin");
  const env = { ...process.env, PATH: [bunBin, process.env.PATH].filter(Boolean).join(delimiter) };
  const build = spawn("bun", ["run", "build", "--emptyOutDir", "false"], {
    cwd: dir, env, stdio: "inherit",
  });
  const [code, signal] = await once(build, "exit");
  if (code !== 0) throw new Error(`WebApp build exited with ${signal || code}`);
  if (!(await hasWebAppEntry(dist))) throw new Error(`Incomplete WebApp build in ${dist}`);
}

async function hasWebAppEntry(dist) {
  try {
    const html = await readFile(join(dist, "index.html"), "utf8");
    const assets = [...html.matchAll(/(?:src|href)=["']\.\/(assets\/[^"'?#]+)/g)].map(match => match[1]);
    if (!assets.some(asset => asset.endsWith(".js"))) return false;
    const files = await Promise.all(assets.map(asset => stat(join(dist, asset))));
    return files.every(file => file.isFile() && file.size > 0);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function findReachableLocalUrl(localUrl, port, signal) {
  const interfaces = pairingNetworkRoutes().map(route => new URL(`http://${route.address}:${port}`).origin);
  const primary = await findRoutedLanUrl(port);
  // Retain an existing LAN/VPN default only while the address still serves this port.
  let saved;
  try { saved = new URL((await readFile(join(dataDir, "tunnel.url"), "utf8")).trim()).origin; }
  catch { /* A fresh checkout has no saved pairing address. */ }
  const candidates = [...new Set([saved, primary, ...interfaces].filter(url => interfaces.includes(url)))];
  const reachable = await Promise.all(candidates.map(async url => {
    try {
      await waitForPublicReadiness(url, {
        timeoutMs: 1_000, signal, fetchImpl: (endpoint, init) => fetch(endpoint, { ...init, redirect: "error" }),
      });
      return url;
    } catch { return null; }
  }));
  return reachable.find(Boolean) ?? localUrl;
}
