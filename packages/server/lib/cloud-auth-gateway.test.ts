import { SharedRooms, SQLiteSharedRoomRepository } from "@agent/collaboration";
import { mkdtempSync, rmSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SQLiteAuthStore } from "../../core/src/infrastructure/persistence/access/SQLiteAuthStore.ts";
import { WebAuthService } from "../../core/src/domain/auth/WebAuthService.ts";
import { getDatabase } from "../../core/src/infrastructure/persistence/sqlite/SQLiteDatabase.ts";
import { createCloudAdminSqliteStore } from "@agent/cloud";
import { createCloudAdminService } from "@agent/cloud";
import { createCloudNodeDirectory } from "@agent/cloud";
import { CLOUD_AUTH_COOKIE, CLOUD_CSRF_COOKIE, createCloudAuthGateway } from "@agent/cloud";

const temporaryDirectories = [];
const runningServers = [];

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function fixture(options: {
  now?: () => number;
  trustProxy?: boolean;
  publicRateLimits?: Record<string, { limit: number; windowMs: number }>;
  readBotSessions?: Parameters<typeof createCloudAdminService>[0]["readBotSessions"];
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "customer-agent-cloud-gateway-"));
  temporaryDirectories.push(directory);
  const service = new WebAuthService(new SQLiteAuthStore(directory));
  const consoleStore = {
    listTabs: userId => [{ id: `tab-${userId}` }],
    getPreferences: userId => ({ userId, theme: "glass" }),
    getDeviceState: (userId, deviceId) => ({ userId, deviceId }),
  };
  const nodeDirectory = createCloudNodeDirectory(directory);
  const store = createCloudAdminSqliteStore(getDatabase(directory).db);
  const sharing = new SharedRooms(new SQLiteSharedRoomRepository(getDatabase(directory).db));
  const gateway = createCloudAuthGateway({
    sharing,
    service,
    nodeDirectory,
    adminData: createCloudAdminService({
      store, readBotSessions: options.readBotSessions ?? (() => ({ rows: [], available: true })),
    }),
    consoleStore,
    setupToken: "setup-secret",
    internalToken: "internal-gateway-secret",
    trustProxy: options.trustProxy,
    readWorkspaceSettings: async (_userId, kind) => kind === "mcp" ? { mcpIds: ["old"] } : { profiles: [{ id: "previous" }] },
    publicRateLimits: options.publicRateLimits,
    now: options.now,
  });
  const server = createServer((req, res) => {
    void gateway.handle(req, res).then(async handled => {
      if (handled) return;
      if (req.method === "POST" && ["/api/business", "/api/settings", "/api/personal-agent"].includes(req.url)) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        res.writeHead(body.fail ? 409 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
        return;
      }
      if (req.url === "/api/hold") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        res.write(": connected\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        userId: req.headers["x-agentroam-user-id"],
        sessionId: req.headers["x-agentroam-session-id"],
        authKind: req.headers["x-agentroam-auth-kind"],
        gatewayToken: req.headers["x-agentroam-cloud-gateway"],
      }));
    });
  });
  runningServers.push(server);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  return { base, gateway, sharing, service, nodeDirectory, database: getDatabase(directory).db };
}

function cookieJar() {
  const values = new Map();
  return {
    header() {
      return [...values].map(([name, value]) => `${name}=${value}`).join("; ");
    },
    capture(response) {
      for (const raw of response.headers.getSetCookie()) {
        const [pair] = raw.split(";");
        const index = pair.indexOf("=");
        const name = pair.slice(0, index);
        const value = decodeURIComponent(pair.slice(index + 1));
        if (value) values.set(name, value);
        else values.delete(name);
      }
    },
  };
}

