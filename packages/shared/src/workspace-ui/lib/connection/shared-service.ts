import { AgentHttpGateway } from "../../../infrastructure/http/agent-http-gateway";
import { withCodexHistoryImageFallback } from "../../../infrastructure/http/codex-history-image-fallback";
import { HttpClient } from "../../../infrastructure/http/http-client";
import { LocalSettingsRepository } from "../../../infrastructure/local/local-settings-repository";
import type { AgentApi } from "../../../contracts/agent-api";
import type { CloudDesktopCredentials, CloudDesktopPhoneCodeRequest, MobilePairingInvitation } from "../../../contracts/desktop-connection";
import type { ServiceSocketMode, TerminalSocketFrame } from "../../../contracts/desktop-connection";
import type { PairingRoute, TunnelStatus } from "../../../contracts/tunnel-status";

export interface SharedServiceStatus {
  connected: boolean;
  selected: { instanceId: string; dataDir: string; url: string } | null;
  choices: Array<{ instanceId: string; dataDir: string; url: string }>;
  preferredDataDir: string | null;
}
export interface CloudAccountStatus {
  serviceConfigured: boolean;
  loggedIn: boolean;
  tokenPresent: boolean;
  serverUrl?: string;
  accountId?: string;
  displayName?: string;
  avatarUrl?: string;
  deviceId?: string;
  nodeId?: string;
  deviceName?: string;
  platform?: string;
  loggedInAt?: string;
  error?: string;
  signupMethods?: { password: boolean; phone: boolean };
  directory?: {
    devices: Array<{ id: string; name: string; online: boolean; origin?: string; sessions: Array<{ id: string; title: string; agentType: string }> }>;
  };
}
export interface SharedServiceApi {
  status(): Promise<SharedServiceStatus>;
  mobilePairing(route?: string): Promise<MobilePairingInvitation>;
  pairingRoutes(): Promise<PairingRoute[]>;
  tunnelStatus(): Promise<TunnelStatus>;
  connectTunnel(): Promise<TunnelStatus>;
  bootstrapStatus(): Promise<{ phase: "idle" | "installing" | "ready" | "error"; message: string }>;
  prepareRuntime(): Promise<{ phase: "idle" | "installing" | "ready" | "error"; message: string }>;
  select(id: string): Promise<unknown>;
  cloudAccountStatus(): Promise<CloudAccountStatus>;
  cloudAccountLogin(credentials: CloudDesktopCredentials): Promise<CloudAccountStatus>;
  cloudAccountSendPhoneCode(input: CloudDesktopPhoneCodeRequest): Promise<{ retryAfterSeconds: number }>;
  cloudAccountLogout(): Promise<CloudAccountStatus>;
  request(path: string, method: string, body?: string | ArrayBuffer): Promise<{ status: number; body: string }>;
  stream(id: string, path: string, lastEventId: string): Promise<void>;
  stop(id: string): Promise<void>;
  onFrame(listener: (frame: { id: string; type: string; data?: string }) => void): () => void;
  terminalSocket?: {
    open(id: string, mode?: ServiceSocketMode): Promise<void>;
    send(id: string, data: string | Uint8Array): Promise<void>;
    close(id: string): Promise<void>;
    onFrame(listener: (frame: TerminalSocketFrame & { id: string }) => void): () => void;
  };
}
declare global {
  interface Window { sharedServiceApi: SharedServiceApi; desktopDeviceApi: AgentApi; }
}

