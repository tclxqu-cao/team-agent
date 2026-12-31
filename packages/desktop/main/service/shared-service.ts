import { readFile, readdir, mkdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ServiceSocketMode, TerminalSocketFrame } from "@agent/shared/contracts/desktop-connection";
import { isRemoteDesktopMessage, PROMPT_UPLOAD_CHUNK_BYTES, REMOTE_DESKTOP_CONNECTION_PATH, REMOTE_DESKTOP_SOCKET_PATH } from "@agent/core/browser";
import { WebSocket, type ClientOptions } from "ws";
import { createMobilePairingInvitation, pairingOrigin } from "../pairing/mobile-pairing.js";
import type { RuntimeBootstrapStatus } from "../runtime/runtime-bootstrap.js";
import type { PairingRoute, TunnelStatus } from "@agent/shared/contracts/tunnel-status";

const pairingRoutesPath = "/api/desktop/tunnel/routes";
const desktopWorkspacePrefix = /^\/api\/desktop\/workspace\/[a-f0-9-]{36}\/(?:cloud|[a-f0-9-]{36})(?=\/api\/)/;
const workspaceId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type GatewaySocketRoute = { endpoint: URL; origin: string; headers?: Record<string, string>; certificate?: string };

export interface RemoteDesktopTarget { accountId: string; deviceId: string }

export function readRemoteDesktopTarget(rendererUrl: string): RemoteDesktopTarget {
  const { searchParams } = new URL(rendererUrl);
  const accountId = searchParams.get("workspaceAccount");
  const deviceId = searchParams.get("workspaceDevice");
  if (!accountId || !deviceId || !workspaceId.test(accountId) || !workspaceId.test(deviceId)) throw new Error("请先选择远程电脑");
  return { accountId, deviceId };
}

export interface ServiceDescriptor {
  protocol: 1; instanceId: string; pid: number; url: string; dataDir: string; token: string;
}
export type ServiceChoice = Pick<ServiceDescriptor, "instanceId" | "url" | "dataDir">;
export type StreamFrame = { id: string; type: "open" | "data" | "end" | "error"; data?: string };
export type { TerminalSocketFrame, ServiceSocketMode } from "@agent/shared/contracts/desktop-connection";

export interface NotificationReadScope { serviceId: string; ownerId: string; }

const terminalRequests = new Set([
  "ping", "term:start", "term:input", "term:focus", "term:request-write", "term:resize", "term:set-cwd",
]);
const desktopPreviewRequests = new Set(["ping", "browser:list", "browser:desktop-watch", "browser:desktop-unwatch", "browser:frame-ack"]);

export function isTerminalSocketInput(data: unknown, mode: ServiceSocketMode = "terminal"): data is string | Uint8Array {
  if (typeof data === "string" && data.length <= 2_000_000) {
    const methods = mode === "desktop-preview" ? desktopPreviewRequests : terminalRequests;
    try {
      const message = JSON.parse(data);
      return mode === "remote-desktop" || mode === "local-remote-desktop" ? isRemoteDesktopMessage(message) : methods.has(message?.type);
    } catch { return false; }
  }
  return mode === "terminal" && data instanceof Uint8Array && data.length >= 6 && data.length <= 2_000_000
    && data[0] === 1 && data[1] === 1;
}

export function validDescriptor(value: unknown): value is ServiceDescriptor {
  if (!value || typeof value !== "object") return false;
  const d = value as ServiceDescriptor;
  if (d.protocol !== 1 || typeof d.instanceId !== "string" || !d.instanceId || typeof d.dataDir !== "string" || !Number.isSafeInteger(d.pid) || d.pid <= 0 || typeof d.token !== "string" || !/^[a-f0-9]{64}$/.test(d.token)) return false;
  try { const url = new URL(d.url); return url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash; } catch { return false; }
}

function processHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0); // Check existence without sending a signal.
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function serviceApiUrl(origin: string, path: unknown): string {
  if (typeof path !== "string" || !path.startsWith("/api/") || path.includes("\\")) throw new Error("Invalid service API path");
  const url = new URL(path, origin);
  if (url.origin !== new URL(origin).origin || !url.pathname.startsWith("/api/")) throw new Error("Invalid service API path");
  return url.href;
}

/** No business storage and no child process ownership: this is only a client. */
export class SharedServiceConnection {
  private selected: ServiceDescriptor | null = null;
  private preferredDataDir: string | null = null;
  private startup?: Promise<RuntimeBootstrapStatus>;
  private pendingStatus?: ReturnType<SharedServiceConnection["refreshStatus"]>;
  private readonly streams = new Map<string, AbortController>();
  private readonly terminalSockets = new Map<string, { controller: AbortController; socket?: WebSocket; mode: ServiceSocketMode }>();
  constructor(
    private readonly selectionPath: string,
    private readonly registry = process.env.AGENTROAM_DISCOVERY_DIR || join(homedir(), ".agentroam", "services"),
    private readonly request: typeof fetch = fetch,
  ) {}

  async initialize(): Promise<void> {
    try { const saved = JSON.parse(await readFile(this.selectionPath, "utf8")); if (typeof saved.dataDir === "string") this.preferredDataDir = saved.dataDir; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("无法读取上次连接的服务，请检查连接设置文件"); }
  }

  waitForStartup(pending: Promise<RuntimeBootstrapStatus>): void {
    this.startup = pending.then(status => {
      if (status.phase === "ready" && status.serviceDataDir) {
        this.closeStreams();
        this.selected = null;
        this.preferredDataDir = status.serviceDataDir;
      }
      return status;
    });
  }

  private async verify(d: ServiceDescriptor, retryTransportFailure: boolean): Promise<boolean> {
    try {
      const res = await this.request(`${d.url}/api/desktop/identity`, { headers: { "x-agentroam-desktop-token": d.token }, signal: AbortSignal.timeout(5000), redirect: "error" });
      if (!res.ok) return false;
      const identity = await res.json() as Partial<ServiceDescriptor>;
      return identity.protocol === 1 && identity.instanceId === d.instanceId && identity.dataDir === d.dataDir;
    } catch (error) {
      const transportFailed = error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError");
      if (retryTransportFailure && transportFailed) {
        return this.verify(d, false);
      }
      return false;
    }
  }

  private async checkStartup(): Promise<void> {
    const startup = await this.startup;
    if (startup?.phase === "error") throw new Error(startup.message);
  }

  private async discover(retryInstanceId?: string): Promise<ServiceDescriptor[]> {
    await this.checkStartup();
    const entries = await readdir(this.registry, { withFileTypes: true }).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
    const results = await Promise.all(entries.map(async entry => {
      if (!entry.isFile() || !entry.name.endsWith(".json")) return null;
      const file = join(this.registry, entry.name);
      try {
        const raw = await readFile(file, "utf8");
        const value: unknown = JSON.parse(raw);
        if (!validDescriptor(value)) return null;
        if (processHasExited(value.pid)) {
          // Each launch publishes a unique file. Never prune by URL or failed HTTP verification.
          if (entry.name === value.instanceId + ".json" && await readFile(file, "utf8") === raw) {
            await unlink(file);
          }
          return null;
        }
        if (await this.verify(value, value.instanceId === retryInstanceId)) return value;
      } catch { /* An unreadable entry or concurrent cleanup must not hide other services. */ }
      return null;
    }));
    return results.filter((d): d is ServiceDescriptor => d !== null);
  }

  status() {
    this.pendingStatus ??= this.refreshStatus().finally(() => { this.pendingStatus = undefined; });
    return this.pendingStatus;
  }

