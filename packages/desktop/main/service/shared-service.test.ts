import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { networkInterfaces, tmpdir } from "node:os";
import { WebSocketServer } from "ws";
import { listenLanWorkspace } from "../../../cloud/src/devices/infrastructure/lan-workspace.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopDiscovery } from "../../../server/lib/pairing/desktop-discovery.mjs";
import { PRIMARY_DESKTOP_LIVE_ID } from "@agent/core/browser";
import { isTerminalSocketInput, readRemoteDesktopTarget, SharedServiceConnection, serviceApiUrl, validDescriptor, type TerminalSocketFrame } from "./shared-service";
import type { RuntimeBootstrapStatus } from "../runtime/runtime-bootstrap";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
async function fixture(request?: typeof fetch) {
  const root = await mkdtemp(join(tmpdir(), "shared-service-"));
  closers.push(() => rm(root, { recursive: true, force: true }));
  const registry = join(root, "services");
  const start = async (name: string, handle?: (req: IncomingMessage, res: ServerResponse) => void) => {
    const discovery = createDesktopDiscovery({ dataDir: join(root, name), directory: registry });
    const server = createServer((req, res) => { if (discovery.handle(req, res)) return; if (handle) { handle(req, res); return; } res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ name })); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await discovery.publish((server.address() as { port: number }).port);
    let stopped = false;
    const close = async () => { if (stopped) return; stopped = true; await discovery.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); };
    closers.push(close);
    return { server, close };
  };
  const client = new SharedServiceConnection(join(root, "selection.json"), registry, request);
  await client.initialize();
  return { root, client, start };
}
describe("desktop shared service", () => {
  const privateInterface = Object.values(networkInterfaces()).flat().some(entry => entry && !entry.internal
    && entry.family === "IPv4" && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)/.test(entry.address));
  it.runIf(privateInterface)("opens a pinned LAN remote desktop and asks for a fresh relay route if its socket cannot connect", async () => {
    const accountId = randomUUID();
    const deviceId = randomUUID();
    const nonce = "b".repeat(43);
    const gateway = new WebSocketServer({ noServer: true });
    gateway.on("connection", socket => socket.on("message", message => socket.send(message.toString())));
    const lan = await listenLanWorkspace({
      handle: (_req, res) => res.writeHead(404).end(),
      upgrade: (req, socket, head) => {
        if (new URLSearchParams(req.url?.split("?")[1]).get("nonce") !== nonce) { socket.destroy(); return; }
        gateway.handleUpgrade(req, socket, head, peer => gateway.emit("connection", peer));
      },
    });
    closers.push(async () => { gateway.close(); lan.close(); });
    const route = lan.route()!;
    const attempts: string[] = [];
    const { client, start } = await fixture();
    await start("controller", (req, res) => {
      if (req.url === "/api/desktop/cloud-account") {
        res.end(JSON.stringify({ loggedIn: true, accountId, deviceId: randomUUID(), directory: { devices: [{ id: deviceId }] } }));
        return;
      }
      if (req.headers["x-agentroam-relay-only"] === "1") {
        attempts.push("relay");
        res.writeHead(409).end(JSON.stringify({ error: { message: "测试中继已收到回退请求" } }));
        return;
      }
      attempts.push("lan");
      res.end(JSON.stringify({ nonce, lan: { origin: `https://${route.addresses[0]}:${route.port}`, certificate: route.certificate } }));
    });
    const frames: TerminalSocketFrame[] = [];
    closers.push(async () => client.stop("live"));
    await client.openTerminal("live", frame => frames.push(frame), "remote-desktop", { accountId, deviceId });
    const input = JSON.stringify({ type: "browser:watch", sessionId: PRIMARY_DESKTOP_LIVE_ID });
    client.sendTerminal("live", input);
    await vi.waitFor(() => expect(frames).toEqual([{ type: "open" }, { type: "data", data: input }]));
    expect(attempts).toEqual(["lan"]);
    client.stop("live");
    lan.close();
    await expect(client.openTerminal("live", () => {}, "remote-desktop", { accountId, deviceId }))
      .rejects.toThrow("测试中继已收到回退请求");
    expect(attempts).toEqual(["lan", "lan", "relay"]);
  });

  it("limits the remote desktop socket to the selected device and its primary desktop", () => {
    const accountId = randomUUID();
    const deviceId = randomUUID();
    const url = new URL("file:///agentroam/index.html");
    url.searchParams.set("workspaceAccount", accountId);
    url.searchParams.set("workspaceDevice", deviceId);
    expect(readRemoteDesktopTarget(url.href)).toEqual({ accountId, deviceId });
    url.searchParams.set("workspaceDevice", "cloud");
    expect(() => readRemoteDesktopTarget(url.href)).toThrow("请先选择远程电脑");
    const accepts = (type: string, sessionId?: string) => isTerminalSocketInput(JSON.stringify({ type, sessionId }), "remote-desktop");
    expect(accepts("browser:takeover", PRIMARY_DESKTOP_LIVE_ID)).toBe(true);
    expect(accepts("browser:watch", "another-session")).toBe(false);
    expect(accepts("browser:publish", PRIMARY_DESKTOP_LIVE_ID)).toBe(false);
    expect(accepts("term:start")).toBe(false);
    expect(isTerminalSocketInput(Uint8Array.of(1, 1, 0, 0, 0, 0), "remote-desktop")).toBe(false);
  });
  it("removes exited instances before probing a reused port and leaves unrelated files alone", async () => {
    const request = vi.fn(fetch);
    const { root, start, client } = await fixture(request);
    await start("current");
    const registry = join(root, "services");
    const [live] = await readdir(registry);
    const descriptor = JSON.parse(await readFile(join(registry, live), "utf8"));
    const pid = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
    const stale = { ...descriptor, pid, token: "0".repeat(64) };
    for (let i = 0; i < 31; i++) {
      const instanceId = randomUUID();
      await writeFile(join(registry, instanceId + ".json"), JSON.stringify({ ...stale, instanceId }));
    }
    await writeFile(join(registry, "copy.json"), JSON.stringify(stale));
    await writeFile(join(registry, "invalid.json"), "{");

    expect((await client.status()).selected?.instanceId).toBe(descriptor.instanceId);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await readdir(registry)).sort()).toEqual([live, "copy.json", "invalid.json"].sort());
  });

  it("shares concurrent checks but probes again on the next poll", async () => {
    const request = vi.fn(fetch);
    const { start, client } = await fixture(request);
    await start("current");
    const results = await Promise.all(Array.from({ length: 32 }, () => client.status()));
    expect(results.every(result => result.connected)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    await client.status();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("still verifies the service when the OS denies the process check", async () => {
    const { start, client } = await fixture();
    await start("current");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    });
    try {
      expect((await client.status()).connected).toBe(true);
      expect(kill).toHaveBeenCalledWith(process.pid, 0);
    } finally {
      kill.mockRestore();
    }
  });

  it("forwards binary slices only to the attachment route", async () => {
    const { client, start } = await fixture();
    await start("files", async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      response.end(JSON.stringify([request.headers["content-type"], ...Buffer.concat(chunks)]));
    });
    await client.status();
    const payload = Uint8Array.of(0, 255).buffer;
    const result = await client.json("/api/agent/attachments?size=2&offset=0", "POST", payload);
    expect(JSON.parse(result.body)).toEqual(["application/octet-stream", 0, 255]);
    await expect(client.json("/api/agent/run", "POST", payload)).rejects.toThrow("Invalid service request");
  });

  it("holds requests during a CLI upgrade and prefers the verified replacement", async () => {
    const { client, start, root } = await fixture();
    await start("old");
    expect((await client.status()).selected?.dataDir).toBe(join(root, "old"));
    let finish!: (status: RuntimeBootstrapStatus) => void;
    client.waitForStartup(new Promise(resolve => { finish = resolve; }));
    const request = client.json("/api/settings", "GET");
    await start("new");
    finish({ phase: "ready", message: "", serviceDataDir: join(root, "new") });
    expect(JSON.parse((await request).body)).toEqual({ name: "new" });
    expect(JSON.parse(await readFile(join(root, "selection.json"), "utf8"))).toEqual({ dataDir: join(root, "new") });
  });

  it("rechecks a shared probe if an upgrade begins while it is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const request = vi.fn(fetch).mockImplementationOnce(async (...args) => {
      await gate;
      return fetch(...args);
    });
    const { client, start, root } = await fixture(request);
    await start("old");
    const pending = client.status();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await start("new");
    client.waitForStartup(Promise.resolve({ phase: "ready", message: "", serviceDataDir: join(root, "new") }));
    const next = client.status();
    release();
    for (const result of await Promise.all([pending, next])) {
      expect(result.selected?.dataDir).toBe(join(root, "new"));
    }
  });

  it("keeps the old service disconnected after an unsuccessful upgrade", async () => {
    const { client, start } = await fixture();
    await start("old");
    await client.status();
    client.waitForStartup(Promise.resolve({ phase: "error", message: "Upgrade failed" }));
    await expect(client.json("/api/settings", "GET")).rejects.toThrow("Upgrade failed");
    await expect(client.status()).rejects.toThrow("Upgrade failed");
  });

  it("discovers a real service, forwards JSON, and hides the credential", async () => {
    const { client, start } = await fixture(); await start("one");
    const status = await client.status();
    expect(status.connected).toBe(true); expect(JSON.stringify(status)).not.toContain('"token"');
    expect(JSON.parse((await client.json("/api/settings", "GET")).body)).toEqual({ name: "one" });
  });
  it("authenticates loopback sockets for terminal, read-only preview and full desktop tabs", async () => {
    const { client, start } = await fixture();
    let desktopToken: string | undefined;
    const { server } = await start("terminal", (req, res) => {
      desktopToken = req.headers["x-agentroam-desktop-token"] as string;
      res.writeHead(200, { "content-type": "application/json" }).end('{"wsNonce":"terminal-nonce"}');
    });
    const websocket = new WebSocketServer({ noServer: true });
    closers.push(async () => {
      client.closeStreams();
      for (const socket of websocket.clients) socket.terminate();
      await new Promise<void>(resolve => websocket.close(() => resolve()));
    });
    let authorized = false;
    const received: Array<{ binary: boolean; bytes: number[] }> = [];
    server.on("upgrade", (req, socket, head) => {
      authorized = Boolean(desktopToken)
        && req.headers["x-agentroam-desktop-token"] === desktopToken
        && req.headers.origin === `http://${req.headers.host}`
        && req.url === "/ws?nonce=terminal-nonce";
      if (!authorized) { socket.destroy(); return; }
      websocket.handleUpgrade(req, socket, head, peer => {
        peer.on("message", (data: Buffer, binary) => received.push({ binary, bytes: [...data] }));
        peer.send(new Uint8Array([1, 2, 0, 0, 0, 1, 65]));
      });
    });
    const frames: TerminalSocketFrame[] = [];
    await client.openTerminal("split", frame => frames.push(frame));
    await vi.waitFor(() => expect(frames).toEqual([
      { type: "open" },
      { type: "data", data: new Uint8Array([1, 2, 0, 0, 0, 1, 65]) },
    ]));
    expect(authorized).toBe(true);
    const input = new Uint8Array([1, 1, 0, 0, 0, 1, 66]);
    const startRequest = '{"type":"term:start"}';
    client.sendTerminal("split", '{"type":"settings:update"}');
    client.sendTerminal("split", new Uint8Array([1, 4, 0, 0, 0, 1, 66]));
    client.sendTerminal("split", startRequest);
    client.sendTerminal("split", input);
    await vi.waitFor(() => expect(received).toEqual([
      { binary: false, bytes: [...Buffer.from(startRequest)] },
      { binary: true, bytes: [...input] },
    ]));
    client.stop("split");
    await vi.waitFor(() => expect(websocket.clients.size).toBe(0));

    received.length = 0;
    const previewFrames: TerminalSocketFrame[] = [];
    await client.openTerminal("bot-preview", frame => previewFrames.push(frame), "desktop-preview");
    await vi.waitFor(() => expect(previewFrames[0]).toEqual({ type: "open" }));
    const observe = '{"type":"browser:desktop-watch","sessionId":"cli-desktop:primary"}';
    client.sendTerminal("bot-preview", startRequest);
    client.sendTerminal("bot-preview", input);
    client.sendTerminal("bot-preview", '{"type":"browser:input"}');
    client.sendTerminal("bot-preview", '{"type":"browser:takeover"}');
    client.sendTerminal("bot-preview", observe);
    await vi.waitFor(() => expect(received).toEqual([{ binary: false, bytes: [...Buffer.from(observe)] }]));
    client.stop("bot-preview");
    await vi.waitFor(() => expect(websocket.clients.size).toBe(0));

    received.length = 0;
    const desktopFrames: TerminalSocketFrame[] = [];
    await client.openTerminal("local-desktop-tab", frame => desktopFrames.push(frame), "local-remote-desktop");
    await vi.waitFor(() => expect(desktopFrames[0]).toEqual({ type: "open" }));
    const takeover = JSON.stringify({ type: "browser:takeover", sessionId: PRIMARY_DESKTOP_LIVE_ID });
    client.sendTerminal("local-desktop-tab", startRequest);
    client.sendTerminal("local-desktop-tab", input);
    client.sendTerminal("local-desktop-tab", takeover);
    await vi.waitFor(() => expect(received).toEqual([{ binary: false, bytes: [...Buffer.from(takeover)] }]));
  });
  it("does not switch data sources after disconnect, but reconnects to the same data directory", async () => {
    const { client, start } = await fixture(); const first = await start("one"); await client.status();
    await start("two"); await first.close();
    expect((await client.status()).connected).toBe(false);
    await expect(client.json("/api/settings", "GET")).rejects.toThrow("未连接");
    await start("one"); expect((await client.status()).selected?.dataDir).toMatch(/one$/);
  });
  it.each([
    new DOMException("timed out", "TimeoutError"),
    new TypeError("connection reset"),
  ])("preserves the selected service and its streams after a transient probe error (%s)", async error => {
    const request = vi.fn(fetch);
    const { client, start } = await fixture(request);
    await start("one");
    const { selected } = await client.status();
    const closeStreams = vi.spyOn(client, "closeStreams");
    request.mockRejectedValueOnce(error);

    expect((await client.status()).selected).toEqual(selected);
    expect(closeStreams).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("disconnects immediately when identity verification is rejected", async () => {
    const request = vi.fn(fetch);
    const { client, start } = await fixture(request);
    await start("one");
    expect((await client.status()).connected).toBe(true);
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));

    expect((await client.status()).connected).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    expect((await client.status()).connected).toBe(true);
  });
  it("disconnects when both identity probes for the selected service time out", async () => {
    const request = vi.fn(fetch);
    const { client, start } = await fixture(request);
    await start("one");
    expect((await client.status()).connected).toBe(true);
    const timeout = new DOMException("timed out", "TimeoutError");
    request.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);

    expect((await client.status()).connected).toBe(false);
    expect(request).toHaveBeenCalledTimes(3);
    expect((await client.status()).connected).toBe(true);
  });
  it("requires choosing between multiple services", async () => {
    const { client, start } = await fixture(); await start("one"); await start("two");
    const status = await client.status(); expect(status.connected).toBe(false);
    await client.select(status.choices[1].instanceId); expect((await client.status()).connected).toBe(true);
  });
  it("pins notification scope checks and reads to the same descriptor when the selected service changes", async () => {
    const { client, start } = await fixture();
    const calls: string[] = [];
    let releaseIdentity: (() => void) | undefined;
    await start("one", (req, res) => {
      calls.push(`one:${req.method}:${req.url}`);
      if (req.url === "/api/notifications") {
        releaseIdentity = () => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ serviceId: "scope-one", ownerId: "owner" })); };
      } else {
        let body = "";
        req.on("data", chunk => { body += chunk; });
        req.on("end", () => {
          expect(JSON.parse(body)).toEqual({ read: true });
          res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        });
      }
    });
    await client.status();
    await start("two", (req, res) => { calls.push(`two:${req.method}:${req.url}`); res.writeHead(200).end("{}"); });
    const reading = client.readNotification("notice/one", { serviceId: "scope-one", ownerId: "owner" });
    await vi.waitFor(() => expect(releaseIdentity).toBeDefined());
    const other = (await client.status()).choices.find(item => item.dataDir.endsWith("two"))!;
    await client.select(other.instanceId);
    releaseIdentity!();
    await expect(reading).resolves.toEqual({ ok: true });
    expect(calls).toEqual(["one:GET:/api/notifications", "one:POST:/api/notifications/notice%2Fone/ack"]);
    expect((await client.status()).selected?.instanceId).toBe(other.instanceId);
  });
  it.each([{ serviceId: "wrong-service", ownerId: "owner" }, { serviceId: "service", ownerId: "wrong-owner" }])("rejects mismatched notification scope without posting (%j)", async expected => {
    const { client, start } = await fixture();
    const writes = vi.fn();
    await start("one", (req, res) => {
      if (req.method === "POST") writes();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ serviceId: "service", ownerId: "owner" }));
    });
    await client.status();
    await expect(client.readNotification("n", expected)).rejects.toThrow("Notification scope changed");
    expect(writes).not.toHaveBeenCalled();
    await expect(client.readNotification("n", undefined as never)).rejects.toThrow("Invalid notification read scope");
  });
  it("rejects non-loopback descriptors, redirects and API path escapes", () => {
    expect(validDescriptor({ protocol: 1, instanceId: "x", pid: 1, dataDir: "/data", token: "a".repeat(64), url: "http://example.com:3000" })).toBe(false);
    for (const path of ["https://evil.test/api/x", "//evil.test/api/x", "/api/../secret", "/api/\\evil"]) expect(() => serviceApiUrl("http://127.0.0.1:3001", path)).toThrow();
  });
  it("reads tunnel status without minting grants and uses its current origin over a stale URL file", async () => {
    const { root, client, start } = await fixture(); await start("one"); await client.status();
    await writeFile(join(root, "tunnel.url"), "http://192.168.1.10:3000/web");
    let grants = 0;
    let tunnel = { phase: "ready", mode: "public", provider: "cloudflare", accessUrl: "https://working.example/web" };
    let mesh = { phase: "ready", accessUrl: null as string | null };
    const request = vi.spyOn(client, "json").mockImplementation(async path => {
      if (path === "/api/mesh/status") return { status: 200, body: JSON.stringify(mesh) };
      if (path === "/api/desktop/tunnel") return { status: 200, body: JSON.stringify(tunnel) };
      if (path === "/api/pairing/admin/qr") return { status: 200, body: JSON.stringify({ grant: String(++grants).padStart(43, "g"), expiresAt: Date.now() + 300000 }) };
      throw new Error("Unexpected request");
    });
    await client.tunnelStatus(); await client.tunnelStatus();
    expect(grants).toBe(0);
    const publicQr = await client.mobilePairing();
    expect(publicQr.origin).toBe("https://working.example");
    expect(publicQr.pairingUrl).toContain("https://working.example/pair#pair=");
    tunnel = { phase: "error", mode: "lan", provider: "lan", accessUrl: "http://192.168.1.20:3000/web" };
    expect((await client.mobilePairing()).origin).toBe("http://192.168.1.20:3000");
    mesh = { phase: "joined", accessUrl: "http://my-computer.mesh.example" };
    expect((await client.mobilePairing()).pairingUrl).toMatch(/^http:\/\/my-computer\.mesh\.example\/pair#pair=/);
    tunnel = { phase: "ready", mode: "public", provider: "self-hosted", accessUrl: "https://desktop.connect.example/web" };
    expect((await client.mobilePairing()).pairingUrl).toMatch(/^https:\/\/desktop\.connect\.example\/pair#pair=/);
    expect(grants).toBe(4);
    request.mockRestore();
  });
  it("keeps pairing usable with an old backend but never substitutes a service restart", async () => {
    const { root, client, start } = await fixture(); await start("one"); await client.status();
    await writeFile(join(root, "tunnel.url"), "http://192.168.1.10:3000/web");
    const request = vi.spyOn(client, "json").mockImplementation(async path => path.startsWith("/api/desktop/tunnel")
      ? { status: 404, body: "Not Found" }
      : { status: 200, body: JSON.stringify({ grant: "g".repeat(43), expiresAt: Date.now() + 300000 }) });
    expect(await client.tunnelStatus()).toMatchObject({ phase: "unsupported", error: expect.stringContaining("升级") });
    expect(await client.connectTunnel()).toMatchObject({ phase: "unsupported" });
    expect((await client.mobilePairing()).origin).toBe("http://192.168.1.10:3000");
    expect(request.mock.calls.map(call => call[0]).every(path => path.startsWith("/api/desktop/tunnel") || path === "/api/pairing/admin/qr" || path === "/api/mesh/status")).toBe(true);
    request.mockRestore();
  });
  it("creates the QR only after resolving the explicitly selected route", async () => {
    const { client, start } = await fixture(); await start("one"); await client.status();
    const request = vi.spyOn(client, "json").mockImplementation(async (path, method) => {
      if (path === "/api/mesh/status") return { status: 200, body: '{"phase":"joined","accessUrl":"http://computer.mesh"}' };
      if (path === "/api/desktop/tunnel/routes") return { status: 200, body: '{"routes":[{"id":"cloudflare","kind":"cloudflare"}]}' };
      if (path === "/api/desktop/tunnel/routes?via=cloudflare" && method === "POST") return { status: 200, body: '{"accessUrl":"https://alternate.example/web"}' };
      if (path === "/api/desktop/tunnel/routes?via=10.1.2.3") return { status: 503, body: '{"error":"IP 不可用"}' };
      if (path === "/api/pairing/admin/qr") return { status: 200, body: JSON.stringify({ grant: "g".repeat(43), expiresAt: Date.now() + 300000 }) };
      throw new Error("Unexpected request");
    });
    expect((await client.pairingRoutes()).map(route => route.id)).toEqual(["cloudflare", "headscale"]);
    expect((await client.mobilePairing("cloudflare")).origin).toBe("https://alternate.example");
    expect((await client.mobilePairing("headscale")).origin).toBe("http://computer.mesh");
    await expect(client.mobilePairing("10.1.2.3")).rejects.toThrow("IP 不可用");
    expect(request.mock.calls.filter(([path]) => path === "/api/pairing/admin/qr")).toHaveLength(2);
  });
  it("uses a confirmed active relay when an older backend cannot list routes", async () => {
    const { client, start } = await fixture();
    await start("one"); await client.status();
    let provider = "cloudflare";
    const request = vi.spyOn(client, "json").mockImplementation(async path => {
      if (path === "/api/desktop/tunnel/routes") return { status: 404, body: "" };
      if (path === "/api/mesh/status") return { status: 200, body: '{"phase":"unconfigured"}' };
      if (path === "/api/desktop/tunnel") return { status: 200, body: JSON.stringify({
        phase: "ready", mode: "public", provider, accessUrl: "https://working.example/web",
      }) };
      if (path === "/api/pairing/admin/qr") return { status: 200, body: JSON.stringify({ grant: "g".repeat(43), expiresAt: Date.now() + 300000 }) };
      throw new Error("Unexpected request");
    });
    const [route] = await client.pairingRoutes();
    expect(route).toEqual({ kind: "cloudflare", id: "active:cloudflare" });
    expect((await client.mobilePairing(route.id)).origin).toBe("https://working.example");
    provider = "self-hosted";
    await expect(client.mobilePairing(route.id)).rejects.toThrow("已断开");
    expect(request.mock.calls.filter(([path]) => path === "/api/pairing/admin/qr")).toHaveLength(1);
  });
});
