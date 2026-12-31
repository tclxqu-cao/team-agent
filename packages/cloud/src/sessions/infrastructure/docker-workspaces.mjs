import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chown, mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import { listenWorkspaceDeviceBridge } from "./workspace-device-bridge.mjs";

const exec = promisify(execFile);
const accountIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const readyPath = "/_agentroam/workspace-ready";
export const workspaceAdminSessionsPath = "/api/internal/cloud-admin-sessions";
const transportHeader = "x-agentroam-workspace-proxy";
const hopHeaders = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);
const identityFields = ["user-id", "session-id", "device-id"];

function safeEquals(expected, input) {
  return typeof input === "string" && secretPattern.test(input)
    && timingSafeEqual(Buffer.from(expected), Buffer.from(input));
}

export function cloudWorkspaceIdentity(accountId, secret) {
  if (!accountIdPattern.test(accountId) || !secretPattern.test(secret)) throw new Error("Invalid account workspace credentials");
  return req => {
    const userId = req.headers["x-agentroam-user-id"];
    const sessionId = req.headers["x-agentroam-session-id"];
    const deviceId = req.headers["x-agentroam-device-id"];
    if (userId !== accountId || !sessionId || !deviceId || !safeEquals(secret, req.headers[transportHeader])) return null;
    return { userId, sessionId, deviceId, username: userId };
  };
}

function cleanHeaders(headers) {
  const connection = String(headers.connection ?? "").split(",").map(value => value.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopHeaders.has(name) && !connection.includes(name)));
}

function workspaceHeaders(req, principal, secret) {
  const headers = cleanHeaders(req.headers);
  for (const name of Object.keys(headers)) {
    if (name.startsWith("x-agentroam-") || name.startsWith("x-forwarded-") || name.startsWith("sec-websocket-")
      || ["authorization", "cookie", "forwarded", "expect"].includes(name)) delete headers[name];
  }
  headers[transportHeader] = secret;
  headers["x-agentroam-user-id"] = principal.userId;
  headers["x-agentroam-session-id"] = principal.sessionId;
  headers["x-agentroam-device-id"] = principal.deviceId;
  headers["x-forwarded-host"] = req.headers.host;
  headers["x-forwarded-proto"] = req.socket.encrypted || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  return headers;
}

function sendUnavailable(res, error) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: { message: error?.code === "WORKSPACE_LIMIT"
    ? "账号工作区已达到并发上限" : "账号工作区暂不可用，请稍后重试" } }));
}

async function defaultDocker(args, env) {
  return exec("docker", args, { timeout: 30_000, maxBuffer: 64 * 1024, ...(env && { env }) });
}

async function defaultWaitUntilReady(origin, headers) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const response = await fetch(new URL(readyPath, origin), { headers, signal: AbortSignal.timeout(800) }).catch(() => null);
    if (response?.status === 204) return;
    await response?.body?.cancel().catch(() => {});
    await delay(250);
  }
  throw new Error("Account workspace did not start");
}

