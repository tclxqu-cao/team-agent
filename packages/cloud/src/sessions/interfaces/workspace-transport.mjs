import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { REMOTE_DESKTOP_CONNECTION_PATH } from "@agent/core/browser";
import { isCloudNodeGrant } from "../../devices/domain/relay-address.mjs";
import { lanWorkspacePath } from "../../devices/domain/lan-route.mjs";
import { connectLanWorkspace, requestLanWorkspace } from "../../devices/infrastructure/lan-workspace.mjs";

export const desktopWorkspacePath = "/api/desktop/workspace";
export const browserCloudWorkspacePath = "/api/web-console/server-workspace";
export const accountWorkspacePath = "/api/cloud-auth/devices/self/workspace";
export const nodeWorkspacePath = "/api/cloud-node/workspace";
const grantHeader = "x-agentroam-workspace-grant";
const id = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const scopePattern = new RegExp(`^/(${id})/(cloud|${id})(/api/.*)$`);
const methods = new Set(["GET", "POST", "PATCH", "DELETE"]);
const workspaceApi = /^\/api\/(?:sessions|session-images|agent-workspaces|projects|todos)(?:\/|$)|^\/api\/(?:collaboration|session-views|personal-agent|calendar)$|^\/api\/agent\/(?:model|models|runtime-health|run|stream|steer|abort|answer|composer|attachments)$/;
const settingsApi = {
  GET: new Set(["/api/settings", "/api/web-console/computer-settings", "/api/desktop-unlock"]),
  POST: new Set(["/api/settings", "/api/settings/magpie/models", "/api/settings/model-quotas", "/api/business"]),
  PATCH: new Set(["/api/settings/magpie/models", "/api/web-console/computer-settings"]),
};
const computerDirectoryApi = "/api/web-console/computers";
const readOnlyApi = /^\/api\/(?:notifications(?:\/stream)?|workspace-changes\/head)$/;

export function isWorkspaceOperation(method, path) {
  if (!methods.has(method) || typeof path !== "string" || path.length > 8192 || /[\\#\u0000-\u0020\u007f]/.test(path)) return false;
  if (method === "GET" && path === REMOTE_DESKTOP_CONNECTION_PATH) return true;
  const pathname = path.split("?", 1)[0];
  if (!pathname.startsWith("/api/") || pathname !== new URL(path, "http://localhost").pathname) return false;
  return workspaceApi.test(pathname) || pathname === computerDirectoryApi || settingsApi[method]?.has(pathname) === true
    || (method === "GET" && readOnlyApi.test(pathname))
    || (method === "POST" && /^\/api\/notifications\/[^/]+\/ack$/.test(pathname));
}

export function readWorkspaceScope(url, prefix) {
  const match = scopePattern.exec(url.slice(prefix.length));
  return match ? { accountId: match[1], target: match[2], path: match[3] } : null;
}

export function workspaceError(res, status, message) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: { message } }));
}

export async function forwardWorkspace(req, res, url, credentials, request = fetch) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  const timeout = setTimeout(abort, 75_000);
  try {
    const headers = { ...credentials };
    for (const name of ["content-type", "last-event-id"]) {
      if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
    }
    const upstream = await request(url, {
      method: req.method, headers, redirect: "error", signal: controller.signal,
      ...req.method !== "GET" && { body: Readable.toWeb(req), duplex: "half" },
    });
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "cache-control": "no-store",
    });
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
    else res.end();
  } finally {
    clearTimeout(timeout);
    res.off("close", abort);
  }
}

export function createWorkspaceLanRouter({ request = fetch, connect = connectLanWorkspace } = {}) {
  const unavailable = new Map();
  return async (account, scope, method, signal) => {
    const routeKey = `${account.serverUrl}/${account.nodeId}/${scope.target}`;
    const now = Date.now();
    if (unavailable.get(routeKey) > now || signal.aborted) return null;
    const reply = await request(new URL(lanWorkspacePath, account.serverUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${account.token}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: scope.target, method, path: scope.path }),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(1_200)]),
    }).then(response => response.ok ? response.json() : null).catch(() => null);
    if (signal.aborted) return null;
    const direct = isCloudNodeGrant(reply?.grant) ? await connect(reply.route, { signal }) : null;
    if (direct) return { ...direct, grant: reply.grant };
    if (unavailable.size >= 64) unavailable.delete(unavailable.keys().next().value);
    unavailable.set(routeKey, now + 5_000);
    return null;
  };
}

