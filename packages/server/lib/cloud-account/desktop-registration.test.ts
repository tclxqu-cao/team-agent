import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SQLiteAuthStore } from "../../../core/src/infrastructure/persistence/access/SQLiteAuthStore";
import { WebAuthService } from "../../../core/src/domain/auth/WebAuthService";
import * as accountApi from "../../../cli/src/account/cloud-account";
import { createCloudAuthGateway } from "@agent/cloud";
import { createDesktopCloudAccountGateway } from "@agent/cloud";

it("registers and binds desktop devices using either password or a one-time phone code", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "agentroam-desktop-registration-"));
  const servers: ReturnType<typeof createServer>[] = [];
  async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind");
    return `http://127.0.0.1:${address.port}`;
  }
  const store = new SQLiteAuthStore(join(dataDir, "accounts"));
  const service = new WebAuthService(store);
  const received: { phone: string; code: string }[] = [];
  let time = Date.now();
  const gateway = createCloudAuthGateway({
    service, passwordSignup: "1", now: () => time,
    sendPhoneCode: async (message: { phone: string; code: string }) => { received.push(message); },
  });
  try {
    await service.setup("preview-admin", "preview-only-password", { ip: "127.0.0.1", userAgent: "test" });
    const serverUrl = await listen((req, res) => { void gateway.handle(req, res); });
    async function desktop(name: string) {
      const bridge = createDesktopCloudAccountGateway({
        dataDir: join(dataDir, name), authenticate: () => true, developmentServerUrl: serverUrl,
        loadAccountApi: async () => accountApi,
      });
      const url = await listen((req, res) => { bridge.handle(req, res); });
      return (body?: object) => fetch(`${url}/api/desktop/cloud-account`, {
        ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
    }
    const first = await desktop("password-signup");
    expect(await first().then(response => response.json())).toMatchObject({ signupMethods: { password: true, phone: true } });
    const credentials = { username: "preview-user", password: "preview-only-password" };
    const passwordRegistered = await first({ ...credentials, operation: "register-password" });
    expect(passwordRegistered.status).toBe(200);
    const firstStatus = await passwordRegistered.json();
    expect(firstStatus).toMatchObject({ loggedIn: true, tokenPresent: true });
    expect(store.findUserById(firstStatus.accountId)?.isAdmin).toBe(false);
    const passwordLogin = await desktop("password-login");
    expect(await passwordLogin(credentials).then(response => response.json())).toMatchObject({
      loggedIn: true, accountId: firstStatus.accountId,
    });
    expect((await passwordLogin({ ...credentials, operation: "register-password" })).status).toBe(409);

    const phoneSignup = await desktop("phone-signup");
    const phoneLogin = await desktop("phone-login");
    const phone = "+12025550123";
    const sendCode = { operation: "send-phone-code", phone };
    const sent = await phoneSignup({ ...sendCode, purpose: "register" });
    expect(await sent.json()).toEqual({ retryAfterSeconds: 60 });
    expect(received[0].phone).toBe(phone);
    expect((await phoneSignup({ ...sendCode, purpose: "register" })).status).toBe(429);
    const code = received[0].code;
    expect((await phoneLogin({ operation: "register-phone", phone, code })).status).toBe(400);
    expect((await phoneSignup({ operation: "login-phone", phone, code })).status).toBe(400);
    const created = await phoneSignup({ operation: "register-phone", phone, code });
    expect(created.status).toBe(200);
    const phoneStatus = await created.json();
    expect(phoneStatus).toMatchObject({ loggedIn: true, tokenPresent: true });
    expect(store.findUserById(phoneStatus.accountId)).toMatchObject({ isAdmin: false, usernameDisplay: "手机尾号 0123" });
    expect((await phoneSignup({ operation: "register-phone", phone, code })).status).toBe(400);

    time += 61_000;
    expect((await phoneLogin({ ...sendCode, purpose: "login" })).status).toBe(200);
    const loggedIn = await phoneLogin({ operation: "login-phone", phone, code: received[1].code });
    expect(loggedIn.status).toBe(200);
    const secondStatus = await loggedIn.json();
    expect(secondStatus).toMatchObject({ loggedIn: true, accountId: phoneStatus.accountId });
    expect(secondStatus.deviceId).not.toBe(phoneStatus.deviceId);

    time += 61_000;
    expect((await phoneLogin({ ...sendCode, purpose: "login" })).status).toBe(200);
    time += 5 * 60_000 + 1;
    expect((await phoneLogin({ operation: "login-phone", phone, code: received[2].code })).status).toBe(400);
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    gateway.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
