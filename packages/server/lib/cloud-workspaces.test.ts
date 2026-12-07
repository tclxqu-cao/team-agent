import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { cloudWorkspaceIdentity, createCloudWorkspaces, isCloudWorkspaceProbe } from "./cloud-workspaces.mjs";
import { requestWorkspaceDevices } from "./cloud-workspace-device-bridge.mjs";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}
function close(server: Server) {
  server.closeAllConnections();
  return new Promise<void>(resolve => server.close(() => resolve()));
}

describe("cloud account workspaces", () => {
  it("verifies the account and workspace token together", () => {
    const account = randomUUID();
    const key = "T".repeat(43);
    const authenticate = cloudWorkspaceIdentity(account, key);
    const headers = {
      "x-agentroam-user-id": account,
      "x-agentroam-session-id": "session",
      "x-agentroam-device-id": "browser",
      "x-agentroam-workspace-proxy": key,
    };
    expect(authenticate({ headers })).toMatchObject({ userId: account, sessionId: "session" });
    expect(authenticate({ headers: { ...headers, "x-agentroam-user-id": randomUUID() } })).toBeNull();
    expect(authenticate({ headers: { ...headers, "x-agentroam-workspace-proxy": "U".repeat(43) } })).toBeNull();
  });

  it("routes HTTP and WebSocket to separate account stores and refuses a device from another account", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentroam-workspace-test-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const A = randomUUID();
    const B = randomUUID();
    const targets = new Map([[A, randomUUID()], [B, randomUUID()]]);
    const servers = new Map<string, { id: string; port: number; server: Server; ws: WebSocketServer }>();
    const launches: { account: string; args: string[] }[] = [];
    const pool = createCloudWorkspaces({
      dataDir: root, image: "test-workspace",
      auth: { listDevices: (account: string) => [{ id: targets.get(account), name: account }] },
      directory: { read: () => null },
      async docker(args: string[], env?: NodeJS.ProcessEnv) {
        const flag = (name: string) => args[args.indexOf(name) + 1];
        if (args[0] === "run") {
          const key = env?.AGENTROAM_CLOUD_WORKSPACE_KEY ?? "";
          const account = args.find(value => value.startsWith("AGENTROAM_CLOUD_WORKSPACE_ACCOUNT="))!.split("=")[1];
          const bridgePath = /src=([^,]+),/.exec(args.find(value => value.endsWith("dst=/device-bridge,readonly"))!)![1];
          const hostData = /src=([^,]+),/.exec(args.find(value => value.endsWith("dst=/data"))!)![1];
          const authenticate = cloudWorkspaceIdentity(account, key);
          const ws = new WebSocketServer({ noServer: true });
          const server = createServer(async (req, res) => {
            const principal = authenticate(req);
            if (!principal) { res.writeHead(401).end(); return; }
            if (isCloudWorkspaceProbe(req)) { res.writeHead(204).end(); return; }
            const store = join(hostData, "bot");
            if (req.method === "POST") {
              let message = "";
              for await (const chunk of req) message += chunk;
              await writeFile(store, message);
            }
            const deviceSocket = join(bridgePath, "device.sock");
            const devices = await requestWorkspaceDevices(deviceSocket, "/devices");
            const foreign = await requestWorkspaceDevices(deviceSocket, "/call", {
              userId: B, deviceId: targets.get(B), command: { action: "status" },
            }).catch(error => error.message);
            const marker = await readFile(store, "utf8").catch(() => "");
            res.setHeader("Set-Cookie", "should-not-pass=1");
            res.end(JSON.stringify({ account: principal.userId, marker, devices, foreign, cookie: req.headers.cookie ?? null }));
          });
          server.on("upgrade", (req, socket, head) => {
            if (!authenticate(req)) { socket.destroy(); return; }
            ws.handleUpgrade(req, socket, head, client => {
              client.send(account);
              client.on("message", (payload, binary) => client.send(payload, { binary }));
            });
          });
          const port = await listen(server);
          const id = randomUUID().replaceAll("-", "").slice(0, 12);
          servers.set(flag("--name"), { id, port, server, ws });
          launches.push({ account, args });
          return { stdout: id };
        }
        if (args[0] === "port") return { stdout: "127.0.0.1:" + servers.get(args[1])!.port };
        if (args[0] === "ps") {
          const label = args.find(value => value.startsWith("label="));
          const match = launches.find(item => item.args.some(value => "label=" + value === label));
          const argsForAccount = match?.args ?? [];
          return { stdout: servers.get(argsForAccount[argsForAccount.indexOf("--name") + 1])?.id ?? "" };
        }
        if (args[0] === "rm") {
          for (const [name, entry] of servers) {
            if (entry.id !== args.at(-1)) continue;
            for (const client of entry.ws.clients) client.terminate();
            entry.ws.close();
            await close(entry.server);
            servers.delete(name);
          }
        }
        return { stdout: "" };
      },
    });
    cleanup.push(() => pool.close());
    const ws = new WebSocketServer({ noServer: true });
    const gateway = createServer((req, res) => {
      req.headers["x-agentroam-user-id"] = req.headers["x-fixture-account"];
      req.headers["x-agentroam-device-id"] = "browser";
      req.headers["x-agentroam-session-id"] = "session";
      void pool.proxy(req, res);
    });
    gateway.on("upgrade", (req, socket, head) => {
      void pool.proxySocket(req, socket, head, { userId: B, sessionId: "session", deviceId: "browser" }, ws, () => {});
    });
    const port = await listen(gateway);
    cleanup.push(async () => {
      for (const client of ws.clients) client.terminate();
      ws.close();
      await close(gateway);
    });
    const url = "http://127.0.0.1:" + port + "/api/test";
    const a = await fetch(url, { method: "POST", headers: {
      "x-fixture-account": A, "x-agentroam-user-id": B, cookie: "session=private",
    }, body: "A only" });
    expect(a.headers.get("set-cookie")).toBeNull();
    expect(await a.json()).toMatchObject({
      account: A, marker: "A only", devices: [{ id: targets.get(A) }],
      foreign: expect.stringContaining("电脑不存在"), cookie: null,
    });
    const b = await fetch(url, { headers: { "x-fixture-account": B } });
    expect(await b.json()).toMatchObject({ account: B, marker: "", devices: [{ id: targets.get(B) }] });
    expect(await readFile(join(root, "workspaces", A, "data", "bot"), "utf8")).toBe("A only");
    expect((await stat(join(root, "workspaces", B, "files"))).isDirectory()).toBe(true);
    expect(launches).toHaveLength(2);
    expect(launches[0].args).toEqual(expect.arrayContaining(["--read-only", "--cap-drop", "ALL", "--network"]));
    const browser = new WebSocket("ws://127.0.0.1:" + port + "/ws");
    cleanup.push(() => browser.terminate());
    expect(String((await once(browser, "message"))[0])).toBe(B);
    browser.send(Buffer.from([7, 8, 9]));
    const [data, binary] = await once(browser, "message");
    expect(binary).toBe(true);
    expect([...data]).toEqual([7, 8, 9]);
    expect(launches).toHaveLength(2);
  }, 12_000);
});
