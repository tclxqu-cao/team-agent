import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { SQLiteWebConsoleStore } from "@agent/core";
import { WebSocketServer } from "ws";
import { createCloudGateway } from "./cloud-gateway.mjs";
import { createConfiguredRelay } from "../relay/infrastructure/http-relay.mjs";

if (process.argv[2]) process.loadEnvFile(process.argv[2]);
const { AGENT_DATA_DIR: dataDir, RELAY_PRIVATE_KEY_FILE: keyFile, RELAY_PUBLIC_ORIGIN: origin } = process.env;
if (!dataDir || !isAbsolute(dataDir)) throw new Error("AGENT_DATA_DIR must be an absolute server data directory");
if (!keyFile || !isAbsolute(keyFile)) throw new Error("RELAY_PRIVATE_KEY_FILE must be an absolute path");
const relayOrigin = new URL(origin);
if (relayOrigin.protocol !== "https:" || relayOrigin.href !== `${relayOrigin.origin}/`) {
  throw new Error("RELAY_PUBLIC_ORIGIN must be an HTTPS origin");
}

function parsePort(value, fallback) {
  const port = Number(value || fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local port");
  return port;
}

const gatewayPort = parsePort(process.env.GATEWAY_PORT, 3100);
const relayPort = parsePort(process.env.RELAY_PORT, 18083);
if (gatewayPort === relayPort) throw new Error("Gateway and relay must use different ports");
process.env.AGENTROAM_CLOUD_RELAY_URL = relayOrigin.origin;

function send(res, status, message) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(status < 400 ? { status: message } : { error: { message } }));
}

await mkdir(dataDir, { recursive: true, mode: 0o700 });
const relay = createConfiguredRelay({ keyFile, origin: relayOrigin.origin, accountOrigin: `http://127.0.0.1:${gatewayPort}` });
const { cloudAuthGateway, cloudWorkspaces, workspaceEnabled } = createCloudGateway({
  standalone: true,
  serverBaseDir: dataDir,
  consoleStore: new SQLiteWebConsoleStore(dataDir),
  handleLocal: (_req, res) => send(res, 503, "此服务器未配置云端工作区"),
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const gateway = createServer((req, res) => {
  if (!req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) {
    send(res, 400, "无效的请求路径");
    return;
  }
  if (req.method === "GET" && req.url === "/health") {
    send(res, 200, "pass");
    return;
  }
  void cloudAuthGateway.handle(req, res).then(handled => {
    if (handled) return;
    const pathname = new URL(req.url, "http://gateway.local").pathname;
    const reserved = /^\/api\/(?:desktop|internal|cloud-auth|cloud-devices|cloud-node|pairing|remote-authorization|desktop-unlock)(?:\/|$)/;
    if (cloudWorkspaces && req.headers["x-agentroam-auth-kind"] === "account"
        && workspaceEnabled(req.headers["x-agentroam-user-id"]) && !reserved.test(pathname)) {
      return cloudWorkspaces.proxy(req, res);
    }
    send(res, 404, "云端接口不存在");
  }).catch(error => {
    console.error("Cloud gateway request failed", error);
    if (res.headersSent) res.destroy();
    else send(res, 500, "云端请求处理失败");
  });
});

gateway.on("upgrade", (req, socket, head) => {
  const pathname = req.url?.split("?", 1)[0];
  const principal = cloudWorkspaces && pathname === "/ws" ? cloudAuthGateway.authenticateUpgrade(req) : null;
  if (!principal || !workspaceEnabled(principal.userId)) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  void cloudWorkspaces.proxySocket(req, socket, head, principal, sockets, (ws, owner) => {
    if (cloudAuthGateway.active(owner)) cloudAuthGateway.track(ws, owner);
    else ws.terminate();
  });
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  relay.close();
  cloudAuthGateway.close();
  sockets.close();
  gateway.close();
  gateway.closeAllConnections();
  await cloudWorkspaces?.close();
}
function fail(error) {
  console.error("Cloud service failed", error);
  process.exitCode = 1;
  void stop();
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  gateway.listen(gatewayPort, "127.0.0.1");
  await once(gateway, "listening");
  relay.server.listen(relayPort, "127.0.0.1");
  await once(relay.server, "listening");
  gateway.on("error", fail);
  relay.server.on("error", fail);
  console.info(`AgentRoam cloud service listening on 127.0.0.1:${gatewayPort} (accounts) and 127.0.0.1:${relayPort} (relay)`);
} catch (error) {
  fail(error);
}
