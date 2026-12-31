import { openRoomStream } from "./rooms-stream.mjs";
import { renderRooms } from "./rooms-page.mjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { REMOTE_DESKTOP_CONNECTION_PATH } from "@agent/core/browser";
import { cloudDeviceRelayOrigin, isCloudNodeGrant, phoneConnection } from "../../devices/application/relay-policy.js";
import { lanWorkspacePath, readLanRoute } from "../../devices/domain/lan-route.mjs";
import { renderCloudAccountHome, renderCloudAuthPage, renderCloudDeviceAccessPage, renderCloudPhonePage, safeCloudNext } from "./auth-pages.mjs";
import { readArtwork } from "./artwork/inline.mjs" with { type: "macro" };
import { observeConfiguration } from "./configuration-activity.mjs";
import { renderAccountActivityPage, renderCloudAdminPage } from "../../admin/interfaces/page.mjs";
import { createPhoneVerification } from "../application/phone-verification.mjs";
import { normalizePhone } from "../domain/phone-number.mjs";
import { configuredPhoneSender } from "../infrastructure/sms-sender.mjs";
import { readAccountDevices } from "../../devices/application/device-router.mjs";
import { createCloudDeviceHttp } from "../../devices/interfaces/cloud-device-http";
import { accountWorkspacePath, forwardAccountDeviceWorkspace, isWorkspaceOperation, readWorkspaceScope, workspaceError } from "../../sessions/interfaces/workspace-transport.mjs";

export const CLOUD_AUTH_COOKIE = "customer_agent_session";
export const CLOUD_BROWSER_COOKIE = "customer_agent_device";
export const CLOUD_CSRF_COOKIE = "customer_agent_csrf";
export const CLOUD_CSRF_HEADER = "x-csrf-token";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const NATIVE_ORIGINS = new Set(["capacitor://localhost", "ionic://localhost", "http://localhost", "https://localhost"]);
const MAX_BODY = 64 * 1024;
const OAUTH_CODE_MS = 2 * 60 * 1000;
const SWEEP_MS = 1_000;
const authArtwork = new Map([
  ["/account/ink-hills.webp", Buffer.from(readArtwork("ink-hills.webp"), "base64")],
  ["/account/ink-hills-mobile.webp", Buffer.from(readArtwork("ink-hills-mobile.webp"), "base64")],
]);
const DEFAULT_PUBLIC_RATE_LIMITS = {
  joinRoom: { limit: 30, windowMs: 60 * 1000 },
  chat: { limit: 90, windowMs: 60 * 1000 },
  login: { limit: 30, windowMs: 15 * 60 * 1000 },
  register: { limit: 20, windowMs: 15 * 60 * 1000 },
  phoneSend: { limit: 12, windowMs: 60 * 60 * 1000 },
  exchange: { limit: 40, windowMs: 15 * 60 * 1000 },
};

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function html(res, body, status = 200) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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

