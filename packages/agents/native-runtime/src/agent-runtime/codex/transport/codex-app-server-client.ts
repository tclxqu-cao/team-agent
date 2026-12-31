import { logGlobal } from "@agent/core";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { type RawData } from "ws";
import {
  DesktopCodexAppServerLauncher,
  FallbackCodexAppServerLauncher,
  SharedCodexAppServerLauncher,
  StandaloneCodexAppServerLauncher,
  type CodexAppServerLauncher,
  type CodexAppServerLaunchMode,
} from "./codex-app-server-launcher.js";
import { createCodexDesktopWebSocket, createCodexProxyWebSocket } from "./codex-app-server-websocket.js";
import { discoverCodexDesktopEndpoint, type CodexDesktopEndpointResolver } from "../desktop/codex-desktop-endpoint.js";
import { RuntimeSessionError } from "../../types.js";

export type RpcId = number | string;
export interface RpcNotification { method: string; params?: Record<string, unknown> }
export interface RpcServerRequest extends RpcNotification { id: RpcId }

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface ResumeAfterDrain {
  threadId: string;
  excludeTurns: true;
  config?: unknown;
}

interface ProxyRecovery {
  controller: AbortController;
  promise: Promise<void>;
}

export interface CodexAppServerClientOptions {
  executable?: string;
  requestTimeoutMs?: number;
  spawnProcess?: typeof spawn;
  environment?: NodeJS.ProcessEnv;
  launcher?: CodexAppServerLauncher;
  startupTimeoutMs?: number;
  resolveDesktopEndpoint?: CodexDesktopEndpointResolver;
  launchFailureRetryMs?: number;
  hasActiveTurns?: () => boolean;
  onDrainReconnect?: () => void;
  now?: () => number;
}

const LAUNCH_FAILURE_RETRY_MS = 5 * 60_000;
const DRAIN_RECONNECT_DELAY_MS = 250;
const PROXY_RETRY_INITIAL_MS = 250;
const PROXY_RETRY_MAX_MS = 30_000;
const PROXY_STABLE_MS = 60_000;
const CHILD_TERMINATION_GRACE_MS = 1000;
const REPLAY_AFTER_DRAIN = new Set(["thread/start", "thread/resume", "thread/fork"]);

class CodexServerDrainingError extends RuntimeSessionError {
  constructor(message: string) {
    super(message, "RUNTIME_UNAVAILABLE");
  }
}

export class CodexAppServerClient {
  private readonly requestTimeoutMs: number;
  private readonly proxyWebSocketHandshakeTimeoutMs: number;
  private readonly launcher: CodexAppServerLauncher;
  private readonly launchFailureRetryMs: number;
  private readonly now: () => number;
  private readonly hasActiveTurns: () => boolean;
  private readonly onDrainReconnect?: () => void;
  private readonly launchRetryAt = new Map<CodexAppServerLaunchMode, number>();
  private process: ChildProcessWithoutNullStreams | null = null;
  private webSocket: WebSocket | null = null;
  private activeEndpoint: string | null = null;
  private activeMode: CodexAppServerLaunchMode | null = null;
  private processReady = false;
  private startPromise: Promise<void> | null = null;
  private reconnectPromise: Promise<void> | null = null;
  private proxyRecovery: ProxyRecovery | null = null;
  private proxyRetryMs = PROXY_RETRY_INITIAL_MS;
  private proxyReadySince = 0;
  private transportCleanup: Promise<void> | undefined;
  private buffer = "";
  private nextId = 1;
  private disposed = false;
  private startGeneration = 0;
  private readonly pending = new Map<RpcId, PendingRequest>();
  private readonly notificationListeners = new Set<(message: RpcNotification) => void>();
  private readonly exitListeners = new Set<(error: Error, mode: CodexAppServerLaunchMode | null) => void>();
  private serverRequestHandler: ((message: RpcServerRequest) => void) | null = null;

