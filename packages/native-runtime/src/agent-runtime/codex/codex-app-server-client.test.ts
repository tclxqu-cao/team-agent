import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { CodexAppServerLauncher } from "./codex-app-server-launcher.js";
import { CodexAppServerClient, normalizeCodexEnvironment } from "./codex-app-server-client.js";

type FakeProcess = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  pid: number | undefined;
  exitCode: number | null;
  signalCode: string | null;
  killSignals: string[];
  kill(signal?: string): boolean;
};

type RpcResponseOptions = {
  initializeError?: string;
  responses?: Record<string, unknown>;
  errors?: Record<string, string | { code: number; message: string; data: { reason: string } }>;
  onRequest?: (request: { method: string; params?: unknown }) => void;
};

function fakeProcess(pid = 4242): FakeProcess {
  const emitter = new EventEmitter() as FakeProcess;
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.killed = false;
  emitter.pid = pid;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.killSignals = [];
  emitter.kill = (signal = "SIGTERM") => {
    emitter.killSignals.push(signal);
    emitter.killed = true;
    queueMicrotask(() => emitter.emit("exit", null, signal));
    return true;
  };
  emitter.on("exit", (code: number | null, signal: string | null) => {
    emitter.exitCode = code;
    emitter.signalCode = signal;
  });
  return emitter;
}

function launcherFor(child: FakeProcess): CodexAppServerLauncher {
  return {
    attempts: () => [{ mode: "standalone", launch: async () => child as never }],
  };
}

function handleJsonRpc(
  child: FakeProcess,
  options: RpcResponseOptions = {},
): void {
  let input = "";
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    input += chunk;
    let newline = input.indexOf("\n");
    while (newline >= 0) {
      const line = input.slice(0, newline).trim();
      input = input.slice(newline + 1);
      if (line) {
        const request = JSON.parse(line) as { id?: number; method: string; params?: unknown };
        respondToRpc(request, options, (response) => {
          child.stdout.write(`${JSON.stringify(response)}\n`);
        });
      }
      newline = input.indexOf("\n");
    }
  });
}

