import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { afterEach, expect, it } from "vitest";
import { WebAuthService, SQLiteAuthStore } from "@agent/core";
import { REMOTE_DESKTOP_CONNECTION_PATH } from "@agent/core/browser";
import { createCloudAuthGateway } from "@agent/cloud";
import { createCloudNodeDirectory } from "@agent/cloud";
import {
  browserCloudWorkspacePath, desktopWorkspacePath, forwardBrowserCloudWorkspace,
  forwardDesktopWorkspace, forwardNodeWorkspace, nodeWorkspacePath,
} from "@agent/cloud";
import { createWorkspaceLanRouter, listenLanWorkspace } from "@agent/cloud";
import { createDesktopViewerAccess } from "@agent/remote-desktop/interfaces/desktop-viewer-access.mjs";
import { scopedSharedService } from "../../../shared/src/workspace-ui/lib/connection/desktop-workspace";
import type { SharedServiceApi } from "../../../shared/src/workspace-ui/lib/connection/shared-service";

const servers: ReturnType<typeof createServer>[] = [];
const directories: string[] = [];
const listeners: Array<Awaited<ReturnType<typeof listenLanWorkspace>>> = [];
afterEach(async () => {
  for (const listener of listeners.splice(0)) listener.close();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind");
  return `http://127.0.0.1:${address.port}`;
}

function simulatedWorkspace(name: string, sessionCount: number) {
  const sessions = Array.from({ length: sessionCount }, (_, index) => ({ id: String(index), title: `${name} 会话 ${index}` }));
  const bots = [{ id: "bot-1", name: `${name} Bot` }];
  const groups = [{ id: "group-1", name: `${name} 群聊` }];
  const memories = [`${name} 记忆`];
  const languageServers = [`${name} LSP`];
  let modelId = `${name} 模型`;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url?.split("?", 1)[0];
    if (path === "/api/sessions/0/changes") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(`id: 2\ndata: ${name}:${req.headers["last-event-id"]}\n\n`);
    }
    let body;
    if (req.method === "POST") {
      let text = "";
      for await (const chunk of req) text += chunk;
      body = JSON.parse(text);
    }
    let result;
    if (path === "/api/business" && body?.method === "listMemories") result = memories;
    else if (path === "/api/business" && body?.method === "readMemoryEngineSettings") result = { configuredEngine: name };
    else if (path === "/api/business" && body?.method === "lspList") result = languageServers;
    else if (path === "/api/business" && body?.method === "lspSave") {
      languageServers.push(body.args[0].name);
      result = null;
    } else if (path === "/api/business" && body?.method === "nativeSettings") {
      result = { items: [{ target: name, kind: body.args[0].kind }] };
    } else if (path === "/api/settings/magpie/models") result = { models: [name] };
    else if (path === "/api/business" && body?.method === "setMemory") {
      memories.push(body.args[0]);
      result = null;
    } else if (path === "/api/settings") {
      if (body) modelId = body.modelId;
      result = { modelId };
    } else if (path === "/api/settings/model-quotas") {
      const sources = [{ name, status: "ready", metrics: [{ label: "剩余额度", value: name === "A" ? "61%" : "23%" }] }];
      result = {
        readings: body.profileIds.map((profileId: string) => ({ profileId, status: "ready", sources })),
        codex: body.includeCodex ? { status: "ready", sources } : undefined,
      };
    } else if (path === "/api/collaboration" && body?.action === "sessionCatalog") {
      const offset = Number(body.cursor ?? "0");
      const data = sessions.slice(offset, offset + 20);
      result = { data, nextCursor: offset + 20 < sessions.length ? String(offset + 20) : null };
    } else if (path === "/api/collaboration" && body?.action === "groups") result = groups;
    else if (path === "/api/collaboration" && body?.action === "createGroup") {
      result = { id: "new-group", name: body.group.name };
      groups.push(result);
    } else if (path === "/api/personal-agent" && req.method === "GET") result = { bots };
    else if (path === "/api/personal-agent" && body?.action === "create-bot") {
      result = { id: "new-bot", name: body.profile.name };
      bots.push(result);
    } else if (path === "/api/sessions" && body) {
      result = { id: "new-session", title: body.title };
      sessions.unshift(result);
    } else if (path === "/api/sessions" && req.method === "GET") {
      result = sessions;
    } else return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  }
  return { handle, sessions, bots, groups };
}