  constructor(options: CodexAppServerClientOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.proxyWebSocketHandshakeTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.launchFailureRetryMs = Math.max(0, options.launchFailureRetryMs ?? LAUNCH_FAILURE_RETRY_MS);
    this.now = options.now ?? Date.now;
    this.hasActiveTurns = options.hasActiveTurns ?? (() => false);
    this.onDrainReconnect = options.onDrainReconnect;
    const launchOptions = {
      executable: options.executable ?? "codex",
      environment: normalizeCodexEnvironment(options.environment ?? process.env),
      spawnProcess: options.spawnProcess ?? spawn,
      startupTimeoutMs: options.startupTimeoutMs,
    };
    this.launcher = options.launcher ?? new FallbackCodexAppServerLauncher(
      new DesktopCodexAppServerLauncher(options.resolveDesktopEndpoint
        ?? (() => discoverCodexDesktopEndpoint({ environment: launchOptions.environment }))),
      new SharedCodexAppServerLauncher(launchOptions),
      new StandaloneCodexAppServerLauncher(launchOptions),
    );
  }

  get pid(): number | undefined {
    return this.process?.pid;
  }

  get endpoint(): string | null { return this.activeEndpoint; }

  get mode(): CodexAppServerLaunchMode | null {
    return this.activeMode;
  }

