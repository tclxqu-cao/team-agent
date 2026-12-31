import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const relayOrigin = "https://relay.example.test";
const password = "test-only-account-password";

async function unusedPort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

function session(response) {
  return response.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]).join("; ");
}

function relayHealth(port) {
  return new Promise((resolve, reject) => {
    const req = get({ hostname: "127.0.0.1", port, path: "/health", headers: { host: new URL(relayOrigin).host } }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
  });
}

test("standalone service serves account administration and validates device connections", { timeout: 40_000 }, async () => {
  const data = await mkdtemp(join(tmpdir(), "agentroam-cloud-service-"));
  const gatewayPort = await unusedPort();
  let relayPort = await unusedPort();
  while (relayPort === gatewayPort) relayPort = await unusedPort();
  const base = `http://127.0.0.1:${gatewayPort}`;
  const keyFile = join(data, "relay.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const artifact = process.env.AGENTROAM_CLOUD_ARTIFACT_DIR ?? fileURLToPath(new URL("./dist", import.meta.url));
  const service = spawn(process.execPath, [resolve(artifact, "service.mjs")], {
    cwd: data,
    env: {
      ...process.env,
      AGENT_DATA_DIR: data, GATEWAY_PORT: String(gatewayPort), RELAY_PORT: String(relayPort),
      RELAY_PRIVATE_KEY_FILE: keyFile, RELAY_PUBLIC_ORIGIN: relayOrigin,
      AGENTROAM_CLOUD_WORKSPACE_IMAGE: "", AGENT_SETUP_TOKEN: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  service.stderr.on("data", chunk => { errors += chunk; });
  const exited = once(service, "exit");
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const read = (path, cookie) => fetch(base + path, { headers: { cookie }, redirect: "manual" });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 75 && service.exitCode === null; attempt++) {
      const gateway = await fetch(base + "/health", { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (gateway?.ok && await relayHealth(relayPort).catch(() => null) === 200) { ready = true; break; }
      await delay(100);
    }
    assert.ok(ready, errors);
    const setupPage = await fetch(base + "/login");
    assert.match(await setupPage.text(), /初始化服务器/);
    assert.match(setupPage.headers.get("content-security-policy"), /img-src 'self'/);
    for (const name of ["ink-hills.webp", "ink-hills-mobile.webp"]) {
      const artwork = await fetch(base + "/account/" + name);
      assert.equal(artwork.status, 200);
      assert.equal(artwork.headers.get("content-type"), "image/webp");
      const bytes = Buffer.from(await artwork.arrayBuffer());
      assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
      assert.equal(artwork.headers.get("set-cookie"), null);
    }

    const setup = await post("/api/cloud-auth/setup", { username: "admin", password }, { origin: base });
    assert.equal(setup.status, 201);
    const loginPage = await (await fetch(base + "/login")).text();
    assert.match(loginPage, /<h1>账号登录<\/h1>/);
    assert.ok(loginPage.includes('window.location.assign("/cloud-admin")'));
    const webLogin = await (await fetch(base + "/login?next=%2Fweb")).text();
    assert.ok(webLogin.includes('window.location.assign("/web")'));
    const adminCookie = session(setup);
    const { csrfToken: adminCsrf } = await setup.json();
    const invite = await post("/api/cloud-auth/invites", {}, { origin: base, cookie: adminCookie, "x-csrf-token": adminCsrf });
    assert.equal(invite.status, 201);
    const { inviteCode, code } = await invite.json();
    const registration = await post("/api/cloud-auth/register", {
      username: "guest", password, invite: inviteCode ?? code,
    }, { origin: base });
    assert.equal(registration.status, 201);
    const guestCookie = session(registration);
    const { csrfToken: guestCsrf, user: guest } = await registration.json();
    assert.equal((await read("/cloud-admin", guestCookie)).status, 403);
    assert.equal((await read("/cloud-admin?section=login", guestCookie)).status, 403);
    assert.equal((await read("/cloud-admin?section=configuration", guestCookie)).status, 403);
    const invitePage = "/cloud-admin?section=invites";
    assert.equal((await read(invitePage, guestCookie)).status, 403);
    const adminHeaders = { origin: base, cookie: adminCookie, "x-csrf-token": adminCsrf };
    const batch = await post(invitePage, { action: "create", count: 2, days: 7 }, adminHeaders);
    assert.equal(batch.status, 201);
    const { issued } = await batch.json();
    assert.equal(issued.length, 2);
    const cancel = { action: "revoke", id: issued[0].id };
    assert.equal((await post(invitePage, cancel, { origin: base, cookie: guestCookie, "x-csrf-token": guestCsrf })).status, 403);
    assert.equal((await post(invitePage, cancel, adminHeaders)).status, 200);
    const history = await (await read(invitePage, adminCookie)).text();
    assert.match(history, /邀请码管理/);
    assert.match(history, /已使用/);
    assert.match(history, /已作废/);
    assert.match(history, /未使用/);
    assert.match(history, /guest/);
    for (const item of issued) assert.ok(!history.includes(item.code));
    const personalLogin = await read("/account/activity?section=login&q=admin", guestCookie);
    assert.equal(personalLogin.status, 200);
    const loginHistory = await personalLogin.text();
    assert.match(loginHistory, /我的登录记录/);
    assert.match(loginHistory, /注册登录/);
    assert.doesNotMatch(loginHistory, /初始化登录|搜索用户名|用户管理/);
    assert.match(await (await read("/web", guestCookie)).text(), /account\/activity\?section=configuration/);
    const passwordPage = await (await read("/account/password", adminCookie)).text();
    assert.match(passwordPage, /确认新密码/);
    assert.match(passwordPage, /新密码至少 10 位/);
    assert.equal(passwordPage.match(/minlength="10"/g)?.length, 2);
    assert.equal(passwordPage.match(/type="button" aria-controls=/g)?.length, 3);
    const change = currentPassword => post("/api/cloud-auth/change-password", {
      currentPassword, newPassword: "test-only-next-password",
    }, { origin: base, cookie: adminCookie, "x-csrf-token": adminCsrf });
    assert.equal((await change("incorrect-password")).status, 401);
    assert.equal((await change(password)).status, 200);
    const signIn = password => post("/api/cloud-auth/login", { username: "admin", password }, { origin: base });
    assert.equal((await signIn(password)).status, 401);
    const newLogin = await signIn("test-only-next-password");
    assert.equal(newLogin.status, 200);
    const loginEvents = await (await read("/cloud-admin?section=login&q=admin", session(newLogin))).text();
    assert.match(loginEvents, /密码登录/);
    assert.match(loginEvents, /127\.0\.0\.1/);
    assert.match(loginEvents, /失败（401）/);
    assert.match(loginEvents, /成功/);
    const changes = await (await read("/cloud-admin?section=configuration&q=admin", adminCookie)).text();
    assert.match(changes, /修改密码/);
    assert.match(changes, /失败（401）/);
    assert.match(changes, /成功/);
    assert.doesNotMatch(changes + loginEvents, /test-only-/);
    assert.match(await (await read("/cloud-admin", adminCookie)).text(), /guest/);
    const bots = await read("/cloud-admin?section=bots", adminCookie);
    assert.equal(bots.status, 200);
    assert.match(await bots.text(), /云端会话/);

    const login = await post("/api/cloud-auth/devices/login", {
      username: "guest", password, installationId: "standalone-device", deviceName: "Fixture desktop", platform: "test",
    });
    assert.equal(login.status, 200);
    const { deviceId, deviceToken } = await login.json();
    const personalChanges = await (await read("/account/activity?section=configuration&user=admin", guestCookie)).text();
    assert.match(personalChanges, /我的配置记录/);
    assert.match(personalChanges, /授权设备/);
    assert.doesNotMatch(personalChanges, /失败（401）|<td>修改密码<\/td>|管理后台/);
    const ownChanges = await (await read("/account/activity?section=configuration", adminCookie)).text();
    assert.match(ownChanges, /<td>修改密码<\/td>/);
    assert.doesNotMatch(ownChanges, /授权设备/);
    assert.match(await (await read("/cloud-admin?section=configuration", adminCookie)).text(), /授权设备/);
    const deviceOrigin = `https://d-${deviceId.replaceAll("-", "")}.${new URL(relayOrigin).hostname}`;
    const deviceHeaders = { authorization: `Bearer ${deviceToken}` };
    const heartbeat = await post("/api/cloud-auth/devices/self/heartbeat", {
      origin: deviceOrigin,
      catalog: { agents: [], projects: [], sessions: [{ id: "local-only", title: "Local session should stay out of admin" }] },
    }, deviceHeaders);
    assert.equal(heartbeat.status, 200);
    const devices = await (await read("/api/cloud-devices", guestCookie)).json();
    assert.equal(devices.devices[0].id, deviceId);
    assert.equal(devices.devices[0].online, true);
    const detail = await read(`/cloud-admin?user=${guest.id}&device=${deviceId}`, adminCookie);
    assert.equal(detail.status, 200);
    const detailPage = await detail.text();
    assert.doesNotMatch(detailPage, /Local session should stay out of admin/);
    assert.match(detailPage, /仅限账号 <bdi>guest<\/bdi> 登录后连接/);
    assert.match(detailPage, /公网已连接/);
    assert.ok(detailPage.includes(`data-copy="/cloud-device/${deviceId}"`));
    assert.ok(!detailPage.includes(`href="/cloud-device/${deviceId}"`));
    assert.match(await (await read("/web", guestCookie)).text(), /Fixture desktop/);
    assert.equal((await read(`/cloud-device/${deviceId}`, adminCookie)).status, 404);
    const phonePage = cookie => fetch(base + `/cloud-device/${deviceId}`, { headers: { cookie, accept: "text/html" } });
    const adminPrompt = await phonePage(adminCookie);
    assert.equal(adminPrompt.status, 403);
    assert.match(await adminPrompt.text(), /请使用设备所属账号.*<bdi>guest<\/bdi>/s);
    assert.match(await (await phonePage(guestCookie)).text(), /id="connect"/);
    const openPath = `/api/cloud-devices/${deviceId}/open`;
    const denied = await post(openPath, {}, { origin: base, cookie: adminCookie, "x-csrf-token": adminCsrf });
    assert.equal(denied.status, 404);
    const opened = await post(openPath, {}, { origin: base, cookie: guestCookie, "x-csrf-token": guestCsrf });
    assert.equal(opened.status, 200);
    const destination = new URL((await opened.json()).url);
    assert.equal(destination.origin, deviceOrigin);
    const grant = new URLSearchParams(destination.hash.slice(1)).get("grant");
    assert.ok(grant);
    assert.equal((await post("/api/cloud-auth/devices/self/claim", { grant }, deviceHeaders)).status, 200);
    assert.equal((await post("/api/cloud-auth/devices/self/claim", { grant }, deviceHeaders)).status, 404);
    assert.equal((await post("/api/cloud-auth/devices/self/heartbeat", { origin: null }, deviceHeaders)).status, 200);
    const noRelay = await (await phonePage(guestCookie)).text();
    assert.match(noRelay, /在线，公网未连接/);
    assert.doesNotMatch(noRelay, /id="connect"/);
    assert.match(await (await phonePage(adminCookie)).text(), /手机扫码连接/);
    assert.match(await (await read(`/cloud-admin?user=${guest.id}`, adminCookie)).text(), /在线，公网未连接/);
  } finally {
    service.kill("SIGTERM");
    await exited;
    await rm(data, { recursive: true, force: true });
  }
});