async function readJson(req, limit = MAX_BODY) {
  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw fail(415, "JSON required");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail(413, "Request too large");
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
  sharing = null,
  adminData = null,
  canAccessWorkspace = () => true,
  authenticateDesktop = () => false,
  forwardWorkspaceAccount,
  readWorkspaceSettings,
  workspaceDeviceRequest,
  trustProxy = process.env.AGENT_TRUST_TUNNEL_PROXY === "1",
  allowedOrigins = process.env.AGENT_WEB_ALLOWED_ORIGINS || "",
  setupToken = process.env.AGENT_SETUP_TOKEN || "",
  internalToken = process.env.AGENT_CLOUD_INTERNAL_TOKEN || "",
  passwordSignup = process.env.AGENTROAM_CLOUD_PASSWORD_SIGNUP,
  sendPhoneCode = configuredPhoneSender(),
  publicRateLimits = {},
  now = () => Date.now(),
  standalone = false,
  hasWorkspaces = false,
}) {
  const extraOrigins = new Set(allowedOrigins.split(",").map(value => value.trim()).filter(Boolean));
  const phoneVerification = sendPhoneCode ? createPhoneVerification({ send: sendPhoneCode, now }) : null;
  const passwordSignupAllowed = req => !service.needsSetup()
    && (passwordSignup === "1" || (passwordSignup !== "0" && directLoopback(req)));
  const streams = new Map();
  const sockets = new Map();
  const oauthCodes = new Map();
  const deviceTokens = new Map();
  const proxyTrusted = req => trustProxy && loopback(req);
  const clientAddress = req => {
    const forwarded = req.headers["x-forwarded-for"];
    if (proxyTrusted(req) && typeof forwarded === "string") {
      const address = forwarded.split(",").at(-1).trim();
      if (isIP(address)) return address;
    }
    return String(req.socket.remoteAddress || "unknown").slice(0, 200);
  };
  const trackLogin = (req, res, source, username, operation = "密码登录") => {
    const ip = clientAddress(req);
    let accountId = null;
    res.once("finish", () => {
      record({ userId: accountId, category: "login", operation, source, ip, status: res.statusCode }, username);
    });
    return id => { accountId = id; };
  };
  function record(event, username) {
    try {
      if (!event.userId && typeof username === "string" && username.length <= 128) {
        event.userId = service.accountIdForLogin(username);
      }
      service.recordActivity(event);
    }
    catch { console.error("Failed to persist account activity"); }
  }
  const configuration = (req, res, userId, source, operation) => {
    const ip = clientAddress(req);
    res.once("finish", () => record({ userId, category: "configuration", operation, source, ip, status: res.statusCode }));
  };
  const workspaceActivity = async (req, res, userId, source, path, cloud = true) => {
    const ip = clientAddress(req);
    await observeConfiguration(req, res, path, operation => {
      record({ userId, category: "configuration", operation, source, ip, status: res.statusCode });
    }, cloud && readWorkspaceSettings ? kind => readWorkspaceSettings(userId, kind) : null);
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
  const revokeDevice = (userId, deviceId) => {
    const device = service.listDevices(userId).find(candidate => candidate.id === deviceId);
    if (!device || !service.revokeDevice(userId, deviceId)) return false;
    deviceTokens.delete(deviceId);
    closeDeviceConnections(deviceId);
    for (const [code, grant] of oauthCodes) {
      if (grant.userId === userId && grant.installationId === device.installationId) oauthCodes.delete(code);
    }
    nodeDirectory?.removeDevice(userId, deviceId);
    return true;
  };
  const deviceHttp = standalone && nodeDirectory ? createCloudDeviceHttp({
    accountCloudDevices: userId => readAccountDevices(service, nodeDirectory, userId),
    listDevices: userId => service.listDevices(userId),
    issueGrant: (userId, deviceId, command) => nodeDirectory.issue(userId, deviceId, command),
    // The account gateway has already checked the origin and CSRF token.
    checkSharedWrite: request => request.headers.get("content-type")?.toLowerCase().startsWith("application/json")
      ? null : Response.json({ error: "JSON required" }, { status: 415 }),
  }) : null;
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
    if (path === "/api/cloud-auth/devices/account" && req.method === "GET") {
      json(res, 200, { signupMethods: { password: passwordSignupAllowed(req), phone: Boolean(phoneVerification) && !service.needsSetup() } });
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
      trackLogin(req, res, "网页", body.username, "初始化登录")(result.user.id);
      sessionTokens.set(result.sessionId, result.authToken);
      setLoginCookies(req, res, result);
      json(res, 201, { user: result.user, csrfToken: result.csrfToken, deviceId: result.deviceId });
      return true;
    }
    if (path === "/api/cloud-auth/login" && req.method === "POST") {
      requireWriteProtection(req);
      requireCookieCsrf(req);
      const body = await readJson(req);
      const loggedIn = trackLogin(req, res, "网页", body?.username);
      rateLimit("login", req);
      if (typeof body?.username !== "string" || typeof body.password !== "string") throw fail(400, "请输入用户名和密码");
      const result = await service.login(body.username, body.password, {
        ip: clientAddress(req),
        userAgent: String(req.headers["user-agent"] || ""),
        deviceId: parseCookies(req)[CLOUD_BROWSER_COOKIE],
        deviceName: String(req.headers["x-device-name"] || ""),
      });
      loggedIn(result.user.id);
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
      trackLogin(req, res, "网页", body.username, "注册登录")(result.user.id);
      sessionTokens.set(result.sessionId, result.authToken);
      setLoginCookies(req, res, result);
      json(res, 201, { user: result.user, csrfToken: result.csrfToken, deviceId: result.deviceId });
      return true;
    }
    if ((path === "/api/cloud-auth/devices/login" || path === "/api/cloud-auth/devices/account") && req.method === "POST") {
      if (req.headers.origin || (protocol(req) !== "https" && !directLoopback(req))) {
        throw fail(403, "桌面登录需要通过本地网关连接 HTTPS 服务器");
      }
      const body = await readJson(req);
      const operation = path.endsWith("/login") ? "login" : body?.operation;
      const register = operation === "register-phone" || operation === "register-password";
      const phoneLogin = operation === "login-phone" || operation === "register-phone";
      rateLimit(operation === "send-phone-code" ? "phoneSend" : register ? "register" : "login", req);
      const installationId = typeof body?.installationId === "string" ? body.installationId.trim() : "";
      if (!/^[A-Za-z0-9._:-]{8,200}$/.test(installationId)) throw fail(400, "设备安装信息不完整");
      if (operation === "send-phone-code") {
        if (!phoneVerification || service.needsSetup()) throw fail(503, "服务器未启用短信验证码");
        if (body.purpose !== "login" && body.purpose !== "register") throw fail(400, "验证码用途无效");
        json(res, 200, await phoneVerification.send(normalizePhone(body.phone), installationId, body.purpose));
        return true;
      }
      if (typeof body?.deviceName !== "string" || !body.deviceName.trim() || body.deviceName.trim().length > 80 ||
          typeof body.platform !== "string" || !body.platform.trim() || body.platform.trim().length > 40) {
        throw fail(400, "设备安装信息不完整");
      }
      const device = { installationId, name: body.deviceName, platform: body.platform, capabilities: ["agent-sessions", "computer-use"] };
      let registration, loggedIn;
      if (phoneLogin) {
        if (!phoneVerification || service.needsSetup()) throw fail(503, "服务器未启用短信验证码");
        const phone = normalizePhone(body.phone);
        loggedIn = trackLogin(req, res, "桌面端", `phone:${phone}`, register ? "注册登录" : "短信登录");
        phoneVerification.consume(phone, installationId, register ? "register" : "login", body.code);
        registration = await service.connectVerifiedPhoneDevice(phone, register, device);
      } else if (operation === "login" || operation === "register-password") {
        loggedIn = trackLogin(req, res, "桌面端", body.username, register ? "注册登录" : "密码登录");
        if (typeof body.username !== "string" || !body.username.trim() || typeof body.password !== "string" || !body.password) {
          throw fail(400, "请输入用户名和密码");
        }
        if (operation === "register-password") {
          if (!passwordSignupAllowed(req)) throw fail(403, "服务器未开放用户名注册");
          registration = await service.registerDeviceAccount(body.username, body.password, device);
        } else registration = await service.loginDevice(body.username, body.password, clientAddress(req), device);
      } else throw fail(400, "账号操作无效");
      loggedIn(registration.device.userId);
      configuration(req, res, registration.device.userId, "桌面端", "授权设备");
      json(res, 200, {
        deviceToken: registration.token, deviceId: registration.device.id, nodeId: registration.device.id,
        accountId: registration.device.userId, displayName: service.accountDisplayName(registration.device.userId),
      });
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
      trackLogin(req, res, "客户端", null, "授权码登录")(record.userId);
      configuration(req, res, record.userId, "客户端", "授权设备");
      json(res, 201, {
        deviceId: registration.device.id,
        nodeId: registration.device.id,
        deviceToken: registration.token,
        accountId: record.userId,
        displayName: service.accountDisplayName(record.userId),
        device: publicDevice(registration.device),
      });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self" && req.method === "DELETE") {
      const token = bearer(req);
      const device = service.authenticateDevice(token);
      configuration(req, res, device.userId, "桌面端", "撤销设备");
      const revoked = revokeDevice(device.userId, device.id);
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
    if (path === "/api/cloud-auth/devices/self/browser-logout" && req.method === "POST") {
      const device = service.authenticateDevice(bearer(req));
      const body = await readJson(req);
      if (typeof body.sessionId !== "string" || body.sessionId.length > 128) throw fail(400, "浏览器会话无效");
      if (!nodeDirectory) throw fail(503, "设备目录暂不可用");
      if (nodeDirectory.revokeBrowser(device.userId, body.sessionId)) sessionTokens.delete(body.sessionId);
      sweep();
      json(res, 200, { ok: true });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self/claim" && req.method === "POST") {
      const device = service.authenticateDevice(bearer(req));
      const body = await readJson(req);
      const command = isCloudNodeGrant(body.grant) && nodeDirectory?.claim(device, body.grant);
      if (!command || command.action === "browser" && !nodeDirectory.browserActive(device.userId, command.sessionId)
        || command.action === "desktop-workspace" && !service.listDevices(device.userId).some(source => source.id === command.sourceDeviceId && !source.revokedAt)) {
        throw fail(404, "设备调用已失效");
      }
      json(res, 200, { deviceId: device.id, accountId: device.userId, command });
      return true;
    }
    if (path === "/api/cloud-auth/devices/self/heartbeat" && req.method === "POST") {
      const body = nodeDirectory ? await readJson(req) : null;
      const device = service.authenticateDevice(bearer(req));
      if (nodeDirectory && body) {
        const origin = cloudDeviceRelayOrigin(device.id, body.origin);
        const catalog = Array.isArray(body.catalog?.agents) && Array.isArray(body.catalog?.projects)
          && Array.isArray(body.catalog?.sessions) && body.catalog.sessions.length <= 300 ? body.catalog : null;
        nodeDirectory.update(device, origin, origin ? catalog : null, readLanRoute(body.lanRoute));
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
    if (path === "/api/cloud-auth/devices/self/directory" && req.method === "GET") {
      const { userId } = service.authenticateDevice(bearer(req));
      const deviceRoutes = new Map(nodeDirectory ? readAccountDevices(service, nodeDirectory, userId)
        .map(device => [device.id, device]) : []);
      const devices = service.listDevices(userId).filter(device => !device.revokedAt).map(device => {
        const route = deviceRoutes.get(device.id);
        return { id: device.id, name: device.name, online: Boolean(route?.online || nodeDirectory?.readLanRoute(userId, device.id)), origin: route?.origin ?? undefined,
          sessions: (route?.catalog?.sessions ?? []).slice(0, 30).filter(session => session && typeof session.id === "string").map(session => ({
            id: session.id.slice(0, 400), title: typeof session.title === "string" ? session.title.slice(0, 100) : "",
            agentType: typeof session.agentType === "string" ? session.agentType.slice(0, 40) : "",
          })) };
      });
      json(res, 200, { displayName: service.accountDisplayName(userId), devices });
      return true;
    }
    if (path === lanWorkspacePath && req.method === "POST") {
      const source = service.authenticateDevice(bearer(req));
      const { deviceId, method, path: operation } = await readJson(req);
      if (deviceId === source.id || !isWorkspaceOperation(method, operation)
        || !service.listDevices(source.userId).some(device => device.id === deviceId && !device.revokedAt)) {
        throw fail(404, "工作区请求不存在");
      }
      const route = nodeDirectory?.readLanRoute(source.userId, deviceId);
      if (!route) {
        json(res, 200, { route: null });
        return true;
      }
      const grant = nodeDirectory.issue(source.userId, deviceId, {
        action: "desktop-workspace", sourceDeviceId: source.id, method, path: operation,
      });
      json(res, 200, { route, grant });
      return true;
    }
    if (path.startsWith(`${accountWorkspacePath}/`)) {
      const source = service.authenticateDevice(bearer(req));
      const scope = readWorkspaceScope(req.url, accountWorkspacePath);
      if (!scope || scope.accountId !== source.userId || !isWorkspaceOperation(req.method, scope.path)) {
        throw fail(404, "工作区请求不存在");
      }
      if (scope.target === "cloud") {
        if (scope.path === REMOTE_DESKTOP_CONNECTION_PATH) throw fail(404, "请选择要连接的电脑");
        if (!canAccessWorkspace(source.userId)) throw fail(403, "此服务器的工作区未授权给当前账号");
        if (!forwardWorkspaceAccount) throw fail(503, "账号工作区暂不可用");
        Object.assign(req.headers, authHeaders({ principal: {
          userId: source.userId, sessionId: `desktop:${source.id}`, deviceId: source.id,
        } }));
        delete req.headers.authorization;
        req.url = scope.path;
        await workspaceActivity(req, res, source.userId, "桌面端 · 云端", scope.path);
        await forwardWorkspaceAccount(req, res);
      } else {
        const target = nodeDirectory && readAccountDevices(service, nodeDirectory, source.userId).find(device => device.id === scope.target);
        if (!target) throw fail(404, "电脑不存在或已撤销授权");
        if (!target.online || !target.origin) throw fail(409, "目标电脑离线或尚未连接中继");
        await workspaceActivity(req, res, source.userId, "桌面端 · 远程设备", scope.path, false);
        try {
          await forwardAccountDeviceWorkspace(req, res, {
            directory: nodeDirectory, source, target: target.id, path: scope.path, origin: target.origin, request: workspaceDeviceRequest,
          });
        } catch {
          workspaceError(res, 502, "目标电脑工作区暂不可用");
        }
      }
      return true;
    }
    return false;
  }

  async function handleAuthenticatedApi(req, res, url, auth) {
    const path = url.pathname;
    if (path === "/api/cloud-auth/change-password") {
      if (req.method !== "POST") throw fail(405, "请求方式不支持");
      requireWriteProtection(req);
      requireCsrf(req, auth);
      const { userId } = auth.principal;
      const body = await readJson(req);
      try {
        rateLimit("login", req);
        await service.changePassword(auth, body?.currentPassword, body?.newPassword, clientAddress(req));
      } catch (error) {
        configuration(req, res, userId, "网页", "修改密码");
        throw error;
      }
      for (const [code, grant] of oauthCodes) {
        if (grant.userId === userId) oauthCodes.delete(code);
      }
      sweep();
      json(res, 200, { ok: true });
      return true;
    }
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
      configuration(req, res, auth.principal.userId, "网页", "生成邀请码");
      const invite = service.createInvite(auth.principal.userId, body.expiresAt);
      json(res, 201, invite);
      return true;
    }
    if (path === "/api/cloud-auth/devices" && req.method === "GET") {
      json(res, 200, { devices: service.listDevices(auth.principal.userId).filter(device => !device.revokedAt).map(publicDevice) });
      return true;
    }
    if (path === "/api/cloud-auth/devices" && req.method === "POST") {
      throw fail(405, "请从桌面端登录并登记这台电脑");
    }
    const revoke = /^\/api\/(?:cloud-auth\/devices|cloud-devices)\/([^/]+)$/.exec(path);
    if (revoke && req.method === "DELETE") {
      requireWriteProtection(req);
      requireCsrf(req, auth);
      configuration(req, res, auth.principal.userId, "网页", "撤销设备");
      if (!revokeDevice(auth.principal.userId, decodeURIComponent(revoke[1]))) throw fail(404, "设备不存在");
      json(res, 200, { revoked: true });
      return true;
    }
    if (deviceHttp && (path === "/api/cloud-devices" || path.startsWith("/api/cloud-devices/"))) {
      const request = new Request(url, { method: req.method, headers: req.headers });
      const target = /^\/api\/cloud-devices\/([0-9a-f-]{36})(\/open)?$/.exec(path);
      const params = { id: target?.[1] };
      const response = path === "/api/cloud-devices" && req.method === "GET" ? await deviceHttp.list(request)
        : target && !target[2] && req.method === "GET" ? await deviceHttp.catalog(request, { params })
        : target?.[2] && req.method === "POST" ? await deviceHttp.open(request, { params })
        : null;
      if (!response) throw fail(404, "设备接口不存在");
      json(res, response.status, await response.json());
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
        if (sharing && path === "/api/cloud-auth/devices/self/sharing" && req.method === "POST") {
          const device = service.authenticateDevice(bearer(req));
          const input = await readJson(req, 2 * 1024 * 1024);
          json(res, 200, { result: sharing.host({
            userId:device.userId, node:device.id, name:service.accountDisplayName(device.userId),
          }, input) });
          return true;
        }
        const shared = /^\/(api\/)?(?:s\/([\w-]{32})|rooms(?:\/([\w-]{36}))?)$/.exec(path);
        if (sharing && shared) {
          if (!shared[1] && req.method === "GET") {
            const nonce = randomBytes(18).toString("base64");
            res.writeHead(200, {
              "content-type":"text/html; charset=utf-8", "cache-control":"private, no-store",
              "referrer-policy":"no-referrer", "x-content-type-options":"nosniff",
              "content-security-policy":`default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
            }).end(renderRooms(nonce));
            return true;
          }
          if (!shared[1]) throw fail(405,"请求方式不支持");
          const key = shared[2] || shared[3];
          let auth;
          try { auth = authenticate(req); } catch (e) { if (e?.status !== 401) throw e; }
          const p = auth?.principal;
          if (req.method === "GET") {
            const after = Number(url.searchParams.get("after") || 0);
            if (!Number.isSafeInteger(after) || after < 0) throw fail(400,"消息序号无效");
            if (key && url.searchParams.has("board")) {
              const seq = url.searchParams.has("task") ? Number(url.searchParams.get("task")) : undefined;
              const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
              if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 1) ||
                  !Number.isSafeInteger(before) || before < 1) throw fail(400,"任务序号无效");
              json(res,200,sharing.tasks(key,p?.userId,after,seq,before));
              return true;
            }
            if (key && req.headers.accept?.split(",").some(type=>type.trim()==="text/event-stream")) {
              openRoomStream(res, sharing, key, p?.userId, after, () => {
                if (p && authenticate(req).principal.userId !== p.userId) throw fail(401,"请重新登录");
              });
              return true;
            }
            json(res,200,key ? sharing.read(key,p?.userId,after) : { loggedIn:!!p, rooms:p ? sharing.list(p.userId) : [] });
          } else if (req.method === "POST") {
            requireWriteProtection(req);
            const body = await readJson(req);
            rateLimit(body?.op === "send" || body?.op === "task" ? "chat" : "joinRoom",req);
            if (!key) {
              if (typeof body?.code !== "string") throw fail(400,"请输入群邀请码");
              json(res,200,{ token:sharing.resolve(body.code) });
            } else {
              if (!auth) throw fail(401,"请登录 AgentRoam");
              if (!usingBearer(req)) requireCsrf(req,auth);
              sharing.write(key,{ id:p.userId, name:p.username },body);
              json(res,200,{ ok:true });
            }
          } else throw fail(405,"请求方式不支持");
          return true;
        }
        const artwork = authArtwork.get(path);
        if (artwork) {
          if (req.method !== "GET" && req.method !== "HEAD") throw fail(405, "请求方式不支持");
          res.writeHead(200, {
            "content-type": "image/webp", "content-length": artwork.length,
            "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff",
          });
          res.end(req.method === "HEAD" ? undefined : artwork);
          return true;
        }
        const phone = /^\/cloud-device\/([0-9a-f-]{36})$/.exec(path);
        if (phone && req.method === "GET") {
          let auth;
          try { auth = service.authenticateToken(parseCookies(req)[CLOUD_AUTH_COOKIE]); } catch (error) {
            if (error?.status !== 401) throw error;
            res.writeHead(303, { location: `/login?next=${encodeURIComponent(path + url.search)}`, "cache-control": "no-store" }).end();
            return true;
          }
          const userId = auth.principal.userId;
          const device = service.listDevices(userId).find(item => item.id === phone[1] && !item.revokedAt);
          if (!device && req.headers.accept?.includes("text/html")) {
            const owner = await adminData?.deviceOwnerForAdmin(userId, phone[1], now());
            html(res, renderCloudDeviceAccessPage({ owner, path }), owner ? 403 : 404);
            return true;
          }
          if (!device) throw fail(404, "设备不存在或已撤销");
          const route = nodeDirectory?.read(userId, device.id);
          const connection = phoneConnection({
            id: device.id, lastSeenAt: device.lastSeenAt, relayOrigin: route?.origin, relayUpdatedAt: route?.updatedAt,
          }, now());
          const session = url.searchParams.get("session");
          html(res, renderCloudPhonePage({
            id: device.id, name: device.name, online: connection === "ready", awaitingRelay: connection === "awaiting-relay",
            session: session && session.length <= 400 ? session : undefined,
            autoConnect: url.searchParams.get("connect") === "1",
          }));
          return true;
        }
        if (path === "/cloud-admin" || path === "/api/cloud-auth/admin/workspace") {
          if (!adminData) throw fail(404, "管理后台不可用");
          const rawToken = parseCookies(req)[CLOUD_AUTH_COOKIE];
          let admin;
          try { admin = service.authenticateToken(rawToken); } catch (error) {
            if (error?.status !== 401 || path !== "/cloud-admin" || req.method !== "GET") throw error;
            res.writeHead(303, { location: `/login?next=${encodeURIComponent(url.pathname + url.search)}`, "cache-control": "no-store" }).end();
            return true;
          }
          if (!await adminData.isAdmin(admin.principal.userId)) {
            // The shared browser sign-in link may point at the admin landing page.
            if (path === "/cloud-admin" && req.method === "GET" && !url.search && req.headers.accept?.includes("text/html")) {
              res.writeHead(303, { location: "/account/activity", "cache-control": "no-store" }).end();
              return true;
            }
            throw fail(403, "只有管理员可以访问管理后台");
          }
          const requested = url.searchParams.get("section");
          if (path === "/cloud-admin" && requested === "invites" && req.method === "POST") {
            requireWriteProtection(req);
            requireCsrf(req, admin);
            const body = await readJson(req);
            const { userId } = admin.principal;
            if (body?.action === "create") {
              configuration(req, res, userId, "管理后台", "生成邀请码");
              const issued = adminData.issueInvites(body.count, body.days, now(),
                expiresAt => service.createInvite(userId, expiresAt));
              json(res, 201, { issued });
              return true;
            }
            if (body?.action === "revoke" && typeof body.id === "string" && /^[0-9a-f-]{36}$/.test(body.id)) {
              configuration(req, res, userId, "管理后台", "作废邀请码");
              if (!await adminData.revokeInvite(body.id, now())) throw fail(409, "邀请码已失效或已使用，请刷新列表");
              json(res, 200, { ok: true });
              return true;
            }
            throw fail(400, "无效的邀请码操作");
          }
          if (path === "/cloud-admin" && req.method === "GET") {
            const section = ["bots", "login", "configuration", "invites"].includes(requested) ? requested : "users";
            const state = await adminData.read({
              query: (url.searchParams.get("q") || "").trim().slice(0, 64),
              page: Number.parseInt(url.searchParams.get("page"), 10) || 1,
              userId: url.searchParams.get("user")?.slice(0, 128),
              deviceId: url.searchParams.get("device")?.slice(0, 128),
              section,
            }, now());
            html(res, renderCloudAdminPage(state, section, admin.principal));
            return true;
          }
          if (path === "/api/cloud-auth/admin/workspace" && req.method === "POST") {
            requireWriteProtection(req);
            requireCsrf(req, admin);
            const { userId } = await readJson(req);
            if (typeof userId !== "string" || userId.length > 128) throw fail(400, "用户标识无效");
            if (!await adminData.startWorkspace(userId)) throw fail(503, "工作区暂不可用，请稍后重试");
            json(res, 200, { ok: true });
            return true;
          }
          throw fail(405, "请求方式不支持");
        }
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
          // The standalone landing page routes regular accounts to their own activity.
          const landing = standalone && adminData ? "/cloud-admin" : "/web";
          html(res, renderCloudAuthPage({
            mode,
            invite: url.searchParams.get("invite") || "",
            next: path === "/auth/device" ? req.url : safeCloudNext(url.searchParams.get("next") ?? landing),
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
        if (path === "/account/activity") {
          if (req.method !== "GET") throw fail(405, "请求方式不支持");
          if (!adminData) throw fail(404, "账号记录不可用");
          const section = url.searchParams.get("section") ?? "login";
          if (section !== "login" && section !== "configuration") throw fail(404, "记录类型不存在");
          const page = Number.parseInt(url.searchParams.get("page"), 10) || 1;
          const { userId, username } = auth.principal;
          const state = await adminData.readOwnActivity(userId, section, page);
          html(res, renderAccountActivityPage(state, section, username, await adminData.isAdmin(userId)));
          return true;
        }
        if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
          if (!usingDesktopService(req)) {
            requireWriteProtection(req);
            if (!usingBearer(req)) requireCsrf(req, auth);
          }
        }
        const accountHome = standalone && (path === "/" || path === "/web") && (!hasWorkspaces || !canAccessWorkspace(auth.principal.userId));
        if (req.method === "GET" && (path === "/account/password" || accountHome)) {
          const { userId, username } = auth.principal;
          html(res, renderCloudAccountHome({
            username,
            devices: nodeDirectory ? readAccountDevices(service, nodeDirectory, userId) : [],
            admin: await adminData?.isAdmin(userId),
            openPassword: path === "/account/password",
          }));
          return true;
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
        if (await handleAuthenticatedApi(req, res, url, auth)) return true;
        await workspaceActivity(req, res, auth.principal.userId, "网页 · 云端", path);
        return false;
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