async function request(base, path, { method = "GET", body, jar, csrf, headers = {} } = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      origin: base,
      ...(body ? { "content-type": "application/json" } : {}),
      ...(jar?.header() ? { cookie: jar.header() } : {}),
      ...(csrf ? { "x-csrf-token": csrf } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  jar?.capture(response);
  return response;
}

async function setupAdmin(base, jar) {
  const response = await request(base, "/api/cloud-auth/setup", {
    method: "POST",
    jar,
    body: { username: "admin", password: "correct-horse-123" },
  });
  expect(response.status).toBe(201);
  return response.json();
}

describe("cloud auth gateway", () => {
  it("manages single-use invites only in a protected admin session and never replays the codes", async () => {
    const f = await fixture();
    const path = "/cloud-admin?section=invites";
    const jar = cookieJar();
    const admin = await setupAdmin(f.base, jar);
    const create = { action: "create", days: 7, count: 3 };
    const post = (body, actor = jar, csrf = admin.csrfToken, headers = {}) =>
      request(f.base, path, { method: "POST", jar: actor, csrf, body, headers });
    const list = async (suffix = "") => (await request(f.base, path + suffix, { jar })).text();
    expect((await request(f.base, path)).status).toBe(303);
    expect((await request(f.base, path, { method: "POST", body: create })).status).toBe(401);
    expect((await post(create, jar, "bad")).status).toBe(403);
    expect((await post(create, jar, admin.csrfToken, { origin: "https://example.invalid" })).status).toBe(403);
    for (const invalid of [{ count: 0 }, { count: 21 }, { count: 1.5 }, { days: 31 }, { days: "2" }, { days: 0 }]) {
      expect((await post({ ...create, ...invalid })).status).toBe(400);
    }
    expect(await list()).toContain("还没有生成过邀请码");
    const start = Date.now();
    const response = await post(create);
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { issued } = await response.json();
    expect(issued).toHaveLength(3);
    expect(new Set(issued.map(item => item.code)).size).toBe(3);
    const [used, revoked, expired] = issued;
    expect(Date.parse(used.expiresAt)).toBeGreaterThanOrEqual(start + 7 * 86_400_000);
    const second = cookieJar();
    const register = (code, username) => request(f.base, "/api/cloud-auth/register", {
      method: "POST", jar: second, body: { invite: code, username, password: "test-password-123" },
    });
    const registration = await register(used.code, "invited_user");
    expect(registration.status).toBe(201);
    const guest = await registration.json();
    const revoke = id => ({ action: "revoke", id });
    expect((await request(f.base, path, { jar: second })).status).toBe(403);
    expect((await post(create, second, guest.csrfToken)).status).toBe(403);
    expect((await post(revoke(revoked.id), second, guest.csrfToken)).status).toBe(403);
    expect((await post(revoke(revoked.id), jar, "bad")).status).toBe(403);
    expect((await post(revoke(used.id))).status).toBe(409);
    expect((await post(revoke(revoked.id))).status).toBe(200);
    expect((await post(revoke(revoked.id))).status).toBe(409);
    expect((await register(revoked.code, "revoked_user")).status).toBe(403);
    f.database.prepare("UPDATE cloud_invites SET expires_at = ? WHERE id = ?").run(new Date(0).toISOString(), expired.id);
    expect((await post(revoke(expired.id))).status).toBe(409);
    const page = await list();
    for (const label of ["已使用", "invited_user", "已作废", "已过期", "#" + used.id.slice(0, 8)]) expect(page).toContain(label);
    expect(page).not.toContain("data-revoke=");
    const log = await (await request(f.base, "/cloud-admin?section=configuration", { jar })).text();
    expect(log).toContain("生成邀请码");
    expect(log).toContain("作废邀请码");
    for (const item of issued) expect(page + log).not.toContain(item.code);
    expect((await post({ ...create, count: 20, days: 30 })).status).toBe(201);
    expect((await post({ ...create, count: 8, days: 1 })).status).toBe(201);
    expect(await list()).toContain("下一页");
    expect(await list("&page=2")).toContain("上一页");
  });

  it("rolls back the whole batch when an invite insertion fails", async () => {
    const f = await fixture();
    const jar = cookieJar();
    const admin = await setupAdmin(f.base, jar);
    f.database.exec(`CREATE TEMP TRIGGER reject_second BEFORE INSERT ON cloud_invites
      WHEN (SELECT COUNT(*) FROM cloud_invites) = 1 BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    const response = await request(f.base, "/cloud-admin?section=invites", {
      method: "POST", jar, csrf: admin.csrfToken, body: { action: "create", count: 2, days: 7 },
    });
    expect(response.status).toBe(500);
    expect(f.database.prepare("SELECT id FROM cloud_invites").all()).toHaveLength(0);
  });

  it("limits personal activity and page counts to the authenticated account, including failed logins", async () => {
    const f = await fixture({ trustProxy: true });
    const adminJar = cookieJar();
    const admin = await setupAdmin(f.base, adminJar);
    const register = async (username: string) => {
      const jar = cookieJar();
      const result = await request(f.base, "/api/cloud-auth/register", {
        method: "POST", jar, body: { invite: f.service.createInvite(admin.user.id).code, username, password: "account-test-password" },
      });
      expect(result.status).toBe(201);
      return { ...await result.json(), jar };
    };
    const first = await register("guest");
    const second = await register("guest2");
    const page = "/account/activity";
    expect((await request(f.base, page)).status).toBe(401);
    const browser = { accept: "text/html" };
    const signIn = await (await request(f.base, page + "?section=configuration", { headers: browser })).text();
    expect(signIn).toContain("登录后查看自己的登录记录和配置记录");
    expect(signIn).toContain('window.location.assign("/account/activity?section=configuration")');
    const entry = await request(f.base, "/cloud-admin", { jar: first.jar, headers: browser });
    expect(entry.status).toBe(303);
    expect(entry.headers.get("location")).toBe(page);
    for (const section of ["users", "bots", "login", "configuration"]) {
      expect((await request(f.base, "/cloud-admin?section=" + section, { jar: first.jar, headers: browser })).status).toBe(403);
    }
    expect((await request(f.base, page + "?section=users", { jar: first.jar })).status).toBe(404);
    expect((await request(f.base, page, { jar: first.jar, method: "POST" })).status).toBe(405);
    const write = (category: "login" | "configuration", account: { user: { id: string } } | null, operation: string) => f.service.recordActivity({
      category, userId: account?.user.id ?? null, operation, ip: "192.0.2.25", status: 200, source: "网页",
    });
    const empty = await (await request(f.base, page + "?section=configuration", { jar: first.jar })).text();
    expect(empty).toContain("暂无记录");
    for (let i = 0; i < 31; i++) write("configuration", first, "first-event-" + i);
    for (const category of ["login", "configuration"] as const) {
      write(category, second, "second-only");
      write(category, admin, "admin-only");
      write(category, null, "unassigned-event");
    }
    expect((await request(f.base, "/api/cloud-auth/login", {
      method: "POST", body: { username: "Guest", password: "incorrect-password" }, headers: { "x-forwarded-for": "198.51.100.12" },
    })).status).toBe(401);
    const getMine = async (section: string, options = "") => {
      const response = await request(f.base, page + "?section=" + section + options, {
        jar: first.jar, headers: { ...browser, "x-agentroam-user-id": second.user.id },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const markup = await response.text();
      expect(markup).not.toMatch(/second-only|admin-only|unassigned-event|guest2|搜索用户名|用户管理|cloud-admin|启动工作区/);
      return markup;
    };
    const params = `&user=${second.user.id}&userId=${admin.user.id}&q=guest2`;
    const logins = await getMine("login", params);
    expect(logins).toContain("我的登录记录");
    expect(logins).toContain("共 2 条");
    expect(logins).toContain("198.51.100.12");
    expect(logins).toContain("失败（401）");
    const configs = await getMine("configuration", params);
    expect(configs).toContain("共 31 条");
    expect(configs).toContain("first-event-30");
    expect(configs).not.toContain("first-event-0");
    expect(configs).toContain('href="/account/activity?section=configuration&amp;page=2"');
    const last = await getMine("configuration", params + "&page=999");
    expect(last).toContain("first-event-0");
    expect(last).not.toContain("first-event-1");
    const other = await (await request(f.base, page + "?section=configuration", { jar: second.jar })).text();
    expect(other).toContain("second-only");
    expect(other).not.toContain("first-event");
    const all = await (await request(f.base, "/cloud-admin?section=login", { jar: adminJar })).text();
    expect(all).toContain("second-only");
    expect(all).toContain("admin-only");
    expect(all).toContain("unassigned-event");
  });

  it("opens password changes in place for the viewer, even while inspecting a different account", async () => {
    const f = await fixture();
    const adminJar = cookieJar();
    const admin = await setupAdmin(f.base, adminJar);
    const jar = cookieJar();
    const registration = await request(f.base, "/api/cloud-auth/register", {
      method: "POST", jar,
      body: { invite: f.service.createInvite(admin.user.id).code, username: "guest", password: "guest-password-1" },
    });
    expect(registration.status).toBe(201);
    const guest = await registration.json();
    for (const path of ["/cloud-admin?user=" + guest.user.id, "/cloud-admin?section=configuration",
      "/cloud-admin?section=invites", "/account/activity"]) {
      const page = await (await request(f.base, path, { jar: adminJar })).text();
      expect(page).not.toContain('href="/account/password"');
      expect(page).toContain('aria-controls="password-dialog"');
      expect(page).toContain("管理员账号 <b>admin</b>");
      expect(page).toContain('autocomplete="username" value="admin"');
      expect(page).toContain("dialog.showModal()");
    }
    const personal = await (await request(f.base, "/account/activity", { jar })).text();
    expect(personal).toContain("当前账号 <b>guest</b>");
    expect(personal).not.toContain("管理员账号");
    expect(personal).not.toContain('href="/account/password"');
    const update = await request(f.base, "/api/cloud-auth/change-password", {
      method: "POST", jar, csrf: guest.csrfToken,
      body: { userId: admin.user.id, username: "admin", currentPassword: "guest-password-1", newPassword: "guest-password-2" },
    });
    expect(update.status).toBe(200);
    expect((await request(f.base, "/account/activity", { jar })).status).toBe(200);
    expect((await request(f.base, "/cloud-admin", { jar })).status).toBe(403);
    for (const [username, password] of [["guest", "guest-password-2"], ["admin", "correct-horse-123"]]) {
      expect((await request(f.base, "/api/cloud-auth/login", { method: "POST", body: { username, password } })).status).toBe(200);
    }
  });

  it("changes only the signed-in owner's password and keeps durable login history", async () => {
    const f = await fixture({ trustProxy: true });
    const jar = cookieJar();
    const admin = await setupAdmin(f.base, jar);
    const former = cookieJar();
    const login = (password, jar = cookieJar()) => request(f.base, "/api/cloud-auth/login", {
      method: "POST", jar, body: { username: "admin", password }, headers: { "x-forwarded-for": "203.0.113.2, 198.51.100.9" },
    });
    const currentPassword = "correct-horse-123";
    const newPassword = "next-private-password";
    expect((await login(currentPassword, former)).status).toBe(200);
    const change = (current, next, csrf = admin.csrfToken) => request(f.base, "/api/cloud-auth/change-password", {
      method: "POST", jar, csrf, body: { username: "other", currentPassword: current, newPassword: next },
    });
    const direct = await (await request(f.base, "/account/password", { jar })).text();
    expect(direct).toContain("确认新密码");
    expect(direct).toContain("管理员账号 <b>admin</b>");
    expect(direct).toContain("show();");
    expect(direct).not.toContain('action="/api/cloud-auth/login"');
    expect((await change(currentPassword, newPassword, "wrong-csrf")).status).toBe(403);
    expect((await change("wrong-current", newPassword)).status).toBe(401);
    expect((await change(currentPassword, "tiny")).status).toBe(400);
    expect((await change(currentPassword, currentPassword)).status).toBe(400);
    const changes = await Promise.all([change(currentPassword, newPassword), change(currentPassword, newPassword)]);
    expect(changes.map(response => response.status).sort()).toEqual([200, 401]);
    expect((await request(f.base, "/cloud-admin", { jar: former })).status).toBe(303);
    expect((await request(f.base, "/cloud-admin", { jar })).status).toBe(200);
    expect((await request(f.base, "/account/activity", { jar })).status).toBe(200);
    expect((await login(currentPassword)).status).toBe(401);
    expect((await login(newPassword)).status).toBe(200);
    const history = await (await request(f.base, "/cloud-admin?section=login&q=admin", { jar })).text();
    expect(history).toContain("198.51.100.9");
    expect(history).not.toContain("203.0.113.2");
    expect(history).toContain("失败（401）");
    expect(history).toContain("成功");
    const events = f.database.prepare("SELECT * FROM account_activity").all();
    expect(events.filter(row => row.operation === "修改密码" && row.status === 200)).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(newPassword);
    expect(JSON.stringify(events)).not.toContain(currentPassword);
  });

  it("audits settings writes, device authorization and revocation without recording request secrets or reads", async () => {
    const f = await fixture({ trustProxy: false });
    const jar = cookieJar();
    const { csrfToken: csrf } = await setupAdmin(f.base, jar);
    const device = await request(f.base, "/api/cloud-auth/devices/login", {
      method: "POST", headers: { origin: "" },
      body: { username: "admin", password: "correct-horse-123", deviceName: "test", platform: "test", installationId: "test-audit-device" },
    });
    const { deviceId } = await device.json();
    expect((await request(f.base, "/api/cloud-devices/" + deviceId, { method: "DELETE", jar, csrf })).status).toBe(200);
    const writes = [
      ["/api/settings", { profiles: [{ id: "next", apiKey: "private-model-key" }] }],
      ["/api/settings", { profiles: [{ id: "previous", name: "private-name" }] }],
      ["/api/business", { method: "mcpSave", args: [{ id: "next", env: { token: "private-token" } }] }],
      ["/api/business", { method: "mcpSave", args: [{ id: "old" }] }],
      ["/api/business", { method: "mcpDelete", args: ["old"] }],
      ["/api/business", { method: "mcpList", args: [] }],
      ["/api/business", { method: "createAgentDef", args: [{ name: "private-agent" }] }],
      ["/api/business", { method: "updateAgentDef", args: ["private-id", { prompt: "private-instructions" }] }],
      ["/api/business", { method: "deleteAgentDef", args: ["private-id"], fail: true }],
      ["/api/personal-agent", { action: "create-bot", profile: { name: "private-bot" } }],
      ["/api/personal-agent", { action: "configure", profile: { prompt: "private-prompt" } }],
      ["/api/personal-agent", { action: "delete-bot", botId: "private-bot" }],
      ["/api/personal-agent", { action: "new-conversation", botId: "private-bot" }],
    ] as const;
    for (const [path, body] of writes) {
      const result = await request(f.base, path, { method: "POST", body, jar, csrf, headers: { "x-forwarded-for": "198.51.100.4" } });
      expect(await result.json()).toEqual(body);
    }
    const history = await (await request(f.base, "/cloud-admin?section=configuration", { jar })).text();
    for (const text of ["新增模型", "修改模型", "删除模型", "新增 MCP 服务", "修改 MCP 服务", "删除 MCP 服务",
      "新增智能体", "修改智能体", "删除智能体", "失败（409）", "新增 Bot", "修改 Bot", "删除 Bot", "授权设备", "撤销设备"]) {
      expect(history).toContain(text);
    }
    expect(history).not.toContain("198.51.100.4");
    expect(history).not.toContain("private-");
    const events = f.database.prepare("SELECT * FROM account_activity WHERE category = 'configuration'").all();
    expect(events).toHaveLength(13);
    expect(JSON.stringify(events)).not.toContain("private-");
  });

  it("preserves a linked session through login and only revokes the device owner's browser session", async () => {
    const f = await fixture();
    const adminJar = cookieJar();
    const { user } = await setupAdmin(f.base, adminJar);
    const browser = await f.service.login("admin", "correct-horse-123", { ip: "127.0.0.1", userAgent: "isolated browser" });
    const other = await f.service.registerWithInvite(f.service.createInvite(user.id).code, "other-user", "correct-horse-456", { ip: "127.0.0.1", userAgent: "other account" });
    const { device, token } = f.service.registerDevice(user.id, { installationId: "logout-fixture-device", name: "Test computer", platform: "macOS" });
    const path = `/cloud-device/${device.id}?session=runtime%3Acodex%3Afixture`;
    const login = await request(f.base, path);
    expect(login.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    const relay = new URL(process.env.AGENTROAM_CLOUD_RELAY_URL || "https://connect.kaiwuyouwei.com");
    f.nodeDirectory.update(device, `https://d-${device.id.replaceAll("-", "")}.${relay.hostname}`, null);
    const phonePage = await request(f.base, path, { jar: adminJar });
    expect(phonePage.status).toBe(200);
    const markup = await phonePage.text();
    const openPath = /fetch\("([^"]+\/open\?session=[^"]+)"/.exec(markup)?.[1];
    expect(new URL(openPath || "/", f.base).searchParams.get("session")).toBe("runtime:codex:fixture");
    const connectPath = `/cloud-device/${device.id}?connect=1`;
    expect((await request(f.base, connectPath)).headers.get("location"))
      .toBe("/login?next=" + encodeURIComponent(connectPath));
    const connectPage = await request(f.base, connectPath, { jar: adminJar });
    expect(connectPage.status).toBe(200);
    const connectMarkup = await connectPage.text();
    expect(connectMarkup).toContain(`/api/cloud-devices/${device.id}/open`);
    expect(connectMarkup).toContain("if (true) void connect();");
    const logout = (sessionId: string) => request(f.base, "/api/cloud-auth/devices/self/browser-logout", {
      method: "POST", headers: { authorization: "Bearer " + token }, body: { sessionId },
    });
    expect((await logout(other.sessionId)).status).toBe(200);
    expect(f.nodeDirectory.browserActive(other.user.id, other.sessionId)).toBe(true);
    expect((await logout(browser.sessionId)).status).toBe(200);
    expect(f.nodeDirectory.browserActive(user.id, browser.sessionId)).toBe(false);
  });

  it("authenticates desktop credentials and issues a revocable device token without a browser session", async () => {
    const f = await fixture();
    await setupAdmin(f.base, cookieJar());
    const login = (password: string, headers = {}) => fetch(f.base + "/api/cloud-auth/devices/login", {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ username: "admin", password, installationId: "direct-device-001", deviceName: "Direct desktop", platform: "darwin-arm64" }),
    });
    expect((await login("wrong-password-123")).status).toBe(401);
    expect((await login("correct-horse-123", { origin: f.base })).status).toBe(403);
    const accepted = await login("correct-horse-123");
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("set-cookie")).toBeNull();
    const { deviceToken, deviceId, accountId } = await accepted.json();
    const directory = await request(f.base, "/api/cloud-auth/devices/self/directory", { headers: { authorization: `Bearer ${deviceToken}` } });
    expect(await directory.json()).toMatchObject({ devices: [{ id: deviceId, name: "Direct desktop" }] });
    expect(f.service.listDevices(accountId)).toHaveLength(1);
  });
  it("gates the admin page and shows cloud sessions by source device", async () => {
    const readBotSessions = vi.fn<Parameters<typeof createCloudAdminService>[0]["readBotSessions"]>();
    const f = await fixture({ readBotSessions });
    const anonymous = await request(f.base, "/cloud-admin");
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toBe("/login?next=%2Fcloud-admin");
    const adminJar = cookieJar();
    const admin = await setupAdmin(f.base, adminJar);
    const invite = f.service.createInvite(admin.user.id);
    const guestJar = cookieJar();
    const registration = await request(f.base, "/api/cloud-auth/register", { method: "POST", jar: guestJar,
      headers: { "x-device-name": "GuestBrowserMarker" }, body: { invite: invite.code, username: "guest", password: "correct-horse-123" } });
    expect(registration.status).toBe(201);
    const guest = await registration.json();
    expect((await request(f.base, "/cloud-admin", { jar: guestJar })).status).toBe(403);
    const { device } = f.service.registerDevice(guest.user.id, { installationId: "guest-device-0001", name: "Guest device", platform: "macOS" });
    f.nodeDirectory.update(device, null, { sessions: [{ id: "fixture-session", title: "Local device session marker", agentType: "codex" }] });
    const updated = new Date().toISOString();
    readBotSessions.mockImplementation(userId => ({ available: true, rows: userId === guest.user.id ? [
      { id: "cloud-device-session", title: "Selected device cloud session", sourceDeviceId: device.id, status: "idle", updated },
      { id: "cloud-other-session", title: "Other source cloud session", sourceDeviceId: guest.deviceId, status: "idle", updated },
    ] : [] }));
    const phonePath = `/cloud-device/${device.id}`;
    const browser = { accept: "text/html" };
    expect((await request(f.base, phonePath)).status).toBe(303);
    expect((await request(f.base, phonePath, { jar: adminJar })).status).toBe(404);
    expect((await request(f.base, phonePath, { jar: guestJar })).status).toBe(200);
    const wrongAccount = await request(f.base, phonePath + "?connect=1", { jar: adminJar, headers: browser });
    expect(wrongAccount.status).toBe(403);
    expect(wrongAccount.headers.get("cache-control")).toBe("no-store");
    const prompt = await wrongAccount.text();
    expect(prompt).toContain("<bdi>guest</bdi>");
    expect(prompt).toContain("电脑在线，公网未连接");
    expect(prompt).toContain("重试连接");
    expect(prompt).toContain(`href="/login?next=${encodeURIComponent(phonePath)}"`);
    expect(prompt).not.toContain("/open");
    const own = f.service.registerDevice(admin.user.id, { installationId: "admin-device-0001", name: "Private desktop", platform: "macOS" });
    const ownPath = `/cloud-device/${own.device.id}`;
    const denied = await request(f.base, ownPath, { jar: guestJar, headers: browser });
    expect(denied.status).toBe(404);
    const generic = await denied.text();
    expect(generic).toContain("无法连接这台电脑");
    expect(generic).not.toMatch(/admin|Private desktop/);
    expect(await (await request(f.base, ownPath, { jar: adminJar, headers: browser })).text()).toContain("Private desktop");
    const userList = await request(f.base, "/cloud-admin", { jar: adminJar });
    expect(await userList.text()).toContain("guest");
    const guestDevices = await request(f.base, `/cloud-admin?user=${guest.user.id}`, { jar: adminJar });
    const guestMarkup = await guestDevices.text();
    expect(guestMarkup).toContain("仅限账号 <bdi>guest</bdi> 登录后连接");
    expect(guestMarkup).toContain("在线，公网未连接");
    expect(guestMarkup).toContain(`data-copy="${phonePath}"`);
    expect(guestMarkup).not.toContain(`href="${phonePath}"`);
    const detail = await request(f.base, `/cloud-admin?user=${guest.user.id}&device=${device.id}`, { jar: adminJar });
    expect(detail.status).toBe(200);
    const detailMarkup = await detail.text();
    expect(detailMarkup).toContain("仅限账号 <bdi>guest</bdi> 登录后连接");
    expect(detailMarkup).not.toContain(`href="${phonePath}"`);
    expect(detailMarkup).toContain("Selected device cloud session");
    expect(detailMarkup).not.toContain("Other source cloud session");
    expect(detailMarkup).not.toContain("Local device session marker");
    expect(detailMarkup).toContain("在线，公网未连接");
    expect(readBotSessions).toHaveBeenCalledWith(guest.user.id, false);
    const overview = await request(f.base, "/cloud-admin?section=bots", { jar: adminJar });
    const overviewMarkup = await overview.text();
    expect(overviewMarkup).toContain("Selected device cloud session");
    expect(overviewMarkup).toContain("Other source cloud session");
    const adminPage = await request(f.base, `/cloud-admin?user=${admin.user.id}`, { jar: adminJar });
    expect(adminPage.status).toBe(200);
    expect(adminPage.headers.get("cache-control")).toBe("no-store");
    const markup = await adminPage.text();
    expect(markup).toContain("登录会话");
    expect(markup).toContain(`href="${ownPath}" data-phone`);
    expect(f.service.revokeDevice(guest.user.id, device.id)).toBe(true);
    const revoked = await request(f.base, phonePath, { jar: adminJar, headers: browser });
    expect(revoked.status).toBe(404);
    expect(await revoked.text()).not.toContain("guest");
    const revokedList = await request(f.base, `/cloud-admin?user=${guest.user.id}`, { jar: adminJar });
    expect(await revokedList.text()).not.toContain(`data-copy="${phonePath}"`);
    expect(markup).not.toContain("GuestBrowserMarker");
    expect((await request(f.base, "/api/cloud-auth/admin/workspace", { method: "POST", jar: adminJar, body: { userId: admin.user.id } })).status).toBe(403);
  });
  it("distinguishes missing, connected, stale and offline phone routes on the device and admin pages", async () => {
    const f = await fixture();
    const jar = cookieJar();
    const { user } = await setupAdmin(f.base, jar);
    const { device } = f.service.registerDevice(user.id, { installationId: "phone-route-001", name: "Phone test", platform: "macOS" });
    const phone = async () => (await request(f.base, `/cloud-device/${device.id}?connect=1`, { jar })).text();
    const admin = async () => (await request(f.base, `/cloud-admin?user=${user.id}`, { jar })).text();
    expect(await phone()).toContain("手机扫码连接");
    expect(await phone()).not.toContain('id="connect"');
    expect(await admin()).toContain("在线，公网未连接");
    const relay = new URL(process.env.AGENTROAM_CLOUD_RELAY_URL || "https://connect.kaiwuyouwei.com");
    f.nodeDirectory.update(device, `https://d-${device.id.replaceAll("-", "")}.${relay.hostname}`, null);
    expect(await phone()).toContain('id="connect"');
    expect(await admin()).toContain("公网已连接");
    f.database.prepare("UPDATE cloud_node_directory SET updated_at = ? WHERE device_id = ?").run(Date.now() - 60_000, device.id);
    expect(await phone()).toContain("公网未连接");
    expect(await admin()).toContain("在线，公网未连接");
    f.database.prepare("UPDATE cloud_devices SET last_seen_at = ? WHERE id = ?").run(new Date(Date.now() - 60_000).toISOString(), device.id);
    expect(await phone()).toContain("电脑已离线");
    expect(await admin()).toContain("离线");
  });
  it("allows a same-origin login after the prior browser session expires", async () => {
    const f = await fixture();
    await setupAdmin(f.base, cookieJar());
    const previous = { cookie: `${CLOUD_AUTH_COOKIE}=expired-session` };
    const body = { username: "admin", password: "correct-horse-123" };
    expect((await request(f.base, "/api/cloud-auth/login", {
      method: "POST", headers: { ...previous, origin: "https://elsewhere.example" }, body,
    })).status).toBe(403);
    expect((await request(f.base, "/api/cloud-auth/login", {
      method: "POST", headers: previous, body,
    })).status).toBe(200);
  });

  it("does not mistake proxied public traffic for local server setup", async () => {
    const f = await fixture();
    const denied = await request(f.base, "/api/cloud-auth/setup", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.20" },
      body: { username: "attacker", password: "correct-horse-123" },
    });
    expect(denied.status).toBe(403);

    const accepted = await request(f.base, "/api/cloud-auth/setup", {
      method: "POST",
      headers: {
        "x-forwarded-for": "203.0.113.20",
        "x-agentroam-setup-token": "setup-secret",
      },
      body: { username: "admin", password: "correct-horse-123" },
    });
    expect(accepted.status).toBe(201);
  });

  it("fails closed, serves setup, and injects only trusted account identity", async () => {
    const f = await fixture();
    const unauth = await request(f.base, "/api/personal-agent");
    expect(unauth.status).toBe(401);
    const authStatus = await request(f.base, "/api/cloud-auth/status");
    expect(await authStatus.json()).toEqual({
      authMode: "cloud",
      needsSetup: true,
      authenticated: false,
    });

    const adminJar = cookieJar();
    const admin = await setupAdmin(f.base, adminJar);
    const spoofed = await request(f.base, "/api/probe", {
      jar: adminJar,
      headers: { "x-agentroam-user-id": "attacker", "x-agentroam-session-id": "attacker" },
    });
    expect(spoofed.status).toBe(200);
    expect(await spoofed.json()).toEqual({
      userId: admin.user.id,
      sessionId: expect.any(String),
      authKind: "account",
      gatewayToken: "internal-gateway-secret",
    });

    const bootstrap = await request(f.base, "/api/web-console/bootstrap", { jar: adminJar });
    expect(bootstrap.status).toBe(200);
    const bootstrapBody = await bootstrap.json();
    expect(bootstrapBody).toMatchObject({
      user: { id: admin.user.id, username: "admin" },
      csrfToken: expect.any(String),
      wsNonce: expect.any(String),
      tabs: [{ id: `tab-${admin.user.id}` }],
    });
    expect(adminJar.header()).toContain(`${CLOUD_CSRF_COOKIE}=${encodeURIComponent(bootstrapBody.csrfToken)}`);
    const secondBootstrap = await request(f.base, "/api/web-console/bootstrap", { jar: adminJar });
    expect(await secondBootstrap.json()).toMatchObject({ csrfToken: bootstrapBody.csrfToken });
  });

  it("requires CSRF for writes and keeps invite registration account-scoped", async () => {
    const f = await fixture();
    const adminJar = cookieJar();
    const admin = await setupAdmin(f.base, adminJar);

    const missingCsrf = await request(f.base, "/api/cloud-auth/invites", {
      method: "POST",
      jar: adminJar,
      body: {},
    });
    expect(missingCsrf.status).toBe(403);

    const inviteResponse = await request(f.base, "/api/cloud-auth/invites", {
      method: "POST",
      jar: adminJar,
      csrf: admin.csrfToken,
      body: {},
    });
    expect(inviteResponse.status).toBe(201);
    const invite = await inviteResponse.json();

    const guestJar = cookieJar();
    const registration = await request(f.base, "/api/cloud-auth/register", {
      method: "POST",
      jar: guestJar,
      body: { invite: invite.code, username: "guest", password: "correct-horse-123" },
    });
    expect(registration.status).toBe(201);
    expect(await registration.json()).toMatchObject({ user: { username: "guest" } });

    const reused = await request(f.base, "/api/cloud-auth/register", {
      method: "POST",
      jar: cookieJar(),
      body: { invite: invite.code, username: "another", password: "correct-horse-123" },
    });
    expect(reused.status).toBe(403);
  });

  it("rate limits repeated invalid invite attempts by client address", async () => {
    const f = await fixture({
      publicRateLimits: {
        register: { limit: 2, windowMs: 60_000 },
      },
    });
    await setupAdmin(f.base, cookieJar());
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await request(f.base, "/api/cloud-auth/register", {
        method: "POST",
        body: {
          invite: `invalid-${attempt}`,
          username: `guest-${attempt}`,
          password: "correct-horse-123",
        },
        headers: { "x-forwarded-for": "203.0.113.30" },
      });
      expect(failed.status).toBe(403);
    }
    const blocked = await request(f.base, "/api/cloud-auth/register", {
      method: "POST",
      body: {
        invite: "invalid-again",
        username: "guest-blocked",
        password: "correct-horse-123",
      },
      headers: { "x-forwarded-for": "203.0.113.30" },
    });
    expect(blocked.status).toBe(429);
  });

  it("registers a device through PKCE and prevents another account from revoking it", async () => {
    const f = await fixture();
    const adminJar = cookieJar();
    const admin = await setupAdmin(f.base, adminJar);
    const verifier = "a".repeat(64);
    const challenge = "A6xMhS6p1U6GT0yYl7n3H9oHrKzV5nBzLZrK4mC8w2Q";
    const callback = "http://127.0.0.1:43123/callback";
    const authorize = await request(
      f.base,
      `/auth/device?callback=${encodeURIComponent(callback)}&code_challenge=${challenge}&state=${"s".repeat(32)}&installation_id=installation-0001&device_name=Mac%20mini&platform=macOS`,
      { jar: adminJar },
    );
    expect(authorize.status).toBe(302);
    const location = new URL(authorize.headers.get("location"));
    const code = location.searchParams.get("code");

    const exchanged = await request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST",
      body: {
        code,
        codeVerifier: verifier,
        installationId: "installation-0001",
        deviceName: "Mac mini",
        platform: "macOS",
        capabilities: ["agent-sessions"],
      },
    });
    expect(exchanged.status).toBe(403);

    const validChallenge = Buffer.from(
      await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const validAuthorize = await request(
      f.base,
      `/auth/device?callback=${encodeURIComponent(callback)}&code_challenge=${validChallenge}&state=${"t".repeat(32)}&installation_id=installation-0001&device_name=Mac%20mini&platform=macOS`,
      { jar: adminJar },
    );
    const validCode = new URL(validAuthorize.headers.get("location")).searchParams.get("code");
    const registered = await request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST",
      body: {
        code: validCode,
        codeVerifier: verifier,
        installationId: "installation-0001",
        deviceName: "Mac mini",
        platform: "macOS",
        capabilities: ["agent-sessions"],
      },
    });
    expect(registered.status).toBe(201);
    const registration = await registered.json();
    expect(registration.deviceToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const heartbeat = await request(f.base, "/api/cloud-auth/devices/self/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${registration.deviceToken}` },
      body: {},
    });
    expect(heartbeat.status).toBe(200);
    expect(await heartbeat.json()).toMatchObject({
      accountId: admin.user.id,
      device: { id: registration.deviceId, nodeId: registration.deviceId },
    });

    const devices = await request(f.base, "/api/cloud-auth/devices", { jar: adminJar });
    expect(await devices.json()).toMatchObject({
      devices: [{ id: registration.deviceId, name: "Mac mini", capabilities: ["agent-sessions"] }],
    });

    const guestJar = cookieJar();
    const invite = await request(f.base, "/api/cloud-auth/invites", {
      method: "POST",
      jar: adminJar,
      csrf: admin.csrfToken,
      body: {},
    }).then(response => response.json());
    const guest = await request(f.base, "/api/cloud-auth/register", {
      method: "POST",
      jar: guestJar,
      body: { invite: invite.code, username: "guest", password: "correct-horse-123" },
    }).then(response => response.json());
    const denied = await request(f.base, `/api/cloud-auth/devices/${registration.deviceId}`, {
      method: "DELETE",
      jar: guestJar,
      csrf: guest.csrfToken,
    });
    expect(denied.status).toBe(404);
    const identity = await request(f.base, "/api/probe", { jar: adminJar }).then(response => response.json());
    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), terminate: vi.fn() });
    f.gateway.track(socket, { userId: admin.user.id, username: "admin", sessionId: identity.sessionId, deviceId: registration.deviceId });
    const grant = f.nodeDirectory.issue(admin.user.id, registration.deviceId, { action: "status" });
    const authorizeAgain = () => request(f.base, `/auth/device?callback=${encodeURIComponent(callback)}&code_challenge=${validChallenge}&state=${"t".repeat(32)}&installation_id=installation-0001&device_name=Mac%20mini&platform=macOS`, { jar: adminJar });
    const abandoned = new URL((await authorizeAgain()).headers.get("location")).searchParams.get("code");
    const revoked = await request(f.base, `/api/cloud-devices/${registration.deviceId}`, {
      method: "DELETE", jar: adminJar, csrf: admin.csrfToken,
    });
    expect(revoked.status).toBe(200);
    expect(socket.close).toHaveBeenCalledWith(4003, "device authorization expired");
    expect(f.nodeDirectory.read(admin.user.id, registration.deviceId)).toBeNull();
    expect(await (await request(f.base, "/api/cloud-auth/devices", { jar: adminJar })).json()).toEqual({ devices: [] });

    const oldAuthorization = { authorization: `Bearer ${registration.deviceToken}` };
    expect((await request(f.base, "/api/cloud-auth/devices/self/heartbeat", {
      method: "POST", headers: oldAuthorization, body: {},
    })).status).toBe(401);
    const installation = { installationId: "installation-0001", deviceName: "Mac mini", platform: "macOS" };
    expect((await request(f.base, "/api/cloud-auth/devices", {
      method: "POST", jar: adminJar, csrf: admin.csrfToken, body: installation,
    })).status).toBe(405);
    const exchange = (code: string | null) => request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST", body: { ...installation, code, codeVerifier: verifier },
    });
    expect((await exchange(abandoned)).status).toBe(403);

    const newCode = new URL((await authorizeAgain()).headers.get("location")).searchParams.get("code");
    const recovered = await exchange(newCode);
    expect(recovered.status).toBe(201);
    const device = await recovered.json();
    expect(device.deviceId).toBe(registration.deviceId);
    expect(device.deviceToken).not.toBe(registration.deviceToken);
    expect((await request(f.base, "/api/cloud-auth/devices/self/claim", {
      method: "POST", headers: { authorization: `Bearer ${device.deviceToken}` }, body: { grant },
    })).status).toBe(404);
    expect(await (await request(f.base, "/api/cloud-auth/devices", { jar: adminJar })).json()).toMatchObject({ devices: [{ id: device.deviceId }] });
  });

  it("binds PKCE codes to one installation and consumes them exactly once", async () => {
    const f = await fixture();
    const adminJar = cookieJar();
    await setupAdmin(f.base, adminJar);
    const verifier = "b".repeat(64);
    const challenge = Buffer.from(
      await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const authorize = await request(
      f.base,
      `/auth/device?callback=${encodeURIComponent("http://127.0.0.1:43123/callback")}&code_challenge=${challenge}&state=${"u".repeat(32)}&installation_id=installation-bound-01&device_name=Mac&platform=macOS`,
      { jar: adminJar },
    );
    const code = new URL(authorize.headers.get("location")).searchParams.get("code");

    const wrongInstallation = await request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST",
      body: {
        code,
        codeVerifier: verifier,
        installationId: "installation-other-01",
        deviceName: "Other Mac",
        platform: "macOS",
      },
    });
    expect(wrongInstallation.status).toBe(403);

    const accepted = await request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST",
      body: {
        code,
        codeVerifier: verifier,
        installationId: "installation-bound-01",
        deviceName: "Mac",
        platform: "macOS",
      },
    });
    expect(accepted.status).toBe(201);

    const repeated = await request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST",
      body: {
        code,
        codeVerifier: verifier,
        installationId: "installation-bound-01",
        deviceName: "Mac",
        platform: "macOS",
      },
    });
    expect(repeated.status).toBe(403);
  });

  it("rejects device-login callbacks outside the dedicated CLI callback path", async () => {
    const f = await fixture();
    const adminJar = cookieJar();
    await setupAdmin(f.base, adminJar);
    const verifier = "d".repeat(64);
    const challenge = Buffer.from(
      await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const response = await request(
      f.base,
      `/auth/device?callback=${encodeURIComponent("http://127.0.0.1:43123/admin")}&code_challenge=${challenge}&state=${"w".repeat(32)}&installation_id=installation-callback-01&device_name=Mac&platform=macOS`,
      { jar: adminJar },
    );
    expect(response.status).toBe(400);
  });

  it("expires OAuth authorization codes", async () => {
    let clock = Date.parse("2026-12-04T00:00:00.000Z");
    const f = await fixture({ now: () => clock });
    const adminJar = cookieJar();
    await setupAdmin(f.base, adminJar);
    const verifier = "c".repeat(64);
    const challenge = Buffer.from(
      await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const authorize = await request(
      f.base,
      `/auth/device?callback=${encodeURIComponent("http://127.0.0.1:43123/callback")}&code_challenge=${challenge}&state=${"v".repeat(32)}&installation_id=installation-expired-01&device_name=Mac&platform=macOS`,
      { jar: adminJar },
    );
    const code = new URL(authorize.headers.get("location")).searchParams.get("code");
    clock += 3 * 60 * 1000;
    const expired = await request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST",
      body: {
        code,
        codeVerifier: verifier,
        installationId: "installation-expired-01",
        deviceName: "Mac",
        platform: "macOS",
      },
    });
    expect(expired.status).toBe(403);
  });

  it("closes existing WebSocket and streaming responses when the account session logs out", async () => {
    const f = await fixture();
    const jar = cookieJar();
    const admin = await setupAdmin(f.base, jar);
    const identity = await request(f.base, "/api/probe", { jar }).then(response => response.json());

    const socket = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      terminate: vi.fn(),
    });
    f.gateway.track(socket, {
      userId: admin.user.id,
      username: "admin",
      sessionId: identity.sessionId,
      deviceId: "browser-device",
    });

    const controller = new AbortController();
    const stream = fetch(new URL("/api/hold", f.base), {
      headers: { cookie: jar.header() },
      signal: controller.signal,
    });
    const response = await stream;
    expect(response.status).toBe(200);

    const logout = await request(f.base, "/api/cloud-auth/logout", {
      method: "POST",
      jar,
      csrf: admin.csrfToken,
    });
    expect(logout.status).toBe(200);
    expect(socket.close).toHaveBeenCalledWith(4003, "account session expired");
    expect(socket.terminate).toHaveBeenCalled();
    const outcome = await Promise.race([
      response.text().then(() => "ended", () => "closed"),
      new Promise(resolve => setTimeout(() => resolve("timeout"), 500)),
    ]);
    expect(["ended", "closed"]).toContain(outcome);
  });

  it("revokes device-bound streams without logging out the account", async () => {
    const f = await fixture();
    const jar = cookieJar();
    await setupAdmin(f.base, jar);
    const verifier = "e".repeat(64);
    const challenge = Buffer.from(
      await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const authorize = await request(
      f.base,
      `/auth/device?callback=${encodeURIComponent("http://127.0.0.1:43123/callback")}&code_challenge=${challenge}&state=${"x".repeat(32)}&installation_id=installation-revoke-stream&device_name=Mac&platform=macOS`,
      { jar },
    );
    const code = new URL(authorize.headers.get("location")).searchParams.get("code");
    const registration = await request(f.base, "/api/cloud-auth/oauth/exchange", {
      method: "POST",
      body: {
        code,
        codeVerifier: verifier,
        installationId: "installation-revoke-stream",
        deviceName: "Mac",
        platform: "macOS",
      },
    }).then(response => response.json());

    const identity = await request(f.base, "/api/probe", { jar }).then(response => response.json());
    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), terminate: vi.fn() });
    f.gateway.track(socket, {
      userId: registration.accountId,
      username: "admin",
      sessionId: identity.sessionId,
      deviceId: registration.deviceId,
    });

    const revoke = await request(f.base, "/api/cloud-auth/devices/self", {
      method: "DELETE",
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    expect(revoke.status).toBe(200);
    expect(socket.close).toHaveBeenCalledWith(4003, "device authorization expired");
    expect(socket.terminate).toHaveBeenCalled();
  });
});