  private async refreshStatus() {
    // A CLI upgrade can replace the service while callers are sharing a probe.
    let startup: typeof this.startup;
    let found: ServiceDescriptor[];
    do {
      startup = this.startup;
      found = await this.discover(this.selected?.instanceId);
    } while (startup !== this.startup);
    if (this.selected && !found.some((d) => d.instanceId === this.selected!.instanceId)) {
      this.closeStreams(); this.selected = null;
    }
    if (!this.selected) {
      const candidates = this.preferredDataDir ? found.filter((d) => d.dataDir === this.preferredDataDir) : found;
      if (candidates.length === 1) {
        this.selected = candidates[0];
        this.preferredDataDir = candidates[0].dataDir;
        await mkdir(dirname(this.selectionPath), { recursive: true });
        await writeFile(this.selectionPath, JSON.stringify({ dataDir: this.preferredDataDir }), { mode: 0o600 });
      }
    }
    return { connected: !!this.selected, selected: this.selected ? publicChoice(this.selected) : null, choices: found.map(publicChoice), preferredDataDir: this.preferredDataDir };
  }

  async select(instanceId: string) {
    const found = (await this.discover()).find((d) => d.instanceId === instanceId);
    if (!found) throw new Error("服务已离线，请重新选择");
    this.closeStreams();
    this.selected = found; this.preferredDataDir = found.dataDir;
    await mkdir(dirname(this.selectionPath), { recursive: true });
    await writeFile(this.selectionPath, JSON.stringify({ dataDir: found.dataDir }), { mode: 0o600 });
    return publicChoice(found);
  }

  async serviceDataDir(): Promise<string> {
    return (await this.connection()).dataDir;
  }

  async json(path: string, method: string, body?: string | ArrayBuffer, descriptor?: ServiceDescriptor): Promise<{ status: number; body: string }> {
    const binary = body instanceof ArrayBuffer;
    if (!["GET", "POST", "PATCH", "DELETE"].includes(method)
      || (binary ? method !== "POST" || !path.replace(desktopWorkspacePrefix, "").startsWith("/api/agent/attachments?") || body.byteLength > PROMPT_UPLOAD_CHUNK_BYTES
        : body !== undefined && (typeof body !== "string" || body.length > 20_000_000))) throw new Error("Invalid service request");
    const d = descriptor ?? await this.connection();
    const url = serviceApiUrl(d.url, path);
    if (new URL(url).pathname.endsWith(REMOTE_DESKTOP_CONNECTION_PATH)) throw new Error("远程桌面必须从设备页签连接");
    const timeout = path === "/api/agent/codex-sharing" ? 180_000 : path.startsWith(`${pairingRoutesPath}?`) ? 40_000 : 30_000;
    const res = await this.request(url, { method, ...(body === undefined ? {} : { body }), headers: { "content-type": binary ? "application/octet-stream" : "application/json", "x-agentroam-desktop-token": d.token }, signal: AbortSignal.timeout(timeout), redirect: "error" });
    return { status: res.status, body: await res.text() };
  }

  /** Scope verification and acknowledgement must use one captured credential.
   * Selecting another service while the check is in flight cannot redirect a write. */
  async readNotification(id: string, expected: NotificationReadScope): Promise<{ ok: true }> {
    if (typeof id !== "string" || !id || id.length > 400 || /[\0\r\n]/.test(id)
      || !expected || typeof expected.serviceId !== "string" || !expected.serviceId
      || typeof expected.ownerId !== "string" || !expected.ownerId
      || expected.serviceId.length > 400 || expected.ownerId.length > 400
      || /[\0\r\n]/.test(expected.serviceId + expected.ownerId)) throw new Error("Invalid notification read scope");
    const descriptor = await this.connection();
    const headers = { "content-type": "application/json", "x-agentroam-desktop-token": descriptor.token };
    const identity = await this.request(serviceApiUrl(descriptor.url, "/api/notifications"), {
      method: "GET", headers, signal: AbortSignal.timeout(30_000), redirect: "error",
    });
    if (!identity.ok) throw new Error("Notification read identity check failed");
    const scope = await identity.json() as Partial<NotificationReadScope>;
    if (scope.serviceId !== expected.serviceId || scope.ownerId !== expected.ownerId) throw new Error("Notification scope changed");
    const response = await this.request(serviceApiUrl(descriptor.url, `/api/notifications/${encodeURIComponent(id)}/ack`), {
      method: "POST", headers, body: JSON.stringify({ read: true }), signal: AbortSignal.timeout(30_000), redirect: "error",
    });
    if (!response.ok && response.status !== 404) throw new Error("Notification read acknowledgement failed");
    return { ok: true };
  }