export async function forwardDesktopWorkspace(req, res, { authenticate, readAccount, request, selectLan }) {
  if (!authenticate(req)) return workspaceError(res, 403, "桌面服务未授权");
  const scope = readWorkspaceScope(req.url, desktopWorkspacePath);
  if (!scope || !isWorkspaceOperation(req.method, scope.path)) return workspaceError(res, 404, "该操作不支持设备切换");
  try {
    const account = await readAccount();
    if (!account || account.accountId !== scope.accountId) return workspaceError(res, 401, "服务器账号已退出或已切换");
    if (selectLan && scope.target !== "cloud" && scope.target !== account.nodeId
      && req.headers["x-agentroam-relay-only"] !== "1") {
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once("close", abort);
      try {
        const direct = await selectLan(account, scope, req.method, controller.signal);
        if (direct) {
          try {
            await forwardWorkspace(req, res, new URL(nodeWorkspacePath, direct.origin), { [grantHeader]: direct.grant },
              async (url, options) => {
                const reply = await requestLanWorkspace(direct.socket, url, options);
                if (scope.path !== REMOTE_DESKTOP_CONNECTION_PATH || !reply.ok) return reply;
                const body = await reply.json();
                return Response.json({ nonce: body.nonce, lan: { origin: direct.origin, certificate: direct.certificate } });
              });
          } catch {
            // After a write starts, a broken connection does not prove that B
            // failed to apply the operation. Let the caller check B first.
            if (req.method !== "GET") {
              return workspaceError(res, 502, "与目标电脑连接中断，请刷新确认操作结果");
            }
            if (res.headersSent) { res.destroy(); return; }
          } finally {
            direct.socket.destroy();
          }
          if (res.writableEnded || res.destroyed) return;
        }
        if (controller.signal.aborted) return;
      } finally {
        res.off("close", abort);
      }
    }
    await forwardAccountWorkspace(req, res, account, scope.target, scope.path, request);
  } catch {
    workspaceError(res, 502, "无法连接服务器账号工作区或所选电脑");
  }
}

function forwardAccountWorkspace(req, res, account, target, path, request) {
  const url = new URL(`${accountWorkspacePath}/${account.accountId}/${target}${path}`, account.serverUrl);
  return forwardWorkspace(req, res, url, { authorization: `Bearer ${account.token}` }, request);
}

export async function forwardBrowserCloudWorkspace(req, res, { grant, readAccount, request }) {
  if (!grant) return workspaceError(res, 403, "请通过服务器账号连接这台电脑");
  const path = req.url.slice(browserCloudWorkspacePath.length);
  const listDevices = req.method === "GET" && path === "/devices";
  if (!listDevices && (!isWorkspaceOperation(req.method, path) || path.split("?", 1)[0] === REMOTE_DESKTOP_CONNECTION_PATH)) {
    return workspaceError(res, 404, "该操作不支持服务器工作区");
  }
  try {
    const account = await readAccount();
    if (!account || account.accountId !== grant.accountId || account.nodeId !== grant.nodeId) {
      return workspaceError(res, 401, "服务器账号已退出或已切换");
    }
    if (listDevices) return await writeBrowserDeviceDirectory(res, account, request);
    await forwardAccountWorkspace(req, res, account, "cloud", path, request);
  } catch {
    workspaceError(res, 502, "无法连接服务器账号工作区");
  }
}

async function writeBrowserDeviceDirectory(res, account, request = fetch) {
  const response = await request(new URL("/api/cloud-auth/devices/self/directory", account.serverUrl), {
    headers: { authorization: `Bearer ${account.token}` }, redirect: "error", signal: AbortSignal.timeout(6_000),
  });
  if (!response.ok) return workspaceError(res, response.status, "无法读取账号下的电脑");
  const { devices } = await response.json();
  const directory = devices.map(({ id, name, online, origin }) => ({ id, name, online: Boolean(online && origin) }));
  if (res.destroyed) return;
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ deviceId: account.nodeId, devices: directory }));
}

export async function forwardAccountDeviceWorkspace(req, res, { directory, source, target, path, origin, request }) {
  const grant = directory.issue(source.userId, target, {
    action: "desktop-workspace", sourceDeviceId: source.id, method: req.method, path,
  });
  try {
    await forwardWorkspace(req, res, new URL(nodeWorkspacePath, origin), { [grantHeader]: grant }, request);
  } finally {
    directory.discard(grant);
  }
}

export async function forwardNodeWorkspace(req, res, { readAccount, locked, localOrigin, localHeaders, remoteDesktop, request = fetch }) {
  const grant = req.headers[grantHeader];
  if (req.url !== nodeWorkspacePath || !isCloudNodeGrant(grant)) return workspaceError(res, 404, "设备请求不存在");
  try {
    const account = await readAccount();
    if (!account) return workspaceError(res, 404, "电脑未绑定服务器账号");
    if (locked()) return workspaceError(res, 423, "目标电脑已关闭远程访问");
    const claimed = await request(new URL("/api/cloud-auth/devices/self/claim", account.serverUrl), {
      method: "POST", headers: { authorization: `Bearer ${account.token}`, "content-type": "application/json" },
      body: JSON.stringify({ grant }), redirect: "error", signal: AbortSignal.timeout(6_000),
    });
    if (!claimed.ok) return workspaceError(res, 403, "设备请求已失效");
    const { accountId, deviceId, command } = await claimed.json();
    if (accountId !== account.accountId || deviceId !== account.nodeId || command?.action !== "desktop-workspace"
        || command.method !== req.method || !isWorkspaceOperation(req.method, command.path)) {
      return workspaceError(res, 403, "设备请求与目标不匹配");
    }
    if (locked()) return workspaceError(res, 423, "目标电脑已关闭远程访问");
    if (command.path === REMOTE_DESKTOP_CONNECTION_PATH) {
      if (!remoteDesktop) return workspaceError(res, 404, "目标电脑暂不支持远程桌面标签");
      return remoteDesktop(res, { accountId, deviceId, sourceDeviceId: command.sourceDeviceId });
    }
    await forwardWorkspace(req, res, new URL(command.path, localOrigin), localHeaders(), request);
  } catch {
    workspaceError(res, 502, "目标电脑工作区暂不可用");
  }
}