it("keeps public previews read-only, checks membership and CSRF and gates agent requests", async () => {
  const f = await fixture();
  const owner = cookieJar(), guest = cookieJar();
  const admin = await setupAdmin(f.base,owner);
  const host = {userId:admin.user.id,node:"mac",name:"owner"};
  const rooms = new SharedRooms(new SQLiteSharedRoomRepository(f.database));
  const data = {op:"publish",source:"x",title:"公开",agents:[{id:"a",name:"开发"}],
    messages:[{id:"first",author:"Agent",text:"hello"}],requireCode:true};
  const r = rooms.host(host,data)!;
  const path = "/api/s/"+r.token;
  const page = await request(f.base,"/s/"+r.token);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("加入群聊");
  const read = () => request(f.base,path).then(r => r.json());
  expect(await read()).toMatchObject({joined:false,messages:[{text:"hello"}],members:[]});
  const send = {op:"send",id:"m",text:"@开发 请求",target:"a:a"};
  const post = (body,jar?,csrf?) => request(f.base,path,{method:"POST",jar,csrf,body});
  expect((await post(send)).status).toBe(401);
  const registration = await request(f.base,"/api/cloud-auth/register",{jar:guest,method:"POST",body:{
    username:"second-account",password:"correct-horse-456",invite:f.service.createInvite(host.userId).code,
  }});
  const {csrfToken} = await registration.json();
  expect(registration.status).toBe(201);
  const write = body => post(body,guest,csrfToken);
  expect((await write(send)).status).toBe(403);
  expect((await post({op:"join",code:r.code},guest)).status).toBe(403);
  expect((await write({op:"join"})).status).toBe(403);
  expect((await write({op:"join",code:r.code})).status).toBe(200);
  expect((await write({op:"join"})).status).toBe(200);
  expect((await write(send)).status).toBe(200);
  await write(send);
  const timeline = await read();
  expect(timeline.messages).toHaveLength(2);
  expect(timeline.messages[1].status).toBe("waiting");
  expect(timeline.taskVersion).toBeUndefined();
  expect((await request(f.base,path+"?board=1")).status).toBe(403);
  const board=await (await request(f.base,path+"?board=1",{jar:guest})).json();
  expect(board.tasks).toMatchObject([{seq:timeline.messages[1].seq,status:"waiting"}]);
  expect((await request(f.base,path+"?board=1&task=-1",{jar:guest})).status).toBe(400);
  const task=board.tasks[0];
  expect((await post({op:"task",seq:task.seq,version:task.version,change:{action:"finish",note:"x"}},guest)).status).toBe(403);
  expect(rooms.host(host,{op:"sync",source:"x",agents:data.agents})?.jobs).toEqual([]);
  const seq = timeline.messages[1].seq;
  const allow = {op:"decide",seq,allow:true};
  expect((await write(allow)).status).toBe(403);
  expect((await post(allow,owner,admin.csrfToken)).status).toBe(200);
  expect(rooms.host(host,{op:"status",source:"x"})?.jobs).toHaveLength(1);
  expect(rooms.host(host,{op:"sync",source:"x",ack:[{seq,status:"queued"}]})?.jobs).toHaveLength(0);
  const detail=await (await request(f.base,path+"?board=1&task="+seq,{jar:owner})).json();
  expect(detail.events.map(e=>e.status)).toEqual(["queued","approved","waiting"]);
  expect(rooms.host({...host,node:"other"},{op:"revoke",source:"x"})).toBeNull();
  rooms.host(host,{op:"rotate",source:"x"});
  expect((await request(f.base,path)).status).toBe(404);
  expect((await request(f.base,"/api/rooms/"+r.room,{jar:guest})).status).toBe(200);
  rooms.host(host,{op:"revoke",source:"x"});
  expect((await request(f.base,"/api/rooms/"+r.room,{jar:guest})).status).toBe(404);
});