function handleWebSocketJsonRpc(
  child: FakeProcess,
  options: RpcResponseOptions = {},
): void {
  let input = Buffer.alloc(0);
  let upgraded = false;
  child.stdin.on("data", (chunk: Buffer | string) => {
    input = Buffer.concat([input, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    if (!upgraded) {
      const headerEnd = input.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const headers = input.subarray(0, headerEnd).toString("utf8");
      const key = /^sec-websocket-key:\s*(.+)$/im.exec(headers)?.[1]?.trim();
      if (!key) throw new Error("Missing Sec-WebSocket-Key");
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      child.stdout.write([
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"));
      input = input.subarray(headerEnd + 4);
      upgraded = true;
    }

    while (input.length >= 2) {
      const opcode = input[0]! & 0x0f;
      const masked = (input[1]! & 0x80) !== 0;
      let payloadLength = input[1]! & 0x7f;
      let offset = 2;
      if (payloadLength === 126) {
        if (input.length < 4) return;
        payloadLength = input.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        throw new Error("Test WebSocket payload exceeds supported size");
      }
      const maskLength = masked ? 4 : 0;
      if (input.length < offset + maskLength + payloadLength) return;
      const mask = masked ? input.subarray(offset, offset + 4) : null;
      offset += maskLength;
      const payload = Buffer.from(input.subarray(offset, offset + payloadLength));
      input = input.subarray(offset + payloadLength);
      if (mask) {
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] = payload[index]! ^ mask[index % 4]!;
        }
      }
      if (opcode !== 0x1) continue;
      const request = JSON.parse(payload.toString("utf8")) as { id?: number; method: string; params?: unknown };
      respondToRpc(request, options, (response) => writeWebSocketJson(child, response));
    }
  });
}

function respondToRpc(
  request: { id?: number; method: string; params?: unknown },
  options: RpcResponseOptions,
  write: (response: unknown) => void,
): void {
  options.onRequest?.(request);
  if (request.id !== undefined && request.method === "initialize") {
    write(options.initializeError
      ? { id: request.id, error: { code: -32_000, message: options.initializeError } }
      : { id: request.id, result: {} });
  } else if (request.id !== undefined && request.method in (options.errors ?? {})) {
    const error = options.errors?.[request.method];
    write({ id: request.id, error: typeof error === "string" ? { code: -32603, message: error } : error });
  } else if (request.id !== undefined && request.method === "config/read" && !(request.method in (options.responses ?? {}))) {
    write({ id: request.id, result: {} });
  } else if (request.id !== undefined && request.method in (options.responses ?? {})) {
    write({ id: request.id, result: options.responses?.[request.method] });
  }
}

function writeWebSocketJson(child: FakeProcess, message: unknown): void {
  const payload = Buffer.from(JSON.stringify(message));
  const header = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  child.stdout.write(Buffer.concat([header, payload]));
}

describe("CodexAppServerClient", () => {
  it("cancels only the timed-out sample by its connection-local ID", async () => {
    const child = fakeProcess();
    const client = new CodexAppServerClient({ launcher: launcherFor(child) });
    const sent: Array<{ method: string; id?: number; params?: unknown }> = [];
    handleJsonRpc(child, { responses: { "thread/sample/cancel": {} }, onRequest: request => sent.push(request) });
    try {
      await expect(client.request("thread/sample", { threadId: "thread" }, 15)).rejects.toThrow("timed out");
      const sample = sent.find(item => item.method === "thread/sample");
      expect(sample?.id).toBeDefined();
      expect(sent.at(-1)).toMatchObject({ method: "thread/sample/cancel", params: { requestId: sample?.id } });
      expect(sent.some(request => request.method === "turn/interrupt")).toBe(false);
    } finally {
      await client.dispose();
    }
  });

  it.each([
    { code: 0, signal: null },
    { code: 7, signal: null },
    { code: null, signal: "SIGTERM" },
  ])("reinitializes an idle shared proxy after exit ($code, $signal)", async ({ code, signal }) => {
    const old = fakeProcess(4901);
    const replacement = fakeProcess(4902);
    handleWebSocketJsonRpc(old, { responses: { "thread/list": { data: [] } } });
    const replacementRpc = vi.fn();
    handleWebSocketJsonRpc(replacement, { onRequest: replacementRpc });
    const launch = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(replacement);
    const client = new CodexAppServerClient({ launcher: { attempts: () => [{ mode: "shared", launch }] } });
    try {
      await client.request("thread/list", {});
      old.emit("exit", code, signal);
      expect(launch).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        expect(client.mode).toBe("shared");
        expect(client.pid).toBe(replacement.pid);
      });
      expect(launch).toHaveBeenCalledTimes(2);
      expect(replacementRpc.mock.calls.map(([request]) => request.method))
        .toEqual(["initialize", "initialized", "config/read"]);
      expect(old.killSignals).toEqual([]);
    } finally {
      await client.dispose();
    }
  });

  it.each(["active", "completed", "foreign"])("checks the original turn before rejoining a %s shared thread", async state => {
    const child = fakeProcess();
    const methods: string[] = [];
    const thread = { id: "thread", status: { type: "active" },
      turns: [{ id: state === "foreign" ? "other" : "turn", status: state === "completed" ? "completed" : "inProgress" }] };
    handleWebSocketJsonRpc(child, {
      responses: { "thread/read": { thread }, "thread/resume": { thread } },
      onRequest: request => methods.push(request.method),
    });
    const client = new CodexAppServerClient({ launcher: { attempts: () => [{ mode: "shared", launch: async () => child as never }] } });
    try {
      await client.rejoin("shared", "thread", "turn", new AbortController().signal);
      expect(methods.filter(method => /^(turn|thread)\//.test(method))).toEqual(
        state === "active" ? ["thread/read", "thread/resume"] : ["thread/read"],
      );
    } finally { await client.dispose(); }
  });

  it("backs off when replacement startup fails and shares recovery with foreground requests", async () => {
    const old = fakeProcess(4911);
    const failed = fakeProcess(4912);
    const replacement = fakeProcess(4913);
    handleWebSocketJsonRpc(old, { responses: { "thread/list": { data: [] } } });
    handleWebSocketJsonRpc(failed, { initializeError: "Daemon still restarting" });
    handleWebSocketJsonRpc(replacement, { responses: { "thread/list": { data: ["recovered"] } } });
    const startTimes: number[] = [];
    const launch = vi.fn(async () => {
      startTimes.push(performance.now());
      return [old, failed, replacement][startTimes.length - 1] as never;
    });
    const fallback = vi.fn();
    const client = new CodexAppServerClient({ launcher: { attempts: () => [
      { mode: "shared", launch },
      { mode: "standalone", launch: fallback },
    ] } });
    try {
      await client.request("thread/list", {});
      const exitedAt = performance.now();
      old.emit("exit", 0, null);
      await vi.waitFor(() => expect(failed.killSignals).toEqual(["SIGTERM"]));
      const results = await Promise.all([client.request("thread/list", {}), client.request("thread/list", {})]);
      expect(results).toEqual([{ data: ["recovered"] }, { data: ["recovered"] }]);
      expect(startTimes).toHaveLength(3);
      expect(startTimes[1]! - exitedAt).toBeGreaterThanOrEqual(225);
      expect(startTimes[2]! - startTimes[1]!).toBeGreaterThanOrEqual(475);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      await client.dispose();
    }
  });

  it("cancels a scheduled relaunch on intentional disposal", async () => {
    const child = fakeProcess();
    handleWebSocketJsonRpc(child, { responses: { "thread/list": { data: [] } } });
    const launch = vi.fn().mockResolvedValue(child);
    const client = new CodexAppServerClient({ launcher: { attempts: () => [{ mode: "shared", launch }] } });
    await client.request("thread/list", {});
    child.emit("exit", null, "SIGTERM");
    await client.dispose();
    await delay(325);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("waits for the old proxy to exit before replaying a draining request", async () => {
    const old = fakeProcess(4921);
    const replacement = fakeProcess(4922);
    old.kill = (signal = "SIGTERM") => {
      old.killSignals.push(signal);
      old.killed = true;
      return true;
    };
    handleWebSocketJsonRpc(old, { errors: { "thread/start": "Server is draining; retry after reconnecting" } });
    handleWebSocketJsonRpc(replacement, { responses: { "thread/start": { id: "new" } } });
    const launch = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(replacement);
    const client = new CodexAppServerClient({ launcher: { attempts: () => [{ mode: "shared", launch }] } });
    const request = client.request("thread/start", {});
    void request.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(old.killSignals).toEqual(["SIGTERM", "SIGKILL"]), { timeout: 2500 });
      expect(launch).toHaveBeenCalledTimes(1);
      old.emit("exit", null, "SIGKILL");
      await expect(request).resolves.toEqual({ id: "new" });
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      if (!old.signalCode) old.emit("exit", null, "SIGKILL");
      await client.dispose();
    }
  });

  it("reconnects once for concurrent admission rejections and resumes the same thread before replaying a turn", async () => {
    const old = fakeProcess(4001);
    const replacement = fakeProcess(4002);
    const drain = { code: -32600, message: "Draining", data: { reason: "serverShuttingDown" } };
    handleWebSocketJsonRpc(old, { errors: { "thread/start": drain, "turn/start": drain } });
    const requests: Array<{ method: string; params?: unknown }> = [];
    handleWebSocketJsonRpc(replacement, {
      responses: { "thread/start": { id: "new" }, "thread/resume": {}, "turn/start": { id: "turn" } },
      onRequest: request => requests.push(request),
    });
    const launch = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(replacement);
    const client = new CodexAppServerClient({ launcher: { attempts: () => [{ mode: "shared", launch }] } });
    try {
      const results = await Promise.all([
        client.request("thread/start", {}),
        client.request("turn/start", { threadId: "old", input: [] }, undefined, { threadId: "old", excludeTurns: true }),
      ]);
      expect(results).toEqual([{ id: "new" }, { id: "turn" }]);
      expect(launch).toHaveBeenCalledTimes(2);
      expect(old.killSignals).toEqual(["SIGTERM"]);
      expect(replacement.killSignals).toEqual([]);
      expect(requests.filter(request => request.method === "thread/resume")).toEqual([
        expect.objectContaining({ params: { threadId: "old", excludeTurns: true } }),
      ]);
      expect(requests.findIndex(request => request.method === "thread/resume"))
        .toBeLessThan(requests.findIndex(request => request.method === "turn/start"));
    } finally {
      await client.dispose();
    }
  });

  it("keeps a draining connection while it is still delivering another turn", async () => {
    const child = fakeProcess();
    handleJsonRpc(child, { errors: { "thread/resume": "Server is draining; retry after reconnecting" } });
    const launch = vi.fn().mockResolvedValue(child);
    const client = new CodexAppServerClient({
      launcher: { attempts: () => [{ mode: "standalone", launch }] },
      hasActiveTurns: () => true,
    });
    try {
      await expect(client.request("thread/resume", {})).rejects.toThrow("Server is draining");
      expect(launch).toHaveBeenCalledTimes(1);
      expect(child.killSignals).toEqual([]);
    } finally {
      await client.dispose();
    }
  });

  it("does not replay a turn whose admission timed out", async () => {
    const child = fakeProcess();
    handleJsonRpc(child);
    const launch = vi.fn().mockResolvedValue(child);
    const client = new CodexAppServerClient({
      launcher: { attempts: () => [{ mode: "standalone", launch }] },
    });
    try {
      await expect(client.request("turn/start", { threadId: "old" }, 25, { threadId: "old", excludeTurns: true }))
        .rejects.toThrow("timed out");
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      await client.dispose();
    }
  });

  it("handles fragmented JSON lines and correlates requests", async () => {
    const child = fakeProcess();
    let input = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      input += chunk;
      let newline = input.indexOf("\n");
      while (newline >= 0) {
        const request = JSON.parse(input.slice(0, newline)) as { id?: number; method: string };
        input = input.slice(newline + 1);
        if (request.method === "initialize") {
          child.stdout.write(`{"id":${request.id},"res`);
          child.stdout.write('ult":{}}\n');
        } else if (request.method === "thread/list") {
          child.stdout.write(`${JSON.stringify({ id: request.id, result: { data: ["ok"], nextCursor: null } })}\n`);
        }
        newline = input.indexOf("\n");
      }
    });
    const client = new CodexAppServerClient({
      launcher: launcherFor(child),
      requestTimeoutMs: 1000,
    });

    await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["ok"], nextCursor: null });
    expect(client.pid).toBe(4242);
    expect(client.mode).toBe("standalone");
    await client.dispose();
    expect(client.mode).toBeNull();
  });

  it("normalizes wildcard NO_PROXY rules for the Rust Codex process", () => {
    const environment = normalizeCodexEnvironment({
      HTTP_PROXY: "http://127.0.0.1:7897",
      NO_PROXY: "localhost,*.gptdy.17usoft.com,*17usoft.com:8443",
      no_proxy: "*.example.com",
    });

    expect(environment.NO_PROXY).toContain(".gptdy.17usoft.com");
    expect(environment.NO_PROXY).toContain("gptdy.17usoft.com");
    expect(environment.NO_PROXY).toContain("17usoft.com:8443");
    expect(environment.NO_PROXY).toContain(".17usoft.com:8443");
    expect(environment.no_proxy).toBe(environment.NO_PROXY);
    expect(environment.no_proxy).toContain(".example.com");
    expect(environment.no_proxy).toContain("example.com");
  });

  it("delivers notifications and rejects pending calls after exit", async () => {
    const child = fakeProcess();
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      const request = JSON.parse(chunk.trim()) as { id?: number; method: string };
      if (request.method === "initialize") {
        child.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
      }
    });
    const client = new CodexAppServerClient({
      launcher: launcherFor(child),
      requestTimeoutMs: 1000,
    });
    const notifications: string[] = [];
    client.onNotification((message) => notifications.push(message.method));
    const pending = client.request("thread/read", {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    child.stdout.write('{"method":"turn/started","params":{}}\n');
    child.emit("exit", 1, null);

    await expect(pending).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(notifications).toEqual(["turn/started"]);
    expect(client.mode).toBeNull();
  });

  it.each(["unavailable", "handshake failure"])("starts shared when Desktop is %s", async (desktopFailure) => {
    const daemon = fakeProcess(1001);
    const proxy = fakeProcess(1002);
    handleWebSocketJsonRpc(proxy, {
      responses: { "thread/list": { data: ["shared"], nextCursor: null } },
    });
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }> = [];
    const spawnProcess = vi.fn((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; cwd?: string }) => {
      calls.push({ args: [...args], env: options.env, cwd: options.cwd });
      if (args.join(" ") === "app-server daemon start") {
        queueMicrotask(() => daemon.emit("exit", 0, null));
        return daemon;
      }
      return proxy;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => desktopFailure === "unavailable" ? null : {
        webSocketUrl: "ws+unix://localhost/nonexistent-agentroam-desktop.sock:/rpc",
      },
      environment: { NO_PROXY: "*.gptdy.17usoft.com" },
      requestTimeoutMs: 1000,
    });

    await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["shared"], nextCursor: null });
    expect(calls.map(({ args }) => args)).toEqual([
      ["app-server", "daemon", "start"],
      ["app-server", "proxy"],
    ]);
    expect(calls[0]?.env?.NO_PROXY).toContain(".gptdy.17usoft.com");
    expect(calls[0]?.cwd).toBe(homedir());
    expect(calls[1]?.cwd).toBe(homedir());
    expect(client.pid).toBe(1002);
    expect(client.mode).toBe("shared");

    await client.dispose();
    expect(client.mode).toBeNull();
    expect(proxy.killSignals).toEqual(["SIGTERM"]);
    expect(calls).toHaveLength(2);
  });

  it("rejects a shared daemon whose initialize works but deleted cwd breaks configuration", async () => {
    const daemon = fakeProcess(1901), proxy = fakeProcess(1902), standalone = fakeProcess(1903);
    handleWebSocketJsonRpc(proxy, { errors: { "config/read": "No such file or directory (os error 2)" } });
    handleJsonRpc(standalone, { responses: { "thread/list": { data: ["standalone"], nextCursor: null } } });
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      if (args.join(" ") === "app-server daemon start") { queueMicrotask(() => daemon.emit("exit", 0, null)); return daemon; }
      return args.join(" ") === "app-server proxy" ? proxy : standalone;
    });
    const client = new CodexAppServerClient({ spawnProcess: spawnProcess as never, resolveDesktopEndpoint: async () => null, requestTimeoutMs: 1000 });
    try {
      await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["standalone"], nextCursor: null });
      expect(client.mode).toBe("standalone");
      expect(proxy.killSignals).toEqual(["SIGTERM"]);
      expect(spawnProcess.mock.calls.map(([, args]) => args)).toEqual([
        ["app-server", "daemon", "start"], ["app-server", "proxy"], ["app-server", "--stdio"],
      ]);
    } finally { await client.dispose(); }
  });

  it("falls back to standalone when daemon startup is unsupported", async () => {
    const daemon = fakeProcess(2001);
    const standalone = fakeProcess(2002);
    handleJsonRpc(standalone, {
      responses: { "thread/list": { data: ["standalone"], nextCursor: null } },
    });
    const calls: string[][] = [];
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args.join(" ") === "app-server daemon start") {
        queueMicrotask(() => {
          daemon.stderr.write("unknown subcommand 'daemon'");
          daemon.emit("exit", 2, null);
        });
        return daemon;
      }
      return standalone;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => null,
      requestTimeoutMs: 1000,
    });
    const onExit = vi.fn();
    client.onExit(onExit);

    await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["standalone"], nextCursor: null });
    expect(calls).toEqual([
      ["app-server", "daemon", "start"],
      ["app-server", "--stdio"],
    ]);
    expect(client.mode).toBe("standalone");
    expect(onExit).not.toHaveBeenCalled();
    await client.dispose();
  });

  it("falls back to standalone when daemon startup times out", async () => {
    const daemon = fakeProcess(3001);
    const standalone = fakeProcess(3002);
    handleJsonRpc(standalone, {
      responses: { "thread/list": { data: ["timeout-fallback"], nextCursor: null } },
    });
    const calls: string[][] = [];
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      calls.push([...args]);
      return args.join(" ") === "app-server daemon start" ? daemon : standalone;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => null,
      requestTimeoutMs: 1000,
      startupTimeoutMs: 5,
    });

    await expect(client.request("thread/list", {})).resolves.toEqual({
      data: ["timeout-fallback"],
      nextCursor: null,
    });
    expect(daemon.killSignals).toEqual(["SIGTERM"]);
    expect(calls).toEqual([
      ["app-server", "daemon", "start"],
      ["app-server", "--stdio"],
    ]);
    await client.dispose();
  });

  it("falls back when the proxy exits before the client can attach", async () => {
    const daemon = fakeProcess(3501);
    const proxy = fakeProcess(3502);
    const standalone = fakeProcess(3503);
    handleJsonRpc(standalone, {
      responses: { "thread/list": { data: ["early-exit-fallback"], nextCursor: null } },
    });
    const calls: string[][] = [];
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      calls.push([...args]);
      const command = args.join(" ");
      if (command === "app-server daemon start") {
        queueMicrotask(() => daemon.emit("exit", 0, null));
        return daemon;
      }
      if (command === "app-server proxy") {
        queueMicrotask(() => proxy.emit("exit", 7, null));
        return proxy;
      }
      return standalone;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => null,
      requestTimeoutMs: 1000,
    });

    await expect(client.request("thread/list", {})).resolves.toEqual({
      data: ["early-exit-fallback"],
      nextCursor: null,
    });
    expect(calls).toEqual([
      ["app-server", "daemon", "start"],
      ["app-server", "proxy"],
      ["app-server", "--stdio"],
    ]);
    await client.dispose();
  });

  it("falls back when the proxy WebSocket handshake times out", async () => {
    const daemon = fakeProcess(3601);
    const proxy = fakeProcess(3602);
    const standalone = fakeProcess(3603);
    handleJsonRpc(standalone, {
      responses: { "thread/list": { data: ["handshake-fallback"], nextCursor: null } },
    });
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      const command = args.join(" ");
      if (command === "app-server daemon start") {
        queueMicrotask(() => daemon.emit("exit", 0, null));
        return daemon;
      }
      return command === "app-server proxy" ? proxy : standalone;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => null,
      requestTimeoutMs: 1000,
      startupTimeoutMs: 5,
    });

    await expect(client.request("thread/list", {})).resolves.toEqual({
      data: ["handshake-fallback"],
      nextCursor: null,
    });
    expect(proxy.killSignals).toEqual(["SIGTERM"]);
    await client.dispose();
  });

  it("cleans up a proxy that fails initialization before falling back", async () => {
    const daemon = fakeProcess(4001);
    const proxy = fakeProcess(4002);
    const standalone = fakeProcess(4003);
    handleWebSocketJsonRpc(proxy, { initializeError: "proxy initialization failed" });
    handleJsonRpc(standalone, {
      responses: { "thread/list": { data: ["fallback"], nextCursor: null } },
    });
    const calls: string[][] = [];
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      calls.push([...args]);
      const command = args.join(" ");
      if (command === "app-server daemon start") {
        queueMicrotask(() => daemon.emit("exit", 0, null));
        return daemon;
      }
      if (command === "app-server proxy") return proxy;
      return standalone;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => null,
      requestTimeoutMs: 1000,
    });
    const onExit = vi.fn();
    client.onExit(onExit);

    await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["fallback"], nextCursor: null });
    expect(calls).toEqual([
      ["app-server", "daemon", "start"],
      ["app-server", "proxy"],
      ["app-server", "--stdio"],
    ]);
    expect(proxy.killSignals).toEqual(["SIGTERM"]);
    expect(onExit).not.toHaveBeenCalled();
    await client.dispose();
  });

  it("probes shared mode again after the failed startup cooldown expires", async () => {
    let now = 0;
    const firstDaemon = fakeProcess(5001);
    const standalone = fakeProcess(5002);
    const secondDaemon = fakeProcess(5003);
    const proxy = fakeProcess(5004);
    handleJsonRpc(standalone, {
      responses: { "thread/list": { data: ["standalone"], nextCursor: null } },
    });
    handleWebSocketJsonRpc(proxy);
    const children = [firstDaemon, standalone, secondDaemon, proxy];
    const calls: string[][] = [];
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      calls.push([...args]);
      const child = children.shift();
      if (!child) throw new Error("Unexpected spawn");
      if (child === firstDaemon) queueMicrotask(() => child.emit("exit", 2, null));
      if (child === secondDaemon) queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => null,
      requestTimeoutMs: 1000,
      now: () => now,
    });

    await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["standalone"], nextCursor: null });
    expect(client.mode).toBe("standalone");
    now = 5 * 60_000;
    await client.restart();

    expect(calls).toEqual([
      ["app-server", "daemon", "start"],
      ["app-server", "--stdio"],
      ["app-server", "daemon", "start"],
      ["app-server", "proxy"],
    ]);
    expect(client.pid).toBe(5004);
    expect(client.mode).toBe("shared");
    await client.dispose();
  });

  it("skips failed startup paths across repeated discovery restarts", async () => {
    const desktop = vi.fn().mockRejectedValue(new Error("Desktop endpoint unavailable"));
    const shared = vi.fn().mockRejectedValue(new Error("daemon start timed out"));
    const standalone = vi.fn(async () => {
      const child = fakeProcess();
      handleJsonRpc(child, { responses: { "thread/list": { data: ["available"] } } });
      return child as never;
    });
    const client = new CodexAppServerClient({ launcher: { attempts: () => [
      { mode: "desktop", launch: desktop },
      { mode: "shared", launch: shared },
      { mode: "standalone", launch: standalone },
    ] } });
    try {
      await client.request("thread/list", {});
      for (let refresh = 0; refresh < 2; refresh += 1) {
        await client.restart();
        await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["available"] });
      }
      expect(desktop).toHaveBeenCalledTimes(1);
      expect(shared).toHaveBeenCalledTimes(1);
      expect(standalone).toHaveBeenCalledTimes(3);
    } finally {
      await client.dispose();
    }
  });

  it("tries a cooling transport immediately if the working fallback stops starting", async () => {
    const standaloneChild = fakeProcess(5101);
    const sharedChild = fakeProcess(5102);
    handleJsonRpc(standaloneChild, { responses: { "thread/list": { data: ["standalone"] } } });
    handleWebSocketJsonRpc(sharedChild, { responses: { "thread/list": { data: ["recovered"] } } });
    const shared = vi.fn().mockRejectedValueOnce(new Error("daemon unavailable")).mockResolvedValue(sharedChild);
    const standalone = vi.fn().mockResolvedValueOnce(standaloneChild).mockRejectedValueOnce(new Error("spawn failed"));
    const client = new CodexAppServerClient({ launcher: { attempts: () => [
      { mode: "shared", launch: shared as never },
      { mode: "standalone", launch: standalone as never },
    ] } });
    try {
      await client.request("thread/list", {});
      await client.restart();
      await expect(client.request("thread/list", {})).resolves.toEqual({ data: ["recovered"] });
      expect(shared).toHaveBeenCalledTimes(2);
      expect(standalone).toHaveBeenCalledTimes(2);
      expect(client.mode).toBe("shared");
    } finally {
      await client.dispose();
    }
  });

  it("rejects when both shared and standalone startup fail", async () => {
    const daemon = fakeProcess(6001);
    const standalone = fakeProcess(6002);
    standalone.pid = undefined;
    const spawnProcess = vi.fn((_command: string, args: readonly string[]) => {
      if (args.join(" ") === "app-server daemon start") {
        queueMicrotask(() => daemon.emit("exit", 2, null));
        return daemon;
      }
      queueMicrotask(() => standalone.emit("error", new Error("standalone spawn failed")));
      return standalone;
    });
    const client = new CodexAppServerClient({
      spawnProcess: spawnProcess as never,
      resolveDesktopEndpoint: async () => null,
      requestTimeoutMs: 1000,
    });
    const onExit = vi.fn();
    client.onExit(onExit);

    await expect(client.request("thread/list", {})).rejects.toMatchObject({
      code: "RUNTIME_UNAVAILABLE",
      message: "standalone spawn failed",
    });
    expect(onExit).not.toHaveBeenCalled();
    await client.dispose();
  });

  it("cleans up an owned child returned after startup was cancelled", async () => {
    const child = fakeProcess(7001);
    let release!: (child: FakeProcess) => void;
    const launch = vi.fn(() => new Promise<FakeProcess>((resolve) => { release = resolve; }));
    const fallback = vi.fn();
    const client = new CodexAppServerClient({ launcher: {
      attempts: () => [
        { mode: "shared", launch: launch as never },
        { mode: "standalone", launch: fallback },
      ],
    } });
    const request = client.request("thread/list", {});
    const rejected = expect(request).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await client.dispose();
    release(child);
    await rejected;
    expect(child.killSignals).toEqual(["SIGTERM"]);
    expect(fallback).not.toHaveBeenCalled();
    expect(client.mode).toBeNull();
  });
});