  async meshPairingOrigin(instanceId: string): Promise<string | null> {
    const descriptor = (await this.discover()).find(candidate => candidate.instanceId === instanceId);
    return descriptor ? this.readMeshPairingOrigin(descriptor) : null;
  }

  private async readMeshPairingOrigin(descriptor: ServiceDescriptor): Promise<string | null> {
    try {
      const response = await this.json("/api/mesh/status", "GET", undefined, descriptor);
      const mesh = response.status === 200 ? JSON.parse(response.body) : null;
      return mesh?.phase === "joined" && typeof mesh.accessUrl === "string" ? pairingOrigin(mesh.accessUrl) : null;
    } catch { return null; }
  }

  async pairingRoutes(): Promise<PairingRoute[]> {
    const descriptor = await this.connection();
    const [reply, mesh] = await Promise.all([
      this.json(pairingRoutesPath, "GET", undefined, descriptor).catch(() => null),
      this.readMeshPairingOrigin(descriptor),
    ]);
    if (reply?.status === 401 || reply?.status === 403) throw new Error("后台未授权读取配对线路。");
    let routes: PairingRoute[] = [];
    let listed = false;
    if (reply?.status === 200) {
      try {
        const data = JSON.parse(reply.body);
        if (Array.isArray(data?.routes)) { routes = data.routes; listed = true; }
      } catch { /* Some older services serve HTML for unknown endpoints. */ }
    }
    if (!routes.length) {
      const relay = await this.activePairingRelay(descriptor);
      if (relay) routes.push({ id: `active:${relay.provider}`, kind: relay.provider });
    }
    if (mesh) routes.push({ id: "headscale", kind: "headscale", address: new URL(mesh).hostname });
    if (!routes.length && !listed) throw new Error("后台未能提供配对线路。");
    return routes;
  }

  private async activePairingRelay(descriptor: ServiceDescriptor) {
    const status = await this.tunnelRequest("/api/desktop/tunnel", "GET", descriptor).catch(() => null);
    if (status?.phase !== "ready" || status.mode !== "public" || !status.accessUrl ||
      (status.provider !== "cloudflare" && status.provider !== "self-hosted")) return null;
    try { return { provider: status.provider, origin: pairingOrigin(status.accessUrl) }; }
    catch { return null; }
  }