it("limits new joins, rotates independent invites, preserves membership on unlisting and freezes snapshots",async()=>{
  const {database}=await fixture();
  const service=new SharedRooms(new SQLiteSharedRoomRepository(database));
  const host={node:"mac",userId:"owner",name:"发起人"};
  const guest={id:"guest",name:"客人"};
  const r=service.host(host,{op:"publish",source:"r",maxJoins:1,requireCode:true,validDays:1})!;
  const invite=service.host(host,{op:"rotateCode",source:"r"})!;
  expect(invite.token).toBe(r.token);
  expect(()=>service.resolve(r.code)).toThrow();
  service.write(r.token,guest,{op:"join",code:invite.code});
  service.write(r.token,guest,{op:"join",code:invite.code});
  expect(()=>service.write(r.token,{id:"other",name:"路人"},{op:"join",code:invite.code})).toThrow("上限");
  service.host(host,{op:"unlist",source:"r"});
  expect(()=>service.read(r.token)).toThrow("失效");
  expect(()=>service.resolve(invite.code)).toThrow("无效");
  expect(service.read(r.room,guest.id).joined).toBe(true);
  const next=service.host(host,{op:"rotate",source:"r"})!;
  expect(next.visible).toBe(true);
  expect(next.remaining).toBe(1);
  const spy=vi.spyOn(Date,"now").mockReturnValue(next.expires+1);
  try { expect(()=>service.read(next.token)).toThrow("失效"); }
  finally { spy.mockRestore(); }
  const snap=service.host(host,{op:"publish",source:"s",snapshot:true,messages:[{id:"1",author:"人",text:"原文"}]})!;
  service.host(host,{op:"publish",source:"s",messages:[{id:"2",author:"人",text:"新增"}]});
  expect(service.read(snap.token).messages.map(m=>m.text)).toEqual(["原文"]);
  expect(()=>service.write(snap.token,guest,{op:"join"})).toThrow("快照");
});

