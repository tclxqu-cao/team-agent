import { mkdtempSync, rmSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SQLiteAuthStore } from "../../core/src/infrastructure/persistence/access/SQLiteAuthStore.ts";
import { WebAuthService } from "../../core/src/domain/auth/WebAuthService.ts";
import { createCloudNodeDirectory } from "./cloud-node-directory.mjs";
import { CLOUD_AUTH_COOKIE, CLOUD_CSRF_COOKIE, createCloudAuthGateway } from "./cloud-auth-gateway.mjs";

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

async function fixture(options: { now?: () => number; publicRateLimits?: Record<string, { limit: number; windowMs: number }> } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "customer-agent-cloud-gateway-"));
  temporaryDirectories.push(directory);
  const service = new WebAuthService(new SQLiteAuthStore(directory));
  const consoleStore = {
    listTabs: userId => [{ id: `tab-${userId}` }],
    getPreferences: userId => ({ userId, theme: "glass" }),
    getDeviceState: (userId, deviceId) => ({ userId, deviceId }),
  };
  const nodeDirectory = createCloudNodeDirectory(directory);
  const gateway = createCloudAuthGateway({
    service,
    nodeDirectory,
    consoleStore,
    setupToken: "setup-secret",
    internalToken: "internal-gateway-secret",
    publicRateLimits: options.publicRateLimits,
    now: options.now,
  });
  const server = createServer((req, res) => {
    void gateway.handle(req, res).then(handled => {
      if (handled) return;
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
  return { base, gateway, service, nodeDirectory };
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
    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), terminate: vi.fn() });
    f.gateway.track(socket, { userId: admin.user.id, username: "admin", sessionId: "browser-session", deviceId: registration.deviceId });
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

    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), terminate: vi.fn() });
    f.gateway.track(socket, {
      userId: registration.accountId,
      username: "admin",
      sessionId: "browser-session",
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