it("routes sessions and settings to the selected A/B device while both share one cloud workspace", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentroam-desktop-workspaces-"));
  directories.push(dataDir);
  const auth = new WebAuthService(new SQLiteAuthStore(dataDir));
  const client = { ip: "127.0.0.1", userAgent: "isolated test" };
  const { user } = await auth.setup("isolated-user", "Preview-test-password-1", client);
  const other = await auth.registerWithInvite(auth.createInvite(user.id).code, "other-user", "Preview-test-password-2", client);
  const register = (name: string, userId = user.id) => auth.registerDevice(userId, { installationId: `fixture-device-${name}`, name, platform: "darwin" });
  const a = register("A"), b = register("B"), foreign = register("foreign", other.user.id);
  const directory = createCloudNodeDirectory(dataDir);
  const originB = `https://d-${b.device.id.replaceAll("-", "")}.${new URL(process.env.AGENTROAM_CLOUD_RELAY_URL || "https://connect.kaiwuyouwei.com").hostname}`;
  // The directory advertises one recent summary while the normal paginated API owns all 65 records.
  directory.update(b.device, originB, { sessions: [{ id: "0", title: "摘要", agentType: "codex" }] });
  const localA = simulatedWorkspace("A", 1), localB = simulatedWorkspace("B", 65), cloud = simulatedWorkspace("Cloud", 1);
  const localBOrigin = await listen((req, res) => {
    if (req.headers["x-agentroam-desktop-token"] !== "test-local-B") return res.writeHead(403).end();
    void localB.handle(req, res);
  });
  let nodeBOrigin: string;
  let relayRequests = 0;
  const gateway = createCloudAuthGateway({
    service: auth, nodeDirectory: directory,
    workspaceDeviceRequest: (url: URL, init: RequestInit) => {
      if (url.origin !== originB) throw new Error("Unexpected device relay");
      relayRequests += 1;
      return fetch(new URL(url.pathname, nodeBOrigin), init);
    },
    forwardWorkspaceAccount: (req: IncomingMessage, res: ServerResponse) => {
      if (req.headers["x-agentroam-user-id"] !== user.id) return res.writeHead(403).end();
      return cloud.handle(req, res);
    },
  });
  const serverUrl = await listen((req, res) => { void gateway.handle(req, res).then(handled => { if (!handled) res.writeHead(404).end(); }); });
  const readAccount = (device: typeof a) => async () => ({
    accountId: device.device.userId, nodeId: device.device.id, token: device.token, serverUrl,
  });
  let locked = false;
  let viewerTime = Date.now();
  const viewerAccess = createDesktopViewerAccess({ readAccount: readAccount(b), locked: () => locked, now: () => viewerTime });
  const handleTarget = (req: IncomingMessage, res: ServerResponse) => {
    expect(req.url).toBe(nodeWorkspacePath);
    void forwardNodeWorkspace(req, res, {
      readAccount: readAccount(b), locked: () => locked, localOrigin: localBOrigin,
      localHeaders: () => ({ "x-agentroam-desktop-token": "test-local-B" }),
      remoteDesktop: viewerAccess.issue,
    });
  };
  nodeBOrigin = await listen(handleTarget);
  const selectLan = createWorkspaceLanRouter();
  const desktop = (device: typeof a, workspace: typeof localA) => listen((req, res) => {
    if (req.url?.startsWith(`${desktopWorkspacePath}/`)) {
      void forwardDesktopWorkspace(req, res, {
        authenticate: request => request.headers["x-agentroam-desktop-token"] === "fixture-desktop", readAccount: readAccount(device), request: fetch,
        selectLan,
      });
    } else void workspace.handle(req, res);
  });
  const desktopA = await desktop(a, localA), desktopB = await desktop(b, localB);
  const prefixB = `${desktopWorkspacePath}/${user.id}/${b.device.id}`;
  const prefixCloud = `${desktopWorkspacePath}/${user.id}/cloud`;
  const headers = { "content-type": "application/json", "x-agentroam-desktop-token": "fixture-desktop" };
  const post = (base: string, path: string, body: object) => fetch(base + path, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const catalog = async (base: string, prefix = "", cursor?: string) => {
    const response = await post(base, prefix + "/api/collaboration", { action: "sessionCatalog", cursor });
    expect(response.status).toBe(200);
    return response.json();
  };
  let additionalSessionCount = 0;

  const privateInterface = Object.values(networkInterfaces()).flat().some(entry => entry && !entry.internal
    && entry.family === "IPv4" && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)/.test(entry.address));
  if (privateInterface) {
    let dropAfterWrite = false;
    const lanB = await listenLanWorkspace({
      handle(req: IncomingMessage, res: ServerResponse) {
        if (dropAfterWrite) {
          handleTarget(req, res);
          res.writeHead = () => {
            res.destroy();
            return res;
          };
          return;
        }
        handleTarget(req, res);
      },
      upgrade: (_req, socket) => socket.destroy(),
    });
    listeners.push(lanB);
    const route = lanB.route();
    expect(route).not.toBeNull();
    const advertised = await fetch(serverUrl + "/api/cloud-auth/devices/self/heartbeat", {
      method: "POST", headers: { authorization: `Bearer ${b.token}`, "content-type": "application/json" },
      body: JSON.stringify({ origin: null, lanRoute: route }),
    });
    expect(advertised.ok).toBe(true);
    expect(directory.readLanRoute(user.id, b.device.id)).toEqual(route);
    const requestGrant = (token: string, path: string) => fetch(serverUrl + "/api/cloud-auth/devices/self/lan-workspace", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: b.device.id, method: "GET", path }),
    });
    expect((await requestGrant(foreign.token, "/api/sessions")).status).toBe(404);
    expect((await requestGrant(a.token, "/api/desktop/cloud-account")).status).toBe(404);
    // LAN works with no relay route registered for B.
    expect((await catalog(desktopA, prefixB)).data).toEqual(localB.sessions.slice(0, 20));
    const stream = await fetch(desktopA + prefixB + "/api/sessions/0/changes", { headers: { ...headers, "last-event-id": "1" } });
    expect(await stream.text()).toContain("data: B:1");
    expect((await post(desktopA, prefixB + "/api/settings", { modelId: "LAN 模型" })).status).toBe(200);
    expect(await fetch(desktopA + prefixB + "/api/settings", { headers }).then(r => r.json())).toEqual({ modelId: "LAN 模型" });
    const wss = await fetch(desktopA + prefixB + REMOTE_DESKTOP_CONNECTION_PATH, { headers }).then(r => r.json());
    expect(wss).toMatchObject({ nonce: expect.any(String), lan: { certificate: route!.certificate, origin: expect.stringContaining(`:${route!.port}`) } });
    expect(relayRequests).toBe(0);

    directory.update(b.device, originB, null, route);
    dropAfterWrite = true;
    const count = localB.sessions.length;
    expect((await post(desktopA, prefixB + "/api/sessions", { title: "已写入但响应中断" })).status).toBe(502);
    expect(localB.sessions).toHaveLength(count + 1);
    additionalSessionCount++;
    expect(relayRequests).toBe(0);
    lanB.close();
    expect((await catalog(desktopA, prefixB)).data).toEqual(localB.sessions.slice(0, 20));
    expect(relayRequests).toBe(1);
  }

  expect((await catalog(desktopA)).data.map(row => row.title)).toEqual(["A 会话 0"]);
  const seen = [];
  let cursor: string | undefined;
  do {
    const page = await catalog(desktopA, prefixB, cursor);
    seen.push(...page.data);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual(localB.sessions);
  expect(await fetch(desktopA + prefixB + "/api/personal-agent?view=directory", { headers }).then(res => res.json())).toEqual({ bots: localB.bots });
  expect(await post(desktopA, prefixB + "/api/collaboration", { action: "groups" }).then(res => res.json())).toEqual(localB.groups);
  expect((await post(desktopA, prefixB + "/api/sessions", { title: "写入 B 会话" })).status).toBe(200);
  expect((await post(desktopA, prefixB + "/api/personal-agent", { action: "create-bot", profile: { name: "写入 B Bot" } })).status).toBe(200);
  expect((await post(desktopA, prefixB + "/api/collaboration", { action: "createGroup", group: { name: "写入 B 群聊" } })).status).toBe(200);
  expect(localA.sessions.map(row => row.title)).toEqual(["A 会话 0"]);
  expect(localA.bots).toHaveLength(1);
  expect(localA.groups).toHaveLength(1);
  expect(localB.sessions[0].title).toBe("写入 B 会话");
  expect(localB.bots[1].name).toBe("写入 B Bot");
  expect(localB.groups[1].name).toBe("写入 B 群聊");

  const accountDirectory = await fetch(serverUrl + "/api/cloud-auth/devices/self/directory", {
    headers: { authorization: `Bearer ${a.token}` },
  }).then(res => res.json());
  expect(accountDirectory.displayName).toBe("isolated-user");
  expect(accountDirectory.devices).toEqual([
    expect.objectContaining({ id: a.device.id, online: false }),
    expect.objectContaining({ id: b.device.id, origin: originB, online: true }),
  ]);
  const business = (prefix: string, method: string, args: unknown[] = []) => post(desktopA, prefix + "/api/business", { method, args });
  expect(await business(prefixB, "listMemories").then(res => res.json())).toEqual(["B 记忆"]);
  expect(await business(prefixB, "readMemoryEngineSettings").then(res => res.json())).toEqual({ configuredEngine: "B" });
  expect((await business(prefixB, "setMemory", ["写入 B 记忆"])).status).toBe(200);
  expect(await business(prefixB, "listMemories").then(res => res.json())).toEqual(["B 记忆", "写入 B 记忆"]);
  expect(await business("", "listMemories").then(res => res.json())).toEqual(["A 记忆"]);
  expect((await post(desktopA, prefixB + "/api/settings", { modelId: "写入 B 模型" })).status).toBe(200);
  expect(await fetch(desktopA + prefixB + "/api/settings", { headers }).then(res => res.json())).toEqual({ modelId: "写入 B 模型" });
  expect(await fetch(desktopA + "/api/settings", { headers }).then(res => res.json())).toEqual({ modelId: "A 模型" });

  const quotas = async (prefix = "") => {
    const response = await post(desktopA, prefix + "/api/settings/model-quotas", { profileIds: ["profile"], includeCodex: true });
    expect(response.status).toBe(200);
    const { readings, codex } = await response.json();
    return [readings[0].sources[0].metrics[0].value, codex.sources[0].metrics[0].value];
  };
  expect(await quotas()).toEqual(["61%", "61%"]);

  const transport = { request: (path: string, method: string, body?: string) => fetch(desktopA + path, { method, headers, body }).then(async res => ({ status: res.status, body: await res.text() })) } as SharedServiceApi;
  const localClient = scopedSharedService(transport);
  const remoteClient = scopedSharedService(transport, { accountId: user.id, target: b.device.id });
  const cloudClient = scopedSharedService(transport, { accountId: user.id, target: "cloud" });
  const read = async (api: SharedServiceApi, path: string) => JSON.parse((await api.request(path, "GET")).body);
  expect(await read(localClient, "/api/settings")).toEqual({ modelId: "A 模型" });
  expect(await read(remoteClient, "/api/settings")).toEqual({ modelId: "写入 B 模型" });
  await remoteClient.request("/api/settings", "POST", JSON.stringify({ modelId: "B 更新模型" }));
  expect(await read(remoteClient, "/api/settings")).toEqual({ modelId: "B 更新模型" });
  expect(await read(localClient, "/api/settings")).toEqual({ modelId: "A 模型" });
  expect(await read(cloudClient, "/api/settings")).toEqual({ modelId: "Cloud 模型" });
  const deviceOperation = async (api: SharedServiceApi, method: string, args: unknown[] = []) =>
    JSON.parse((await api.request("/api/business", "POST", JSON.stringify({ method, args }))).body);
  await deviceOperation(remoteClient, "lspSave", [{ name: "B 新 LSP" }]);
  expect(await deviceOperation(remoteClient, "lspList")).toEqual(["B LSP", "B 新 LSP"]);
  expect(await deviceOperation(localClient, "lspList")).toEqual(["A LSP"]);
  expect(await deviceOperation(cloudClient, "lspList")).toEqual(["Cloud LSP"]);
  expect(await deviceOperation(remoteClient, "nativeSettings", [{ kind: "lsp", action: "list" }]))
    .toEqual({ items: [{ target: "B", kind: "lsp" }] });
  const magpie = async (api: SharedServiceApi) =>
    JSON.parse((await api.request("/api/settings/magpie/models", "POST", "{}")).body);
  expect(await magpie(remoteClient)).toEqual({ models: ["B"] });
  expect(await magpie(localClient)).toEqual({ models: ["A"] });
  expect(await read(remoteClient, "/api/sessions")).toEqual(localB.sessions);
  expect(await read(localClient, "/api/sessions")).toEqual(localA.sessions);
  expect(await quotas(prefixB)).toEqual(["23%", "23%"]);
  expect(await quotas()).toEqual(["61%", "61%"]);

  const connectDesktop = (prefix: string) => fetch(desktopA + prefix + REMOTE_DESKTOP_CONNECTION_PATH, { headers });
  const { nonce } = await connectDesktop(prefixB).then(res => res.json());
  expect(await viewerAccess.consume(nonce)).toMatchObject({ accountId: user.id, deviceId: b.device.id, sourceDeviceId: a.device.id });
  expect(await viewerAccess.consume(nonce)).toBeNull();
  const expired = await connectDesktop(prefixB).then(res => res.json());
  viewerTime += 20_001;
  expect(await viewerAccess.consume(expired.nonce)).toBeNull();
  expect((await connectDesktop(prefixCloud)).status).toBe(404);

  const stream = await fetch(desktopA + prefixB + "/api/sessions/0/changes", { headers: { ...headers, "last-event-id": "1" } });
  expect(await stream.text()).toBe("id: 2\ndata: B:1\n\n");
  expect((await post(desktopA, prefixCloud + "/api/sessions", { title: "云端共享会话" })).status).toBe(200);
  expect((await catalog(desktopA, prefixCloud)).data).toEqual((await catalog(desktopB, prefixCloud)).data);
  expect(cloud.sessions[0].title).toBe("云端共享会话");
  expect((await catalog(desktopA)).data).toEqual(localA.sessions);

  const browser = (grant?: { accountId: string; nodeId: string }) => listen((req, res) => {
    void forwardBrowserCloudWorkspace(req, res, { grant, readAccount: readAccount(a) });
  });
  const browserA = await browser({ accountId: user.id, nodeId: a.device.id });
  const anonymous = await browser();
  const wrongDevice = await browser({ accountId: user.id, nodeId: b.device.id });
  const wrongAccount = await browser({ accountId: other.user.id, nodeId: a.device.id });
  const browserSettings = browserCloudWorkspacePath + "/api/settings";
  expect((await catalog(browserA, browserCloudWorkspacePath)).data).toEqual(cloud.sessions);
  expect(await fetch(browserA + browserCloudWorkspacePath + "/api/personal-agent").then(res => res.json()))
    .toEqual({ bots: cloud.bots });
  expect((await fetch(anonymous + browserSettings)).status).toBe(403);
  expect((await fetch(wrongDevice + browserSettings)).status).toBe(401);
  expect((await fetch(wrongAccount + browserSettings)).status).toBe(401);
  expect((await fetch(browserA + browserCloudWorkspacePath + "/api/desktop/identity")).status).toBe(404);
  expect((await fetch(browserA + browserCloudWorkspacePath + REMOTE_DESKTOP_CONNECTION_PATH)).status).toBe(404);
  const browserDevices = browserCloudWorkspacePath + "/devices";
  expect(await fetch(browserA + browserDevices).then(res => res.json())).toEqual({
    deviceId: a.device.id,
    devices: [{ id: a.device.id, name: "A", online: false }, { id: b.device.id, name: "B", online: true }],
  });
  expect((await fetch(anonymous + browserDevices)).status).toBe(403);
  expect((await post(browserA, browserDevices, {})).status).toBe(404);
  const browserStream = await fetch(browserA + browserCloudWorkspacePath + "/api/sessions/0/changes", { headers: { "last-event-id": "1" } });
  expect(await browserStream.text()).toBe("id: 2\ndata: Cloud:1\n\n");

  const foreignPrefix = `${desktopWorkspacePath}/${user.id}/${foreign.device.id}`;
  expect((await connectDesktop(foreignPrefix)).status).toBe(404);
  expect((await post(desktopA, foreignPrefix + "/api/sessions", { title: "Invalid target" })).status).toBe(404);
  expect((await business(foreignPrefix, "listMemories")).status).toBe(404);
  expect((await fetch(desktopA + prefixB + "/api/desktop/identity", { headers })).status).toBe(404);
  expect((await post(desktopA, prefixB + "/api/desktop-unlock", { action: "unlock" })).status).toBe(404);
  const beforeLock = await connectDesktop(prefixB).then(res => res.json());
  locked = true;
  expect(await viewerAccess.consume(beforeLock.nonce)).toBeNull();
  expect((await connectDesktop(prefixB)).status).toBe(423);
  expect((await post(desktopA, prefixB + "/api/sessions", { title: "Locked" })).status).toBe(423);
  directory.removeDevice(user.id, b.device.id);
  expect((await post(desktopA, prefixB + "/api/sessions", { title: "Offline" })).status).toBe(409);
  expect((await business(prefixB, "setMemory", ["离线写入"])).status).toBe(409);
  expect((await remoteClient.request("/api/settings", "POST", JSON.stringify({ modelId: "离线写入" }))).status).toBe(409);
  expect(await read(localClient, "/api/settings")).toEqual({ modelId: "A 模型" });
  expect(localB.sessions.length).toBe(66 + additionalSessionCount);
  expect((await catalog(desktopA, prefixCloud)).data).toEqual(cloud.sessions);
  locked = false;
  directory.update(b.device, originB, null);
  const beforeRevoke = await connectDesktop(prefixB).then(res => res.json());
  auth.revokeDevice(user.id, a.device.id);
  expect(await viewerAccess.consume(beforeRevoke.nonce)).toBeNull();
}, 60_000);