it("shows only active memberships with bounded room previews and no share credentials",async()=>{
  const f=await fixture(), jar=cookieJar();
  const admin=await setupAdmin(f.base,jar);
  const host={userId:admin.user.id,node:"test",name:"林可"};
  const service=new SharedRooms(new SQLiteSharedRoomRepository(f.database));
  const create=(source:string,snapshot=false)=>service.host(host,{
    op:"publish",source,title:"同名讨论",snapshot,messages:[{id:"1",author:"Agent",text:"文".repeat(150)}],
  })!;
  const room=create("chat"),snap=create("frozen",true);
  const guest={id:"viewer",name:"许言"};
  service.write(room.token,guest,{op:"join"});
  expect((await (await request(f.base,"/api/rooms")).json()).rooms).toEqual([]);
  const result=await (await request(f.base,"/api/rooms",{jar})).json();
  expect(result.rooms).toHaveLength(2);
  expect(result.rooms).toContainEqual({
    id:room.room,title:"同名讨论",ownerName:"林可",snapshot:false,memberCount:2,
    lastText:"文".repeat(100),lastAt:expect.any(Number),
  });
  expect(result.rooms).toContainEqual(expect.objectContaining({id:snap.room,snapshot:true}));
  expect(service.list(guest.id).map(entry=>entry.id)).toEqual([room.room]);
  service.write(room.token,{id:host.userId,name:host.name},{op:"remove",userId:guest.id});
  expect(service.list(guest.id)).toEqual([]);
  service.host(host,{op:"revoke",source:"chat"});
  expect(service.list(host.userId).map(entry=>entry.id)).toEqual([snap.room]);
});