  onNotification(listener: (message: RpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onExit(listener: (error: Error, mode: CodexAppServerLaunchMode | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  setServerRequestHandler(handler: ((message: RpcServerRequest) => void) | null): void {
    this.serverRequestHandler = handler;
  }

  async request<T>(method: string, params: unknown, timeoutMs?: number, resumeAfterDrain?: ResumeAfterDrain): Promise<T> {
    if (this.processReady && !this.isTransportOpen()) {
      this.handleTransportExit(new Error("Codex App Server transport is closed"));
    }
    const recovery = this.reconnectPromise ?? this.proxyRecovery?.promise;
    if (recovery) await recovery;
    await this.ensureStarted();
    const generation = this.startGeneration;
    const mode = this.activeMode;
    try {
      return await this.sendRequest<T>(method, params, timeoutMs);
    } catch (error) {
      if (!(error instanceof CodexServerDrainingError) || !mode) throw error;
      await this.reconnectAfterDrain(generation, mode, error);
      if (!REPLAY_AFTER_DRAIN.has(method) && !(method === "turn/start" && resumeAfterDrain)) throw error;
      if (method === "turn/start" && resumeAfterDrain) {
        await this.sendRequest("thread/resume", resumeAfterDrain, timeoutMs);
      }
      return this.sendRequest<T>(method, params, timeoutMs);
    }
  }

  /** Rejoin a surviving server only. Do not fall back to a different launch mode. */
  async rejoin<T extends { thread: { id: string; status: { type: string }; turns: { id: string; status: string }[] } }>(
    mode: "desktop" | "shared", threadId: string, turnId: string, signal: AbortSignal,
  ): Promise<T> {
    await (this.reconnectPromise ?? this.proxyRecovery?.promise);
    signal.throwIfAborted();
    await this.ensureStarted(mode);
    signal.throwIfAborted();
    if (this.activeMode !== mode) throw new RuntimeSessionError("Codex 连接已切换，原任务状态未确认", "NATIVE_PROTOCOL_ERROR");
    // Completed turns only need a read. Never attach to another turn that
    // took over this thread while our connection was down.
    const snapshot = await this.sendRequest<T>("thread/read", { threadId, includeTurns: true }, 10_000);
    signal.throwIfAborted();
    const { thread } = snapshot;
    if (thread?.id !== threadId || thread.status?.type !== "active" ||
      !thread.turns.some(turn => turn.id === turnId && turn.status === "inProgress")) return snapshot;
    return this.sendRequest<T>("thread/resume", { threadId, excludeTurns: false }, 10_000);
  }

  respond(id: RpcId, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: RpcId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  async restart(): Promise<void> {
    this.disposed = false;
    this.proxyRetryMs = PROXY_RETRY_INITIAL_MS;
    const generation = this.startGeneration + 1;
    await this.stop();
    await this.startPromise?.catch(() => undefined);
    this.assertStartCurrent(generation);
    await this.ensureStarted();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  private reconnectAfterDrain(generation: number, mode: CodexAppServerLaunchMode, error: Error): Promise<void> {
    if (this.proxyRecovery) return this.proxyRecovery.promise;
    if (!this.reconnectPromise) {
      let reconnectGeneration = generation;
      this.reconnectPromise = (async () => {
        this.assertStartCurrent(generation);
        await delay(DRAIN_RECONNECT_DELAY_MS);
        this.assertStartCurrent(generation);
        // Codex can keep admitted turns running on this connection while it drains.
        if (this.processReady && this.hasActiveTurns()) throw error;
        const stopped = this.stop();
        reconnectGeneration = this.startGeneration;
        await stopped;
        this.assertStartCurrent(reconnectGeneration);
        this.onDrainReconnect?.();
        await this.ensureStarted(mode);
      })().finally(() => {
        this.reconnectPromise = null;
        if (mode === "shared" && reconnectGeneration === this.startGeneration && !this.processReady) {
          this.scheduleProxyRecovery();
        }
      });
    }
    return this.reconnectPromise;
  }

  private scheduleProxyRecovery(): void {
    if (this.disposed || this.processReady || this.proxyRecovery || this.reconnectPromise) return;
    const generation = this.startGeneration;
    const controller = new AbortController();
    const retryMs = this.proxyRetryMs;
    this.proxyRetryMs = Math.min(retryMs * 2, PROXY_RETRY_MAX_MS);
    const promise = delay(retryMs, undefined, { signal: controller.signal, ref: false }).then(() => {
      this.assertStartCurrent(generation);
      return this.ensureStarted("shared");
    }).finally(() => {
      if (this.proxyRecovery?.controller !== controller) return;
      this.proxyRecovery = null;
      if (generation === this.startGeneration) this.scheduleProxyRecovery();
    });
    this.proxyRecovery = { controller, promise };
    void promise.catch(() => undefined);
  }

  private async ensureStarted(preferredMode?: CodexAppServerLaunchMode): Promise<void> {
    if (this.disposed) {
      throw new RuntimeSessionError("Codex App Server is disposed", "RUNTIME_UNAVAILABLE");
    }
    if (this.processReady && this.isTransportOpen()) return;
    if (!this.startPromise) {
      this.startPromise = this.start(preferredMode).finally(() => { this.startPromise = null; });
    }
    await this.startPromise;
  }

  private isTransportOpen(): boolean {
    if (this.webSocket) return this.webSocket.readyState === WebSocket.OPEN;
    const child = this.process;
    return Boolean(child && !child.killed && child.exitCode == null && child.signalCode == null && child.stdin.writable);
  }

  private async start(preferredMode?: CodexAppServerLaunchMode): Promise<void> {
    const generation = this.startGeneration;
    if (this.transportCleanup) await this.transportCleanup;
    this.assertStartCurrent(generation);
    const failures: Array<{ mode: CodexAppServerLaunchMode; error: Error }> = [];
    const attempts = this.launcher.attempts().filter(attempt => !preferredMode || attempt.mode === preferredMode);
    const now = this.now();
    const ready = attempts.filter(attempt => (this.launchRetryAt.get(attempt.mode) ?? 0) <= now);
    const deferred = attempts.filter(attempt => (this.launchRetryAt.get(attempt.mode) ?? 0) > now);
    // Discovery deliberately reconnects to refresh external sessions. Do not
    // pay a known failed daemon's timeout on every refresh; retain it as an
    // emergency fallback if the currently working transport also fails.
    for (const attempt of [...ready, ...deferred]) {
      try {
        console.log(`[codex-app-server-client] starting ${attempt.mode} transport`);
        this.assertStartCurrent(generation);
        const connection = await attempt.launch();
        if (generation !== this.startGeneration || this.disposed) {
          if (!("webSocketUrl" in connection)) await this.terminateChild(connection);
          this.assertStartCurrent(generation);
        }
        if ("webSocketUrl" in connection) {
          await this.attachWebSocket(createCodexDesktopWebSocket(
            connection.webSocketUrl, this.proxyWebSocketHandshakeTimeoutMs,
          ));
        } else {
          await this.attachProcess(connection, attempt.mode);
        }
        this.assertStartCurrent(generation);
        await this.sendRequest("initialize", {
          clientInfo: { name: "customer-agent", title: "Customer Agent", version: "0.1.0" },
          capabilities: { experimentalApi: true },
        }, this.proxyWebSocketHandshakeTimeoutMs);
        this.assertStartCurrent(generation);
        this.write({ method: "initialized", params: {} });
        // An existing daemon can answer initialize even after its cwd was deleted.
        // Reject that backend before admitting any business request.
        if (attempt.mode === "shared") {
          await this.sendRequest("config/read", {}, this.proxyWebSocketHandshakeTimeoutMs);
          this.assertStartCurrent(generation);
        }
        if (!this.isTransportOpen()) throw new Error("Codex App Server closed during initialization");
        if (attempt.mode === "shared") this.proxyReadySince = this.now();
        this.processReady = true;
        this.launchRetryAt.delete(attempt.mode);
        this.activeMode = attempt.mode;
        this.activeEndpoint = "webSocketUrl" in connection ? connection.webSocketUrl : null;
        console.log(
          `[codex-app-server-client ${new Date().toISOString().slice(11,23)}] initialize completed (${attempt.mode})`,
        );
        return;
      } catch (error) {
        const failure = toError(error);
        failures.push({ mode: attempt.mode, error: failure });
        console.warn(`[codex-app-server-client] ${attempt.mode} startup failed: ${failure.message}`);
        await this.stopTransport();
        this.assertStartCurrent(generation);
        this.launchRetryAt.set(attempt.mode, this.now() + this.launchFailureRetryMs);
      }
    }

    const finalFailure = failures.at(-1)?.error
      ?? new Error("No Codex app-server launch attempts were configured");
    if (failures.length > 1) {
      console.warn(
        `[codex-app-server-client] all startup attempts failed: ${failures
          .map(({ mode, error }) => `${mode}: ${error.message}`)
          .join("; ")}`,
      );
    }
    if (finalFailure instanceof RuntimeSessionError) throw finalFailure;
    throw new RuntimeSessionError(finalFailure.message, "RUNTIME_UNAVAILABLE");
  }

  private assertStartCurrent(generation: number): void {
    if (this.disposed || generation !== this.startGeneration) {
      throw new RuntimeSessionError("Codex App Server startup cancelled", "RUNTIME_UNAVAILABLE");
    }
  }

  private async attachProcess(
    child: ChildProcessWithoutNullStreams,
    mode: CodexAppServerLaunchMode,
  ): Promise<void> {
    if (child.exitCode != null || child.signalCode != null) {
      throw new Error(`Codex App Server exited before initialization (${child.exitCode ?? child.signalCode})`);
    }
    this.process = child;
    this.processReady = false;
    this.buffer = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const message = chunk.trim();
      if (message) console.warn(`[codex-app-server ${mode}] ${message}`);
    });
    child.once("error", (error) => {
      if (this.process !== child) return;
      logGlobal("error", "codex-app-server", "codex app-server process error", error);
      console.log("[codex-app-server-client] child error:", error.message);
      this.handleTransportExit(error);
    });
    child.once("exit", (code, signal) => {
      if (this.process !== child) return;
      logGlobal("error", "codex-app-server", "codex app-server process exited", undefined, { code, signal });
      console.log(`[codex-app-server-client] child exit: code=${code} signal=${signal}`);
      this.handleTransportExit(new Error(`Codex App Server exited (${code ?? signal ?? "unknown"})`));
    });

    if (mode === "shared") {
      await this.attachWebSocket(
        createCodexProxyWebSocket(child, this.proxyWebSocketHandshakeTimeoutMs), child,
      );
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdout(child, chunk));
  }

  private attachWebSocket(socket: WebSocket, child?: ChildProcessWithoutNullStreams): Promise<void> {
    this.webSocket = socket;

    return new Promise<void>((resolve, reject) => {
      let state: "connecting" | "open" | "failed" = "connecting";
      const handshakeTimer = setTimeout(() => {
        if (state !== "connecting") return;
        state = "failed";
        socket.terminate();
        reject(new Error(
          `Codex App Server WebSocket handshake timed out after ${this.proxyWebSocketHandshakeTimeoutMs}ms`,
        ));
      }, Math.max(1, this.proxyWebSocketHandshakeTimeoutMs));
      socket.on("message", (data: RawData, isBinary: boolean) => {
        if (this.webSocket !== socket) return;
        if (isBinary) {
          console.warn("[codex-app-server] Ignoring binary WebSocket message");
          return;
        }
        const line = data.toString().trim();
        if (line) this.handleLine(line);
      });
      socket.on("error", (error) => {
        if (state === "connecting") {
          state = "failed";
          clearTimeout(handshakeTimer);
          reject(error);
          return;
        }
        if (state === "open" && this.webSocket === socket) {
          this.handleTransportExit(error);
        }
      });
      socket.on("close", (code, reason) => {
        const detail = reason.toString().trim();
        const error = new Error(
          `Codex App Server WebSocket closed (${code}${detail ? `: ${detail}` : ""})`,
        );
        if (state === "connecting") {
          state = "failed";
          clearTimeout(handshakeTimer);
          reject(error);
          return;
        }
        if (state === "open" && this.webSocket === socket) {
          this.handleTransportExit(error);
        }
      });
      socket.once("open", () => {
        clearTimeout(handshakeTimer);
        if (state !== "connecting") return;
        if (this.webSocket !== socket || (child && this.process !== child)) {
          state = "failed";
          reject(new Error("Codex App Server connection closed during WebSocket handshake"));
          return;
        }
        state = "open";
        resolve();
      });
    });
  }

  private sendRequest<T>(method: string, params: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    const id = this.nextId++;
    console.log(`[codex-app-server-client ${new Date().toISOString().slice(11,23)}] -> ${method} (id=${id})`);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        console.log(`[codex-app-server-client] TIMEOUT ${method} (id=${id})`);
        this.pending.delete(id);
        if (method === "thread/sample") {
          // Sample request IDs are connection-local. Never restart the transport
          // or interrupt the user's turn to cancel a background suggestion.
          void this.sendRequest("thread/sample/cancel", { requestId: id }, 2_000).catch(() => undefined);
        }
        reject(new RuntimeSessionError(`Codex request timed out: ${method}`, "NATIVE_PROTOCOL_ERROR"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value: unknown) => {
          console.log(`[codex-app-server-client ${new Date().toISOString().slice(11,23)}] <- ${method} resolved (id=${id})`);
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (reason: Error) => {
          console.log(`[codex-app-server-client] <- ${method} rejected (id=${id}):`, reason.message);
          clearTimeout(timer);
          reject(reason);
        },
        timer,
      });
      try {
        this.write({ method, id, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private write(message: unknown): void {
    if (this.webSocket) {
      if (this.webSocket.readyState !== WebSocket.OPEN) {
        throw new RuntimeSessionError("Codex App Server WebSocket is unavailable", "RUNTIME_UNAVAILABLE");
      }
      this.webSocket.send(JSON.stringify(message));
      return;
    }
    if (!this.process || this.process.killed || !this.process.stdin.writable) {
      throw new RuntimeSessionError("Codex App Server is unavailable", "RUNTIME_UNAVAILABLE");
    }
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.process !== child) return;
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      console.warn("[codex-app-server] Ignoring malformed JSON-RPC line");
      return;
    }

    if (typeof message.method === "string" && message.id !== undefined) {
      const request = message as unknown as RpcServerRequest;
      if (this.serverRequestHandler) this.serverRequestHandler(request);
      else this.respondError(request.id, -32601, `Unsupported server request: ${request.method}`);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id as RpcId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id as RpcId);
      if (message.error) {
        const error = message.error as { message?: string; code?: number; data?: { reason?: string } };
        if (error.data?.reason === "serverShuttingDown"
          || error.message === "Server is draining; retry after reconnecting") {
          pending.reject(new CodexServerDrainingError(error.message ?? "Codex App Server is draining"));
          return;
        }
        pending.reject(new RuntimeSessionError(
          error.message ?? `Codex request failed (${error.code ?? "unknown"})`,
          /active writer|already.*loaded|in use/i.test(error.message ?? "")
            ? "SESSION_OCCUPIED"
            : "NATIVE_PROTOCOL_ERROR",
        ));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === "string") {
      const notification = message as unknown as RpcNotification;
      for (const listener of this.notificationListeners) listener(notification);
    }
  }

  private handleTransportExit(error: Error): void {
    const wasReady = this.processReady;
    const mode = this.activeMode;
    const wasShared = wasReady && mode === "shared";
    void this.stopTransport(new RuntimeSessionError(error.message, "RUNTIME_UNAVAILABLE"));
    if (wasShared) {
      if (this.now() - this.proxyReadySince >= PROXY_STABLE_MS) this.proxyRetryMs = PROXY_RETRY_INITIAL_MS;
      this.scheduleProxyRecovery();
    }
    if (wasReady) {
      for (const listener of this.exitListeners) listener(error, mode);
    }
  }

  private async stop(): Promise<void> {
    this.startGeneration += 1;
    this.proxyRecovery?.controller.abort();
    this.proxyRecovery = null;
    await this.stopTransport();
  }

  private async stopTransport(error = new RuntimeSessionError("Codex App Server stopped", "RUNTIME_UNAVAILABLE")): Promise<void> {
    const child = this.process;
    this.process = null;
    this.activeMode = null;
    this.activeEndpoint = null;
    this.processReady = false;
    this.buffer = "";
    this.detachWebSocket();
    this.rejectPending(error);
    if (child) this.transportCleanup = this.terminateChild(child);
    await this.transportCleanup;
  }

  private async terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (!child.pid || child.exitCode != null || child.signalCode != null) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        child.off("exit", finish);
        child.off("close", finish);
        resolve();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, CHILD_TERMINATION_GRACE_MS);
      child.once("exit", finish);
      child.once("close", finish);
      if (!child.killed) child.kill("SIGTERM");
    });
  }

  private rejectPending(error: RuntimeSessionError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private detachWebSocket(): void {
    const socket = this.webSocket;
    this.webSocket = null;
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}


/**
 * Codex uses Rust's proxy implementation, whose NO_PROXY parser does not
 * consistently treat shell-style host globs such as `*.example.com` as a
 * domain suffix. Keep the original rules for other consumers, but add the
 * equivalent bare and dot-prefixed host rules for the Codex child process.
 */
export function normalizeCodexEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const normalized = { ...environment };
  const values = [normalized.NO_PROXY, normalized.no_proxy].filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (values.length === 0) return normalized;

  const merged = new Set<string>();
  for (const value of values) {
    for (const entry of value.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      merged.add(trimmed);
      const match = /^(\*+)([^:]+)(:\d+)?$/.exec(trimmed);
      if (!match || match[2] === "") continue;
      const host = match[2].replace(/^\.+/, "");
      if (!host || host === "*") continue;
      const port = match[3] ?? "";
      merged.add(`${host}${port}`);
      merged.add(`.${host}${port}`);
    }
  }

  const result = [...merged].join(",");
  normalized.NO_PROXY = result;
  normalized.no_proxy = result;
  return normalized;
}