export function createCloudWorkspaces({
  dataDir, image, auth, directory, sharing = null, docker = defaultDocker, waitUntilReady = defaultWaitUntilReady,
  bridgeBaseDir = process.env.AGENTROAM_CLOUD_DEVICE_BRIDGE_DIR?.trim() || "/tmp",
  limit = 12, log = console,
}) {
  if (!image || image.startsWith("-") || /\s/.test(image)) throw new Error("Invalid account workspace image");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid cloud workspace limit");
  if (!isAbsolute(bridgeBaseDir)) throw new Error("AGENTROAM_CLOUD_DEVICE_BRIDGE_DIR must be an absolute path");
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  // Docker can bind account-owned directories without making them readable by other host users.
  const containerUser = uid ? `${uid}:${gid}` : "1000:1000";
  const root = resolve(dataDir, "workspaces");
  const running = new Map();
  const instance = createHash("sha256").update(root).digest("hex").slice(0, 12);
  let closed = false;

  async function start(userId) {
    if (!accountIdPattern.test(userId)) throw new Error("Invalid account workspace ID");
    const stateDir = join(root, userId);
    await mkdir(join(stateDir, "data"), { recursive: true, mode: 0o700 });
    await mkdir(join(stateDir, "files"), { recursive: true, mode: 0o700 });
    if (!uid) {
      await chown(join(stateDir, "data"), 1000, 1000);
      await chown(join(stateDir, "files"), 1000, 1000);
    }
    await mkdir(bridgeBaseDir, { recursive: true, mode: 0o700 });
    const bridgeDir = await mkdtemp(join(bridgeBaseDir, "agentroam-device-"));
    const socketPath = join(bridgeDir, "device.sock");
    let closeBridge;
    const accountHash = createHash("sha256").update(userId).digest("hex").slice(0, 12);
    const name = `agentroam-${instance}-${accountHash}`;
    const workspaceLabel = `org.agentroam.workspace=${instance}:${userId}`;
    const secret = randomBytes(32).toString("base64url");

    async function removeContainer() {
      const existing = await docker(["ps", "-aq", "--filter", `label=${workspaceLabel}`]);
      const id = existing.stdout.trim();
      if (/^[a-f0-9]{12,64}$/.test(id)) await docker(["rm", "-f", id]);
    }

    async function removeNetwork() {
      const existing = await docker(["network", "ls", "-q", "--filter", `label=${workspaceLabel}`]);
      const id = existing.stdout.trim();
      if (/^[a-f0-9]{12,64}$/.test(id)) await docker(["network", "rm", id]);
    }

    async function stop() {
      try {
        await removeContainer();
        await removeNetwork();
      } finally {
        await closeBridge?.();
        await rm(bridgeDir, { recursive: true, force: true });
      }
    }

    try {
      await removeContainer();
      await removeNetwork();
      await docker(["network", "create", "--driver", "bridge", "--label", workspaceLabel, name]);
      closeBridge = await listenWorkspaceDeviceBridge({ socketPath, userId, auth, directory, sharing });
      if (!uid) {
        await chown(bridgeDir, 1000, 1000);
        await chown(socketPath, 1000, 1000);
      }
      const { stdout } = await docker([
        "run", "--detach", "--rm", "--init", "--name", name, "--label", workspaceLabel, "--user", containerUser,
        "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--network", name,
        "--pids-limit", "256", "--memory", "1536m", "--cpus", "2",
        "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=256m",
        "--publish", "127.0.0.1::3000",
        "--mount", `type=bind,src=${join(stateDir, "data")},dst=/data`,
        "--mount", `type=bind,src=${join(stateDir, "files")},dst=/workspace`,
        "--mount", `type=bind,src=${bridgeDir},dst=/device-bridge,readonly`,
        "--env", "AGENTROAM_CLOUD_WORKSPACE_KEY",
        "--env", `AGENTROAM_CLOUD_WORKSPACE_ACCOUNT=${userId}`,
        "--env", `AGENTROAM_CLOUD_DEVICE_SOCKET=/device-bridge/${basename(socketPath)}`,
        image,
      ], { ...process.env, AGENTROAM_CLOUD_WORKSPACE_KEY: secret });
      if (!stdout.trim()) throw new Error("Docker did not return a workspace identifier");
      const mapping = await docker(["port", name, "3000/tcp"]);
      const port = /^127\.0\.0\.1:(\d{1,5})$/.exec(mapping.stdout.trim())?.[1];
      if (!port) throw new Error("Invalid workspace port binding");
      const origin = `http://127.0.0.1:${port}`;
      await waitUntilReady(origin, {
        [transportHeader]: secret,
        "x-agentroam-user-id": userId,
        "x-agentroam-session-id": "workspace-probe",
        "x-agentroam-device-id": "workspace-probe",
      });
      return { origin, secret, stop };
    } catch (error) {
      await stop().catch(cleanupError => log.warn?.("Cloud workspace cleanup failed", cleanupError?.message));
      throw error;
    }
  }

  function get(userId) {
    if (closed) throw new Error("Cloud workspaces are stopping");
    let work = running.get(userId);
    if (work) return work;
    if (running.size >= limit) throw Object.assign(new Error("Cloud workspace limit"), { code: "WORKSPACE_LIMIT" });
    work = start(userId).catch(error => {
      running.delete(userId);
      throw error;
    });
    running.set(userId, work);
    return work;
  }

  function invalidate(userId, worker) {
    const previous = running.get(userId);
    if (!previous) return;
    const stopped = previous.then(current => current === worker ? current.stop() : undefined)
      .catch(error => log.warn?.("Cloud workspace cleanup failed", error))
      .finally(() => { if (running.get(userId) === previous) running.delete(userId); });
    return stopped;
  }

  return {
    async readSettings(userId, kind) {
      const workspace = await get(userId);
      const mcp = kind === "mcp";
      const response = await fetch(new URL(mcp ? "/api/business" : "/api/settings", workspace.origin), {
        method: mcp ? "POST" : "GET",
        body: mcp ? JSON.stringify({ method: "mcpList", args: [] }) : undefined,
        headers: {
          "content-type": "application/json",
          [transportHeader]: workspace.secret,
          "x-agentroam-user-id": userId,
          "x-agentroam-session-id": "settings-activity",
          "x-agentroam-device-id": "settings-activity",
        },
        redirect: "error", signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const result = await response.json();
      if (mcp) return Array.isArray(result) ? { mcpIds: result.map(server => server.id) } : null;
      return { profiles: result.profiles };
    },
    async adminSessions(userId, openWorkspace) {
      const pending = running.get(userId) ?? (openWorkspace ? get(userId) : null);
      if (!pending) return { rows: [], available: false, stopped: true };
      const workspace = await pending;
      const response = await fetch(new URL(workspaceAdminSessionsPath, workspace.origin), {
        headers: {
          [transportHeader]: workspace.secret,
          "x-agentroam-user-id": userId,
          "x-agentroam-session-id": "workspace-admin",
          "x-agentroam-device-id": "workspace-admin",
        }, redirect: "error", signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error("Account workspace sessions unavailable");
      return response.json();
    },
    async proxy(req, res) {
      let workspace;
      const [userId, sessionId, deviceId] = identityFields.map(name => req.headers[`x-agentroam-${name}`]);
      const principal = { userId, sessionId, deviceId };
      try {
        workspace = await get(principal.userId);
        if (res.destroyed) return;
        const upstream = request(workspace.origin, {
          method: req.method, path: req.url, headers: workspaceHeaders(req, principal, workspace.secret),
        }, incoming => {
          clearTimeout(timeout);
          const headers = cleanHeaders(incoming.headers);
          delete headers["set-cookie"];
          delete headers["clear-site-data"];
          delete headers["service-worker-allowed"];
          headers["cache-control"] = "private, no-store";
          headers["x-content-type-options"] = "nosniff";
          res.writeHead(incoming.statusCode || 502, headers);
          incoming.once("error", () => res.destroy());
          incoming.pipe(res);
        });
        const timeout = setTimeout(() => upstream.destroy(new Error("Cloud workspace response timed out")), 75_000);
        upstream.once("close", () => clearTimeout(timeout));
        upstream.once("error", error => {
          if (["ECONNREFUSED", "EPIPE"].includes(error.code) && !res.destroyed) void invalidate(principal.userId, workspace);
          sendUnavailable(res, error);
        });
        res.once("close", () => upstream.destroy());
        req.once("error", error => upstream.destroy(error));
        req.pipe(upstream);
      } catch (error) {
        log.warn?.("Cloud workspace unavailable", error?.message);
        sendUnavailable(res, error);
      }
    },

    async proxySocket(req, socket, head, principal, wss, track) {
      socket.pause();
      socket.on("error", () => socket.destroy());
      let upstream;
      let workspace;
      try {
        workspace = await get(principal.userId);
        if (socket.destroyed) return;
        upstream = new WebSocket(workspace.origin.replace(/^http/, "ws") + "/ws", {
          headers: workspaceHeaders(req, principal, workspace.secret),
          maxPayload: 1024 * 1024, handshakeTimeout: 5_000,
        });
        const pending = [];
        let pendingBytes = 0;
        const stage = (data, binary) => {
          pendingBytes += data.length;
          if (pendingBytes > 4 * 1024 * 1024 || pending.length >= 64) { upstream.terminate(); return; }
          pending.push([data, binary]);
        };
        upstream.on("message", stage);
        socket.once("close", () => upstream.terminate());
        await new Promise((resolve, reject) => {
          upstream.once("open", resolve);
          upstream.once("error", reject);
          upstream.once("close", () => reject(new Error("Workspace socket closed")));
        });
        if (socket.destroyed) return;
        wss.handleUpgrade(req, socket, head, client => {
          track(client, principal);
          // ws message handlers preserve text/binary frame kinds end to end.
          const forward = (target, source) => (data, binary) => {
            if (target.bufferedAmount > 4 * 1024 * 1024 || target.readyState !== WebSocket.OPEN) {
              source.terminate();
              return;
            }
            target.send(data, { binary }, error => { if (error) source.terminate(); });
          };
          const sendToClient = forward(client, upstream);
          upstream.off("message", stage);
          upstream.on("message", sendToClient);
          upstream.on("error", () => client.terminate());
          client.on("message", forward(upstream, client));
          client.on("error", () => upstream.terminate());
          client.once("close", () => upstream.terminate());
          upstream.once("close", () => client.terminate());
          for (const [data, binary] of pending) sendToClient(data, binary);
        });
        socket.resume();
      } catch (error) {
        upstream?.terminate();
        if (error?.code === "ECONNREFUSED" && workspace) void invalidate(principal.userId, workspace);
        if (!socket.destroyed) socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    },

    async close() {
      closed = true;
      await Promise.allSettled([...running.values()].map(async entry => (await entry).stop()));
      running.clear();
    },
  };
}

export function isCloudWorkspaceProbe(req) {
  return req.method === "GET" && req.url === readyPath;
}