it("streams only the authorized room, resumes the growing tail and closes on revocation", async () => {
  const f=await fixture();
  const host={userId:"owner",node:"mac",name:"owner"};
  const data={source:"shared-session",op:"publish",messages:[{id:"answer",author:"Agent",text:"one"}]};
  const r=f.sharing.host(host,data)!;
  const path="/api/s/"+r.token;
  const headers={accept:"text/event-stream"};
  const open=async()=>{
    const response=await request(f.base,path+"?after=0",{headers});
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const stream=response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer="";
    return {stream,async next(){
      while(!buffer.includes("\n\n")){
        const result=await stream.read();
        if(result.done)return null;
        buffer+=result.value;
      }
      const frame=buffer.slice(0,buffer.indexOf("\n\n"));
      buffer=buffer.slice(frame.length+2);
      return JSON.parse(frame.split("data: ")[1]);
    }};
  };
  const first=await open();
  const initial=await first.next();
  expect(initial).toMatchObject({joined:false,members:[],messages:[{text:"one"}]});
  const live={op:"live",room:r.room,source:data.source,live:{id:"temp",author:"Agent",text:"private"}};
  f.sharing.host({...host,node:"elsewhere"},live);
  f.sharing.host(host,{...live,room:"other"});
  f.sharing.host(host,{...live,live:{...live.live,text:"one two"}});
  expect(await first.next()).toEqual({...live.live,text:"one two"});
  expect((await (await request(f.base,path)).json()).messages).toEqual(initial.messages);
  const finish=(text:string)=>f.sharing.host(host,{...data,op:"sync",messages:[{...data.messages[0],text}]});
  finish("one two three");
  expect((await first.next()).messages).toMatchObject([{seq:initial.messages[0].seq,text:"one two three"}]);
  await first.stream.cancel();
  finish("one two three four");
  const second=await open();
  expect((await second.next()).messages).toMatchObject([{seq:initial.messages[0].seq,text:"one two three four"}]);
  f.sharing.host(host,{op:"revoke",source:data.source});
  expect(await second.next()).toBeNull();
  expect((await request(f.base,path,{headers})).status).toBe(404);
},20000);