  async mobilePairing(route?: string) {
    const descriptor = await this.connection();
    const mint = () => this.json("/api/pairing/admin/qr", "POST", "{}", descriptor);
    if (route === "headscale") {
      const mesh = await this.readMeshPairingOrigin(descriptor);
      if (!mesh) throw new Error("电脑尚未加入自建 Headscale 组网。");
      return { ...await createMobilePairingInvitation(descriptor.dataDir, mint, mesh), viaMesh: true };
    }
    if (route === "active:cloudflare" || route === "active:self-hosted") {
      const relay = await this.activePairingRelay(descriptor);
      if (!relay || route !== `active:${relay.provider}`) throw new Error("所选公网线路已断开，请刷新线路。");
      return createMobilePairingInvitation(descriptor.dataDir, mint, relay.origin);
    }
    if (route !== undefined) {
      if (typeof route !== "string" || route.length > 64) throw new Error("配对线路无效。");
      const reply = await this.json(`${pairingRoutesPath}?via=${encodeURIComponent(route)}`, "POST", "{}", descriptor);
      let result: { accessUrl?: string; error?: string };
      try { result = JSON.parse(reply.body); } catch { result = {}; }
      if (reply.status !== 200 || typeof result.accessUrl !== "string") throw new Error(result.error || "当前后台不支持这条线路，请升级或选择其他线路。");
      return createMobilePairingInvitation(descriptor.dataDir, mint, result.accessUrl);
    }
    const [tunnel, mesh] = await Promise.all([
      this.tunnelRequest("/api/desktop/tunnel", "GET", descriptor)
        .then(status => ({ status }), (error: unknown) => ({ error })),
      this.readMeshPairingOrigin(descriptor),
    ]);
    if ("status" in tunnel && tunnel.status.provider === "self-hosted" && tunnel.status.phase === "ready") {
      return createMobilePairingInvitation(descriptor.dataDir, mint, tunnel.status.accessUrl);
    }
    if (mesh) return { ...await createMobilePairingInvitation(descriptor.dataDir, mint, mesh), viaMesh: true };
    if ("error" in tunnel) throw tunnel.error;
    return createMobilePairingInvitation(descriptor.dataDir, mint, tunnel.status.phase === "unsupported" ? undefined : tunnel.status.accessUrl);
  }

  tunnelStatus(): Promise<TunnelStatus> { return this.tunnelRequest("/api/desktop/tunnel", "GET"); }
  connectTunnel(): Promise<TunnelStatus> { return this.tunnelRequest("/api/desktop/tunnel/connect", "POST"); }
  private async tunnelRequest(path: string, method: string, descriptor?: ServiceDescriptor): Promise<TunnelStatus> {
    const response = await this.json(path, method, method === "POST" ? "{}" : undefined, descriptor);
    const unsupported: TunnelStatus = { phase: "unsupported", mode: "local", provider: "lan", error: "当前后台不支持公网连接控制，请升级后台服务。" };
    if ([404, 405, 501].includes(response.status)) return unsupported;
    if (![200, 202, 503].includes(response.status)) throw new Error("无法读取公网连接状态，请检查后台服务。");
    let value: TunnelStatus;
    try { value = JSON.parse(response.body); } catch { return unsupported; }
    if (!value || !["idle", "connecting", "ready", "error", "unsupported"].includes(value.phase)
      || !["local", "lan", "public"].includes(value.mode) || !["lan", "cloudflare", "pinggy", "custom", "self-hosted"].includes(value.provider)) return unsupported;
    return value;
  }

