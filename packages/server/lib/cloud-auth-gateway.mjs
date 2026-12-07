import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { cloudDeviceRelayOrigin, isCloudNodeGrant } from "./cloud-node-directory.mjs";
import { renderCloudAuthPage, safeCloudNext } from "./cloud-auth-page.mjs";

export const CLOUD_AUTH_COOKIE = "customer_agent_session";
export const CLOUD_BROWSER_COOKIE = "customer_agent_device";
export const CLOUD_CSRF_COOKIE = "customer_agent_csrf";
export const CLOUD_CSRF_HEADER = "x-csrf-token";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const NATIVE_ORIGINS = new Set(["capacitor://localhost", "ionic://localhost", "http://localhost", "https://localhost"]);
const MAX_BODY = 64 * 1024;
const OAUTH_CODE_MS = 2 * 60 * 1000;
const SWEEP_MS = 1_000;
const DEFAULT_PUBLIC_RATE_LIMITS = {
  login: { limit: 30, windowMs: 15 * 60 * 1000 },
  register: { limit: 20, windowMs: 15 * 60 * 1000 },
  exchange: { limit: 40, windowMs: 15 * 60 * 1000 },
};

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function html(res, body, headers = {}) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    ...headers,
  });
  res.end(body);
}

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function parseCookies(req) {
  const result = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

function bearer(req) {
  return req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : null;
}

async function readJson(req) {
  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw fail(415, "JSON required");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw fail(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw fail(400, "Invalid JSON");
  }
}

function safeEqual(left, right) {
  const a = createHash("sha256").update(String(left)).digest();
  const b = createHash("sha256").update(String(right)).digest();
  return timingSafeEqual(a, b);
}

function loopback(req) {
  return LOOPBACK.has(req.socket.remoteAddress);
}

function directLoopback(req) {
  return loopback(req) && !req.headers["x-forwarded-for"];
}

function loopbackRedirect(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "::1") &&
      url.pathname === "/callback" && Boolean(url.port) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function pkceChallenge(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function createCloudAuthGateway({
  service,
  consoleStore = null,
  nodeDirectory = null,
  canAccessWorkspace = () => true,
  authenticateDesktop = () => false,
  trustProxy = process.env.AGENT_TRUST_TUNNEL_PROXY === "1",
  allowedOrigins = process.env.AGENT_WEB_ALLOWED_ORIGINS || "",
  setupToken = process.env.AGENT_SETUP_TOKEN || "",
  internalToken = process.env.AGENT_CLOUD_INTERNAL_TOKEN || "",
  publicRateLimits = {},
  now = () => Date.now(),
}) {
  const extraOrigins = new Set(allowedOrigins.split(",").map(value => value.trim()).filter(Boolean));
  const streams = new Map();
  const sockets = new Map();
  const oauthCodes = new Map();
  const deviceTokens = new Map();
  const proxyTrusted = req => trustProxy && loopback(req);
  const clientAddress = req => {
    const forwarded = req.headers["x-forwarded-for"];
    if (proxyTrusted(req) && typeof forwarded === "string") {
      return forwarded.split(",")[0].trim().slice(0, 200) || "unknown";
    }
    return String(req.socket.remoteAddress || "unknown").slice(0, 200);
  };
  const attempts = new Map();
  const rateLimit = (route, req) => {
    const limit = { ...DEFAULT_PUBLIC_RATE_LIMITS[route], ...publicRateLimits[route] };
    const current = now();
    const key = `${route}:${clientAddress(req)}`;
    let record = attempts.get(key);
    if (!record || record.resetAt <= current) {
      record = { count: 0, resetAt: current + limit.windowMs };
      attempts.set(key, record);
    }
    if (record.count >= limit.limit) throw fail(429, "请求过于频繁，请稍后再试");
    record.count += 1;
  };
  const protocol = req => proxyTrusted(req) && req.headers["x-forwarded-proto"] === "https"
    ? "https"
    : req.socket.encrypted ? "https" : "http";
  const requestHost = req => proxyTrusted(req)
    ? req.headers["x-forwarded-host"] || req.headers.host
    : req.headers.host;
  const originAllowed = req => {
    const origin = req.headers.origin;
    if (!origin) return false;
    return NATIVE_ORIGINS.has(origin) || origin === `${protocol(req)}://${requestHost(req)}` || extraOrigins.has(origin);
  };
  const cookie = (req, name, value, maxAge) => {
    const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Strict", `Max-Age=${maxAge}`];
    if (name === CLOUD_AUTH_COOKIE) parts.push("HttpOnly");
    if (protocol(req) === "https") parts.push("Secure");
    return parts.join("; ");
  };
  const sessionToken = req => parseCookies(req)[CLOUD_AUTH_COOKIE] || bearer(req);
  const authenticate = req => service.authenticateToken(sessionToken(req));
  const usingBearer = req => !parseCookies(req)[CLOUD_AUTH_COOKIE] && Boolean(bearer(req));
  const usingDesktopService = req => authenticateDesktop(req);
  const principal = auth => ({
    userId: auth.principal.userId,
    username: auth.principal.username,
    sessionId: auth.principal.sessionId,
    deviceId: auth.principal.deviceId,
  });
  const authHeaders = auth => ({
    "x-agentroam-user-id": auth.principal.userId,
    "x-agentroam-session-id": auth.principal.sessionId,
    "x-agentroam-device-id": auth.principal.deviceId,
    "x-agentroam-auth-kind": "account",
    ...(internalToken ? { "x-agentroam-cloud-gateway": internalToken } : {}),
  });
  const requireWriteProtection = req => {
    if (NATIVE_ORIGINS.has(req.headers.origin)) return;
    if (!originAllowed(req)) throw fail(403, "Cross-origin write denied");
  };
  const requireCsrf = (req, auth) => service.validateCsrf(auth, req.headers[CLOUD_CSRF_HEADER]);
  const requireCookieCsrf = req => {
    if (usingBearer(req)) return;
    if (!parseCookies(req)[CLOUD_AUTH_COOKIE]) return;
    let auth;
    try { auth = authenticate(req); }
    catch (error) {
      if (error?.status === 401) return;
      throw error;
    }
    requireCsrf(req, auth);
  };
  const setLoginCookies = (req, res, result) => {
    res.setHeader("set-cookie", [
      cookie(req, CLOUD_AUTH_COOKIE, result.authToken, 30 * 24 * 60 * 60),
      cookie(req, CLOUD_BROWSER_COOKIE, result.deviceId, 365 * 24 * 60 * 60),
      cookie(req, CLOUD_CSRF_COOKIE, result.csrfToken, 30 * 24 * 60 * 60),
    ]);
  };
  const clearLoginCookies = req => ({
    "set-cookie": [
      cookie(req, CLOUD_AUTH_COOKIE, "", 0),
      cookie(req, CLOUD_BROWSER_COOKIE, "", 0),
      cookie(req, CLOUD_CSRF_COOKIE, "", 0),
    ],
  });
  const active = auth => {
    try {
      service.authenticateToken(sessionTokenForAuth(auth));
      const deviceId = auth.deviceId;
      if (deviceId && deviceTokens.has(deviceId)) {
        service.authenticateDevice(deviceTokens.get(deviceId));
      }
      return true;
    } catch {
      return false;
    }
  };
  const sessionTokens = new Map();
  const sessionTokenForAuth = auth => sessionTokens.get(auth.sessionId) || "";
  const sweep = () => {
    const current = now();
    for (const [code, record] of oauthCodes) if (record.expiresAt <= current) oauthCodes.delete(code);
    for (const [deviceId, token] of deviceTokens) {
      try { service.authenticateDevice(token); }
      catch { deviceTokens.delete(deviceId); closeDeviceConnections(deviceId); }
    }
    for (const [key, record] of attempts) if (record.resetAt <= current) attempts.delete(key);
    for (const [socket, connection] of sockets) {
      if (!active(connection)) {
        sockets.delete(socket);
        socket.close(4003, "account session expired");
        socket.terminate();
      }
    }
    for (const [response, connection] of streams) {
      if (!active(connection)) {
        streams.delete(response);
        response.destroy();
      }
    }
  };
  const closeDeviceConnections = deviceId => {
    for (const [socket, connection] of sockets) {
      if (connection.deviceId !== deviceId) continue;
      sockets.delete(socket);
      socket.close(4003, "device authorization expired");
      socket.terminate();
    }
    for (const [response, connection] of streams) {
      if (connection.deviceId !== deviceId) continue;
      streams.delete(response);
      response.destroy();
    }
  };
  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();

  async function handleAuthApi(req, res, url) {
    const path = url.pathname;
    if (path === "/api/cloud-auth/status" && req.method === "GET") {
      let authenticated = false;
      try { authenticated = Boolean(authenticate(req)); } catch {}
      json(res, 200, {
        authMode: "cloud",
        needsSetup: service.needsSetup(),
        authenticated,
      });
      return true;
    }
    if (path === "/api/cloud-auth/setup" && req.method === "POST") {
      if (!directLoopback(req) && (!setupToken || !safeEqual(req.headers["x-agentroam-setup-token"] || "", setupToken))) {
        throw fail(403, "初始化只能在服务器本机完成");
      }
      const body = await readJson(req);
      const result = await service.setup(body.username || "", body.password || "", {
        ip: clientAddress(req),
        userAgent: String(req.headers["user-agent"] || ""),
        deviceId: parseCookies(req)[CLOUD_BROWSER_COOKIE],
        deviceName: String(req.headers["x-device-name"] || ""),
      });
      sessionTokens.set(result.sessionId, result.authToken);
      setLoginCookies(req, res, result);
      json(res, 201, { user: result.user, csrfToken: result.csrfToken, deviceId: result.deviceId });
      return true;
    }
    if (path === "/api/cloud-auth/login" && req.method === "POST") {
      rateLimit("login", req);
      requireWriteProtection(req);
      requireCookieCsrf(req);
      const body = await readJson(req);
      const result = await service.login(body.username || "", body.password || "", {
        ip: clientAddress(req),
        userAgent: String(req.headers["user-agent"] || ""),
        deviceId: parseCookies(req)[CLOUD_BROWSER_COOKIE],
        deviceName: String(req.headers["x-device-name"] || ""),
      });
      sessionTokens.set(result.sessionId, result.authToken);
      setLoginCookies(req, res, result);
      json(res, 200, { user: result.user, csrfToken: result.csrfToken, deviceId: result.deviceId });
      return true;
    }
    if (path === "/api/cloud-auth/register" && req.method === "POST") {
      rateLimit("register", req);
      requireWriteProtection(req);
      requireCookieCsrf(req);
      const body = await readJson(req);
      const result = await service.registerWithInvite(body.invite || "", body.username || "", body.password || "", {
        ip: clientAddress(req),
        userAgent: String(req.headers["user-agent"] || ""),
        deviceId: parseCookies(req)[CLOUD_BROWSER_COOKIE],
        deviceName: String(req.headers["x-device-name"] || ""),
      });
      sessionTokens.set(result.sessionId, result.authToken);
      setLoginCookies(req, res, result);
      json(res, 201, { user: result.user, csrfToken: result.csrfToken, deviceId: result.deviceId });
      return true;
    }
    if (path === "/api/cloud-auth/oauth/exchange" && req.method === "POST") {
      rateLimit("exchange", req);
      const body = await readJson(req);
      const record = oauthCodes.get(body.code);
      if (!record || record.expiresAt <= now() || record.installationId !== body.installationId ||
          !safeEqual(pkceChallenge(body.codeVerifier || ""), record.challenge)) {
        throw fail(403, "授权码无效或已过期");
      }
      oauthCodes.delete(body.code);
      const registration = service.registerDevice(record.userId, {
        installationId: body.installationId,
        name: body.deviceName,
        platform: body.platform,
        capabilities: body.capabilities,
      });
      deviceTokens.set(registration.device.id, registration.token);
      json(res, 201, {
        deviceId: registration.device.id,
        nodeId: registration.device.id,
        deviceToken: registration.token,
        accountId: record.userId,
        device: publicDevice(registration.device),
      });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self" && req.method === "DELETE") {
      const token = bearer(req);
      const device = service.authenticateDevice(token);
      const revoked = service.revokeDevice(device.userId, device.id);
      if (revoked) {
        deviceTokens.delete(device.id);
        closeDeviceConnections(device.id);
      }
      json(res, revoked ? 200 : 404, revoked ? { revoked: true } : { error: { code: "NOT_FOUND", message: "设备不存在" } });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self/browser-status" && req.method === "POST") {
      const device = service.authenticateDevice(bearer(req));
      const body = await readJson(req);
      const active = typeof body.sessionId === "string" && nodeDirectory?.browserActive(device.userId, body.sessionId);
      json(res, 200, { active: Boolean(active) });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self/claim" && req.method === "POST") {
      const device = service.authenticateDevice(bearer(req));
      const body = await readJson(req);
      const command = isCloudNodeGrant(body.grant) && nodeDirectory?.claim(device, body.grant);
      if (!command || command.action === "browser" && !nodeDirectory.browserActive(device.userId, command.sessionId)) {
        throw fail(404, "设备调用已失效");
      }
      json(res, 200, { deviceId: device.id, accountId: device.userId, command });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self/heartbeat" && req.method === "POST") {
      const device = service.authenticateDevice(bearer(req));
      if (nodeDirectory) {
        const body = await readJson(req);
        const origin = cloudDeviceRelayOrigin(device.id, body.origin);
        const catalog = Array.isArray(body.catalog?.agents) && Array.isArray(body.catalog?.projects)
          && Array.isArray(body.catalog?.sessions) && body.catalog.sessions.length <= 300 ? body.catalog : null;
        nodeDirectory.update(device, origin, origin ? catalog : null);
      }
      json(res, 200, {
        accountId: device.userId,
        device: publicDevice(device),
      });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self" && req.method === "GET") {
      const device = service.authenticateDevice(bearer(req));
      json(res, 200, {
        accountId: device.userId,
        device: publicDevice(device),
        relayOrigin: process.env.AGENTROAM_CLOUD_RELAY_URL || "https://connect.kaiwuyouwei.com",
      });
      return true;
    }
    return false;
  }

  async function handleAuthenticatedApi(req, res, url, auth) {
    const path = url.pathname;
    if (path === "/api/cloud-auth/logout" && req.method === "POST") {
      requireWriteProtection(req);
      requireCsrf(req, auth);
      service.logout(sessionToken(req));
      sessionTokens.delete(auth.principal.sessionId);
      sweep();
      json(res, 200, { ok: true }, clearLoginCookies(req));
      return true;
    }
    if (path === "/api/cloud-auth/invites" && req.method === "POST") {
      requireWriteProtection(req);
      requireCsrf(req, auth);
      const body = await readJson(req);
      const invite = service.createInvite(auth.principal.userId, body.expiresAt);
      json(res, 201, invite);
      return true;
    }
    if (path === "/api/cloud-auth/devices" && req.method === "GET") {
      json(res, 200, { devices: service.listDevices(auth.principal.userId).map(publicDevice) });
      return true;
    }
    if (path === "/api/cloud-auth/devices" && req.method === "POST") {
      requireWriteProtection(req);
      requireCsrf(req, auth);
      const body = await readJson(req);
      const registration = service.registerDevice(auth.principal.userId, body);
      json(res, 201, {
        deviceId: registration.device.id,
        nodeId: registration.device.id,
        deviceToken: registration.token,
        device: publicDevice(registration.device),
      });
      return true;
    }
    const revoke = /^\/api\/cloud-auth\/devices\/([^/]+)$/.exec(path);
    if (revoke && req.method === "DELETE") {
      requireWriteProtection(req);
      requireCsrf(req, auth);
      const revoked = service.revokeDevice(auth.principal.userId, decodeURIComponent(revoke[1]));
      if (!revoked) throw fail(404, "设备不存在");
      deviceTokens.delete(decodeURIComponent(revoke[1]));
      closeDeviceConnections(decodeURIComponent(revoke[1]));
      sweep();
      json(res, 200, { revoked: true });
      return true;
    }
    if (path === "/api/web-console/bootstrap" && req.method === "GET") {
      const rawSessionToken = sessionToken(req);
      let csrfToken = parseCookies(req)[CLOUD_CSRF_COOKIE] || "";
      try {
        service.validateCsrf(auth, csrfToken);
      } catch {
        csrfToken = service.refresh(rawSessionToken).csrfToken;
      }
      const ws = service.issueWsNonce(rawSessionToken);
      const userId = auth.principal.userId;
      json(res, 200, {
        authMode: "cloud",
        user: { id: userId, username: auth.principal.username },
        deviceId: auth.principal.deviceId,
        wsNonce: ws.nonce,
        wsNonceExpiresAt: Date.parse(ws.expiresAt),
        csrfToken,
        tabs: consoleStore?.listTabs(userId) ?? [],
        preferences: consoleStore?.getPreferences(userId) ?? null,
        deviceState: consoleStore?.getDeviceState(userId, auth.principal.deviceId) ?? null,
      }, {
        "set-cookie": [
          cookie(req, CLOUD_AUTH_COOKIE, rawSessionToken, 30 * 24 * 60 * 60),
          ...(parseCookies(req)[CLOUD_CSRF_COOKIE] === csrfToken
            ? []
            : [cookie(req, CLOUD_CSRF_COOKIE, csrfToken, 30 * 24 * 60 * 60)]),
        ],
      });
      return true;
    }
    return false;
  }

  function publicDevice(device) {
    return {
      id: device.id,
      nodeId: device.id,
      name: device.name,
      platform: device.platform,
      capabilities: device.capabilities,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      online: Date.now() - Date.parse(device.lastSeenAt) < 45_000,
      revokedAt: device.revokedAt,
    };
  }

  return {
    async handle(req, res) {
      delete req.headers["x-agentroam-user-id"];
      delete req.headers["x-agentroam-session-id"];
      delete req.headers["x-agentroam-device-id"];
      delete req.headers["x-agentroam-auth-kind"];
      delete req.headers["x-agentroam-cloud-gateway"];
      try {
        const url = new URL(req.url || "/", "http://gateway.local");
        const path = url.pathname;
        if (usingDesktopService(req) && (
          req.method === "GET" && path === "/api/agent/model" ||
          req.method === "POST" && (path === "/api/internal/todo-bootstrap" || path === "/api/collaboration")
        )) return false;
        if (await handleAuthApi(req, res, url)) return true;
        if (path === "/api/client-logs" && req.method === "POST") return false;
        if (path === "/login" || path === "/register" || path === "/auth/device") {
          if (path === "/auth/device" && req.method === "GET") {
            const callback = url.searchParams.get("callback") || "";
            const challenge = url.searchParams.get("code_challenge") || "";
            const state = url.searchParams.get("state") || "";
            const installationId = url.searchParams.get("installation_id") || "";
            if (!loopbackRedirect(callback) || !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
                !/^[A-Za-z0-9_-]{16,200}$/.test(state) || !installationId) {
              throw fail(400, "设备登录参数无效");
            }
            let auth = null;
            try { auth = authenticate(req); } catch {}
            if (auth) {
              const code = randomBytes(32).toString("base64url");
              oauthCodes.set(code, {
                userId: auth.principal.userId,
                installationId,
                challenge,
                callback,
                expiresAt: now() + OAUTH_CODE_MS,
              });
              const redirect = new URL(callback);
              redirect.searchParams.set("code", code);
              redirect.searchParams.set("state", state);
              res.writeHead(302, { location: redirect.toString(), "cache-control": "no-store" });
              res.end();
              return true;
            }
          }
          const mode = path === "/register" ? "register" : service.needsSetup() ? "setup" : "login";
          html(res, renderCloudAuthPage({
            mode,
            invite: url.searchParams.get("invite") || "",
            next: path === "/auth/device" ? req.url : safeCloudNext(url.searchParams.get("next")),
          }));
          return true;
        }
        let auth = null;
        try { auth = authenticate(req); } catch {}
        if (!auth) {
          if (path.startsWith("/api/")) {
            if (path.startsWith("/api/cloud-auth/")) throw fail(401, "请先登录");
            throw fail(401, "请先登录");
          }
          if (req.method === "GET" && (req.headers.accept || "").includes("text/html")) {
            html(res, renderCloudAuthPage({
              mode: service.needsSetup() ? "setup" : "login",
              next: path === "/" ? "/web" : req.url,
            }));
            return true;
          }
          throw fail(401, "请先登录");
        }
        sessionTokens.set(auth.principal.sessionId, sessionToken(req));
        if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
          if (!usingDesktopService(req)) {
            requireWriteProtection(req);
            if (!usingBearer(req)) requireCsrf(req, auth);
          }
        }
        if (!canAccessWorkspace(auth.principal.userId) && !path.startsWith("/api/cloud-auth/")
          && !(path === "/api/cloud-devices" || path.startsWith("/api/cloud-devices/"))
          && path !== "/api/web-console/bootstrap") {
          throw fail(403, "此服务器的 Bot 工作区未授权给当前账号");
        }
        Object.assign(req.headers, authHeaders(auth));
        if (["GET", "HEAD"].includes(req.method)) {
          streams.set(res, {
            sessionId: auth.principal.sessionId,
            ...(auth.principal.deviceId ? { deviceId: auth.principal.deviceId } : {}),
          });
          res.once("close", () => streams.delete(res));
        }
        return await handleAuthenticatedApi(req, res, url, auth);
      } catch (cause) {
        const status = Number(cause?.status) || (cause?.code === "INVALID_CSRF" ? 403 : 500);
        json(res, status, {
          error: {
            code: cause?.code || (status === 500 ? "INTERNAL" : "REQUEST_FAILED"),
            message: status === 500 ? "认证服务暂时不可用" : cause?.message || "请求失败",
          },
        });
        return true;
      }
    },
    authenticateUpgrade(req) {
      try {
        if (!originAllowed(req)) return null;
        const token = sessionToken(req);
        if (!canAccessWorkspace(service.authenticateToken(token).principal.userId)) return null;
        const nonce = new URL(req.url || "/", "http://gateway.local").searchParams.get("nonce");
        const value = service.consumeWsNonce(token, nonce);
        sessionTokens.set(value.sessionId, token);
        return value;
      } catch {
        return null;
      }
    },
    track(ws, auth) {
      sockets.set(ws, {
        sessionId: auth.sessionId,
        ...(auth.deviceId ? { deviceId: auth.deviceId } : {}),
      });
      ws.once("close", () => sockets.delete(ws));
    },
    active(auth) {
      return active(auth);
    },
    close() {
      clearInterval(timer);
      for (const ws of sockets.keys()) ws.terminate();
      for (const stream of streams.keys()) stream.destroy();
      oauthCodes.clear();
      deviceTokens.clear();
      streams.clear();
      sockets.clear();
      sessionTokens.clear();
    },
  };
}