/** EventSource semantics over IPC, including incremental UTF-8/SSE frames and replay IDs. */
export class ServiceEventSource extends EventTarget {
  readonly id = crypto.randomUUID();
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private buffer = "";
  private lastEventId = "";
  private retry: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: () => void;
  constructor(private readonly url: string, private readonly api: SharedServiceApi) {
    super();
    this.unsubscribe = api.onFrame((frame) => {
      if (frame.id !== this.id || this.readyState === 2) return;
      if (frame.type === "open") { this.readyState = 1; const event = new Event("open"); this.onopen?.(event); this.dispatchEvent(event); }
      else if (frame.type === "data") this.consume(frame.data || "");
      else this.reconnect();
    });
    // Defer until the caller has attached the EventSource handlers.
    queueMicrotask(() => this.open());
  }
  private open() { if (this.readyState !== 2) void this.api.stream(this.id, this.url, this.lastEventId).catch(() => this.reconnect()); }
  private reconnect() {
    if (this.readyState === 2 || this.retry) return;
    this.readyState = 0; this.buffer = "";
    const event = new Event("error"); this.onerror?.(event); this.dispatchEvent(event);
    if (this.readyState !== 2) this.retry = setTimeout(() => { this.retry = undefined; this.open(); }, 1000);
  }
  private consume(chunk: string) {
    this.buffer += chunk;
    let match: RegExpExecArray | null;
    while ((match = /\r?\n\r?\n/.exec(this.buffer))) {
      const block = this.buffer.slice(0, match.index); this.buffer = this.buffer.slice(match.index + match[0].length);
      const data: string[] = []; let type = "message";
      for (const line of block.split(/\r?\n/)) {
        const colon = line.indexOf(":"); const key = colon < 0 ? line : line.slice(0, colon); const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (key === "data") data.push(value);
        if (key === "event") type = value || "message";
        if (key === "id" && !value.includes("\0")) this.lastEventId = value;
      }
      if (!data.length) continue;
      const event = new MessageEvent(type, { data: data.join("\n"), lastEventId: this.lastEventId });
      if (type === "message") this.onmessage?.(event);
      this.dispatchEvent(event);
      if (this.readyState === 2) return;
    }
  }
  close() { this.readyState = 2; clearTimeout(this.retry); this.unsubscribe(); void this.api.stop(this.id).catch(() => undefined); }
}

export function createSharedAgentApi(api: SharedServiceApi, device: AgentApi, remote = false): AgentApi {
  const transport: typeof fetch = async (path, init) => {
    try {
      const body = init?.body instanceof Blob ? await init.body.arrayBuffer() : init?.body == null ? undefined : String(init.body);
      const result = await api.request(String(path), init?.method || "GET", body);
      return new Response(result.status === 204 ? null : result.body, { status: result.status, headers: { "content-type": "application/json" } });
    } catch (error) { window.dispatchEvent(new Event("shared-service:offline")); throw error; }
  };
  const gateway = new AgentHttpGateway(new HttpClient(transport), new LocalSettingsRepository(), undefined, (url) => new ServiceEventSource(url, api) as unknown as EventSource);
  withCodexHistoryImageFallback(gateway);
  const localNames = new Set([
    "openFileDialog",
    "showDirectoryContextMenu",
    "showFileContextMenu",
    "artifactFileAction",
    "notificationRead",
    "fileWorkspaceRequest",
    "getWorkspaceGitHead",
    "onFileWorkspaceEvent",
    "readFile",
    "writeFile",
    "importSkill",
    "hideWindow",
    "showWindow",
    "isWindowVisible",
    "openNewSessionWindow",
    "openVideoWindow",
    "setNotificationVisible",
    "onNotificationOpen",
    "openExternal",
    "showLinkContextMenu",
    "getUpdateStatus",
    "checkForUpdate",
    "installUpdate",
    "onUpdateStatus",
  ]);
  return new Proxy(gateway, {
    get(target, key) {
      if (typeof key !== "string") return Reflect.get(target, key);
      const local = localNames.has(key) || /^(hub|taskPage|desktopLive|wake|dictation|onWake|onDictation|onHub|onDesktop|onApp)/.test(key);
      if (remote && /^(desktopUnlockSetEnabled|desktopUnlockSave|desktopUnlockRemove)$/.test(key)) return undefined;
      if (remote && local && !["openExternal", "showLinkContextMenu", "hideWindow", "showWindow", "isWindowVisible", "onApp"].includes(key)) {
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : undefined;
      }
      const owner = local ? device : target;
      const value = Reflect.get(owner, key);
      return typeof value === "function" ? value.bind(owner) : value;
    },
  }) as unknown as AgentApi;
}