  async stream(id: string, path: string, lastEventId: string, send: (frame: StreamFrame) => void): Promise<void> {
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(id) || typeof lastEventId !== "string" || /[\r\n]/.test(lastEventId)) throw new Error("Invalid stream request");
    const streamPath = path.replace(desktopWorkspacePrefix, "");
    if (!(streamPath.startsWith("/api/agent/stream?") || streamPath === "/api/notifications/stream" ||
        streamPath.startsWith("/api/collaboration?discussionId=") || /^\/api\/sessions\/[^/]+\/changes(?:\?|$)/.test(streamPath))) throw new Error("Invalid stream path");
    this.stop(id);
    const controller = new AbortController(); this.streams.set(id, controller);
    try {
      const d = await this.connection();
      if (controller.signal.aborted) return;
      const res = await this.request(serviceApiUrl(d.url, path), { headers: { "x-agentroam-desktop-token": d.token, ...(lastEventId ? { "last-event-id": lastEventId } : {}) }, signal: controller.signal, redirect: "error" });
      if (!res.ok || !res.body || !res.headers.get("content-type")?.includes("text/event-stream")) throw new Error("事件流连接失败");
      send({ id, type: "open" });
      const reader = res.body.getReader(); const decoder = new TextDecoder();
      try {
        while (!controller.signal.aborted) {
          const result = await reader.read(); if (result.done) break;
          send({ id, type: "data", data: decoder.decode(result.value, { stream: true }) });
        }
      } finally { await reader.cancel().catch(() => undefined); }
      if (!controller.signal.aborted) send({ id, type: "end" });
    } catch {
      if (!controller.signal.aborted) send({ id, type: "error" });
    } finally { if (this.streams.get(id) === controller) this.streams.delete(id); }
  }

  private async remoteDesktopSocket(descriptor: ServiceDescriptor, target: RemoteDesktopTarget, signal: AbortSignal,
    relayOnly = false): Promise<GatewaySocketRoute> {
    const headers = { "x-agentroam-desktop-token": descriptor.token, ...(relayOnly ? { "x-agentroam-relay-only": "1" } : {}) };
    const get = (path: string) => this.request(serviceApiUrl(descriptor.url, path), { headers, signal, redirect: "error" });
    const status = await get("/api/desktop/cloud-account");
    if (!status.ok) throw new Error("无法读取服务器账号的设备列表");
    const account = await status.json();
    if (!account.loggedIn || account.accountId !== target.accountId || target.deviceId === account.deviceId) throw new Error("请先选择远程电脑");
    const device = account.directory?.devices?.find((item: { id: string }) => item.id === target.deviceId);
    if (!device) throw new Error("目标电脑不存在或未授权");
    const response = await get(`/api/desktop/workspace/${target.accountId}/${target.deviceId}${REMOTE_DESKTOP_CONNECTION_PATH}`);
    const body = await response.json().catch(() => null);
    if (!response.ok || typeof body?.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.nonce)) {
      throw new Error(body?.error?.message || "无法连接远程桌面，请检查网关版本和远程访问权限");
    }
    const lan = !relayOnly && body.lan?.certificate && typeof body.lan.origin === "string" ? body.lan : undefined;
    const address = lan?.origin ?? device.origin;
    if (typeof address !== "string") throw new Error("目标电脑离线或尚未连接中继");
    const origin = new URL(address);
    if (origin.protocol !== "https:" || origin.origin !== address || (!lan
        && !origin.hostname.startsWith(`d-${target.deviceId.replaceAll("-", "")}.`))) throw new Error("目标电脑地址无效");
    const endpoint = new URL(REMOTE_DESKTOP_SOCKET_PATH, origin);
    endpoint.protocol = "wss:";
    endpoint.searchParams.set("nonce", body.nonce);
    return { endpoint, origin: origin.origin, certificate: lan?.certificate };
  }

  private async localTerminalSocket(descriptor: ServiceDescriptor, signal: AbortSignal): Promise<GatewaySocketRoute> {
    const headers = { "x-agentroam-desktop-token": descriptor.token };
    const response = await this.request(serviceApiUrl(descriptor.url, "/api/web-console/bootstrap"), { headers, signal, redirect: "error" });
    if (!response.ok) throw new Error("本机终端连接验证失败");
    const { wsNonce } = await response.json() as { wsNonce?: string };
    if (!wsNonce) throw new Error("本机服务没有返回终端连接凭据");
    const endpoint = new URL("/ws", descriptor.url);
    const origin = endpoint.origin;
    endpoint.protocol = "ws:";
    endpoint.searchParams.set("nonce", wsNonce);
    return { endpoint, origin, headers };
  }

  async openTerminal(id: string, send: (frame: TerminalSocketFrame) => void, mode: ServiceSocketMode = "terminal", target?: RemoteDesktopTarget): Promise<void> {
    this.stop(id);
    const connection: { controller: AbortController; socket?: WebSocket; mode: ServiceSocketMode } = { controller: new AbortController(), mode };
    this.terminalSockets.set(id, connection);
    try {
      const descriptor = await this.connection();
      const signal = AbortSignal.any([connection.controller.signal, AbortSignal.timeout(mode === "remote-desktop" ? 18_000 : 10_000)]);
      if (mode === "remote-desktop" && !target) throw new Error("请先选择远程电脑");
      let route = mode === "remote-desktop" && target
        ? await this.remoteDesktopSocket(descriptor, target, signal) : await this.localTerminalSocket(descriptor, signal);
      const forwardMessage = (data: WebSocket.RawData, binary: boolean) =>
        send({ type: "data", data: binary ? new Uint8Array(data as ArrayBuffer) : data.toString() });
      if (route.certificate && target) {
        try {
          await this.openLanDesktopSocket(route, signal, connection, send, forwardMessage, id);
          return;
        } catch (error) {
          if (signal.aborted || /Unexpected server response: (401|403|423)\b/.test(String(error))) throw error;
          route = await this.remoteDesktopSocket(descriptor, target, signal, true);
        }
      }
      if (connection.controller.signal.aborted) return;
      const socket = new WebSocket(route.endpoint, { origin: route.origin, headers: route.headers, handshakeTimeout: 10_000 });
      connection.socket = socket;
      socket.binaryType = "arraybuffer";
      let opened = false;
      socket.on("open", () => { opened = true; send({ type: "open" }); });
      socket.on("message", forwardMessage);
      socket.on("error", () => {});
      socket.on("close", (code) => {
        if (this.terminalSockets.get(id) === connection) this.terminalSockets.delete(id);
        send({ type: "close", code: (mode === "remote-desktop" || mode === "local-remote-desktop") && !opened ? 4001 : code });
      });
    } catch (error) {
      if (this.terminalSockets.get(id) === connection) this.terminalSockets.delete(id);
      if (!connection.controller.signal.aborted) throw error;
    }
  }

  private openLanDesktopSocket(route: GatewaySocketRoute, signal: AbortSignal, connection: { socket?: WebSocket },
    send: (frame: TerminalSocketFrame) => void, forwardMessage: (data: WebSocket.RawData, binary: boolean) => void, id: string) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const options: ClientOptions & { servername: string } = {
        origin: route.origin, ca: route.certificate, servername: "agentroam-lan.invalid", handshakeTimeout: 2_000,
      };
      const socket = new WebSocket(route.endpoint, options);
      connection.socket = socket;
      socket.binaryType = "arraybuffer";
      const abort = () => socket.terminate();
      signal.addEventListener("abort", abort, { once: true });
      let opened = false;
      socket.on("message", forwardMessage);
      socket.on("error", reject);
      socket.once("open", () => {
        opened = true;
        signal.removeEventListener("abort", abort);
        send({ type: "open" });
        resolve();
      });
      socket.once("close", code => {
        signal.removeEventListener("abort", abort);
        if (!opened) { reject(new Error("局域网远控连接中断")); return; }
        if (this.terminalSockets.get(id) !== connection) return;
        this.terminalSockets.delete(id);
        send({ type: "close", code });
      });
    });
  }

  sendTerminal(id: string, data: unknown): void {
    const connection = this.terminalSockets.get(id);
    if (connection?.socket?.readyState === WebSocket.OPEN && isTerminalSocketInput(data, connection.mode)) connection.socket.send(data);
  }

  stop(id: string): void {
    this.streams.get(id)?.abort();
    this.streams.delete(id);
    const terminal = this.terminalSockets.get(id);
    this.terminalSockets.delete(id);
    terminal?.controller.abort();
    terminal?.socket?.close();
  }

  closeStreams(): void {
    for (const id of this.streams.keys()) this.stop(id);
    for (const id of this.terminalSockets.keys()) this.stop(id);
  }
  private async connection(): Promise<ServiceDescriptor> {
    await this.checkStartup();
    if (!this.selected) await this.status();
    if (!this.selected) throw new Error("未连接统一服务，请先启动 agentroam 并选择服务");
    return this.selected;
  }
}
function publicChoice(d: ServiceDescriptor): ServiceChoice { return { instanceId: d.instanceId, url: d.url, dataDir: d.dataDir }; }
