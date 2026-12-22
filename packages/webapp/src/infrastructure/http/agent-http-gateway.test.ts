import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentHttpGateway } from "@agent/shared/http/agent-gateway";
import { HttpClient } from "@agent/shared/http/client";

class FailedEventSource {
  static readonly CLOSED = 2;
  readonly readyState = FailedEventSource.CLOSED;
  onopen: (() => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(_url: string) {
    queueMicrotask(() => this.onerror?.(new Event("error")));
  }

  close(): void {}
}

class ObservableEventSource {
  static readonly CLOSED = 2;
  static instances: ObservableEventSource[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly close = vi.fn();

  constructor(readonly url: string) {
    ObservableEventSource.instances.push(this);
  }
}

function emit(source: ObservableEventSource, event: Record<string, unknown>): void {
  source.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
}

describe("AgentHttpGateway", () => {
  it("loads a worktree branch once for concurrent headers and supports explicit refresh", async () => {
    let branch = "feature/web";
    const transport = vi.fn(async (_url: RequestInfo | URL) => new Response(JSON.stringify({ branch })));
    const gateway = new AgentHttpGateway(new HttpClient(transport), {} as never);
    const path = "/workspace with spaces/工作树";
    const pending = gateway.getWorkspaceGitHead(path);
    expect(gateway.getWorkspaceGitHead(path)).toBe(pending);
    await expect(pending).resolves.toEqual({ branch: "feature/web" });
    expect(transport).toHaveBeenCalledOnce();
    const url = new URL(String(transport.mock.calls[0][0]), "http://localhost");
    expect(url.pathname).toBe("/api/workspace-changes/head");
    expect(url.searchParams.get("path")).toBe(path);
    branch = "feature/next";
    await expect(gateway.getWorkspaceGitHead(path)).resolves.toEqual({ branch: "feature/web" });
    await expect(gateway.getWorkspaceGitHead(path, true)).resolves.toEqual({ branch: "feature/next" });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("releases a session request when navigation is cancelled", async () => {
    const selected = new AbortController();
    let signal: AbortSignal | undefined;
    const transport = vi.fn(async (_url, options) => {
      signal = options.signal;
      return new Promise<Response>(() => {});
    });
    const gateway = new AgentHttpGateway(new HttpClient(transport as typeof fetch), {} as never);
    const pending = gateway.getSession("runtime:zcode:previous", { limit: 1 }, { signal: selected.signal }).catch(error => error);
    selected.abort();
    expect(await pending).toMatchObject({ name: "AbortError" });
    expect(signal?.aborted).toBe(true);
  });

  it.each(["customer-agent", "codex", "claude-code", "opencode", "deepseek-harness", "qoder", "zcode", "workbuddy", "copilot"])(
    "publishes a creation receipt immediately for %s", async agentType => {
      const session = { id: `${agentType}:created`, agentType, title: "New task", updated: "2026-11-17", status: "idle", cwd: "/repo", canResume: true };
      const gateway = new AgentHttpGateway(new HttpClient(async () => new Response(JSON.stringify(session))), {} as never);
      const events: unknown[] = [];
      gateway.onEvent(event => events.push(event));
      expect(await gateway.createSession("New task", undefined, agentType, "/repo")).toEqual(session);
      expect(events).toContainEqual(expect.objectContaining({ type: "session_summary", _sid: session.id, session: expect.objectContaining({ id: session.id, agentType, status: "idle" }) }));
    },
  );

  it("ends an unconfirmed send even when the confirmation request also hangs", async () => {
    vi.useFakeTimers();
    const transport = vi.fn(() => new Promise<Response>(() => {}));
    const gateway = new AgentHttpGateway(new HttpClient(transport), {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent(event => events.push(event as Record<string, unknown>));
    const run = gateway.run("user command", "runtime:codex:unreachable-confirmation");
    await vi.advanceTimersByTimeAsync(12_000);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(48_000);
    await run;
    expect(events).toEqual([expect.objectContaining({ type: "run_unconfirmed" })]);
    expect(transport.mock.calls.filter(([url]) => url === "/api/agent/run")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])("recovers a hung admission only when a new run is confirmed (accepted=%s)", async accepted => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const transport = vi.fn(async (url: string) => {
      if (url === "/api/agent/run") return new Promise<Response>(() => {});
      return new Response(JSON.stringify({
        status: accepted ? "running" : "idle", snapshotRunId: accepted ? "run-accepted" : null,
        snapshotRevision: 1, messages: [], events: [], history: { delivery: "core" },
      }));
    });
    const gateway = new AgentHttpGateway(new HttpClient(transport as typeof fetch), {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent(event => events.push(event as Record<string, unknown>));
    const run = gateway.run("user command", "runtime:codex:hung-admission");
    await vi.advanceTimersByTimeAsync(8_000);
    if (accepted) {
      expect(events).toContainEqual(expect.objectContaining({ type: "run_admitted", _nativeRunId: "run-accepted" }));
      emit(ObservableEventSource.instances[0], { type: "done", _nativeRunId: "run-accepted", _nativeSequence: 2 });
    } else {
      expect(events).toEqual([]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(events).toEqual([expect.objectContaining({ type: "run_unconfirmed" })]);
      expect(ObservableEventSource.instances).toHaveLength(0);
    }
    await run;
    expect(transport.mock.calls.filter(([url]) => url === "/api/agent/run")).toHaveLength(1);
    expect(transport.mock.calls.some(([url]) => url.includes("view=core"))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["running", "idle"])("recovers a delayed %s run after timeout and stale core history", async status => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    let reads = 0;
    const transport = vi.fn(async (url: string) => {
      if (url === "/api/agent/run") return new Promise<Response>(() => {});
      reads++;
      if (reads === 2 || reads === 3) return new Promise<Response>(() => {});
      return Response.json({
        history: { delivery: "core" }, snapshotRevision: 12, messages: [],
        snapshotRunId: reads < 5 ? "previous" : "new", status: reads < 5 ? "idle" : status,
      });
    });
    const gateway = new AgentHttpGateway(new HttpClient(transport as typeof fetch), {} as never);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    const id = "runtime:codex:slow";
    await gateway.getSession(id, { view: "core" });
    const run = gateway.run("once", id);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(events).toEqual([expect.objectContaining({ type: "run_admitted", _nativeRunId: "new" })]);
    expect(transport.mock.calls.filter(([url]) => url === "/api/agent/run")).toHaveLength(1);
    emit(ObservableEventSource.instances[0], { type: "done", _nativeRunId: "new", _nativeSequence: 12 });
    await run;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not claim an existing active snapshot or another client's run after losing the POST", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const old = { snapshotRunId: "previous", status: "idle", history: { delivery: "core" }, snapshotRevision: 8 };
    const http = {
      post: vi.fn().mockRejectedValue(new TypeError("Load failed")),
      get: vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce({ ...old, status: "running" })
        .mockResolvedValue({ status: "running", occupancy: "owned-externally", snapshotRunId: "foreign" }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    const id = "runtime:codex:stale";
    await gateway.getSession(id, { view: "core" });
    const run = gateway.run("repeat", id);
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    expect(events).toEqual([expect.objectContaining({ type: "run_unconfirmed" })]);
    expect(http.post).toHaveBeenCalledOnce();
    expect(ObservableEventSource.instances).toHaveLength(0);
  });

  it("rechecks a desktop IPC timeout but reports an explicit rejection immediately", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      post: vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'service:request': TimeoutError: The operation was aborted due to timeout"))
        .mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "DENIED" })),
      get: vi.fn().mockResolvedValue({ status: "running", snapshotRunId: "new" }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    const run = gateway.run("once", "runtime:codex:ipc");
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    emit(ObservableEventSource.instances[0], { type: "done", _nativeRunId: "new", _nativeSequence: 1 });
    await run;
    await gateway.run("next", "runtime:codex:ipc");
    expect(events).toContainEqual(expect.objectContaining({ type: "run_admitted", _nativeRunId: "new" }));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "DENIED" });
    expect(http.get).toHaveBeenCalledOnce();
  });

  it("connects message media requests to the shell and rejects unrelated file operations", async () => {
    const bridge = { request: vi.fn().mockResolvedValue({ ticketId: "preview", url: "/api/preview" }) };
    const gateway = new AgentHttpGateway({} as never, {} as never, bridge);
    await expect(gateway.fileWorkspaceRequest("fs:preview-open", { path: "/tmp/clip.mp4" })).resolves.toMatchObject({ ticketId: "preview" });
    expect(bridge.request).toHaveBeenCalledWith("fs:preview-open", { path: "/tmp/clip.mp4" });
    await gateway.fileWorkspaceRequest("fs:preview-close", { ticketId: "preview" });
    expect(bridge.request).toHaveBeenCalledWith("fs:preview-close", { ticketId: "preview" });
    await expect(gateway.fileWorkspaceRequest("fs:write")).rejects.toThrow("仅支持媒体预览");
    expect(bridge.request).toHaveBeenCalledTimes(2);
  });

  it.each(["/tmp", "/private/tmp"])("opens the published copy of a missing or restricted image from %s", async prefix => {
    const denied = Object.assign(new Error("路径不在允许范围内"), { code: "PATH_OUTSIDE_ROOT" });
    const ticket = { ticketId: "copy", url: "/api/preview/copy" };
    const bridge = { request: vi.fn().mockRejectedValueOnce(denied).mockResolvedValueOnce(ticket) };
    const gateway = new AgentHttpGateway({} as never, {} as never, bridge);
    await expect(gateway.fileWorkspaceRequest("fs:preview-open", { path: prefix + "/job/login.jpg" })).resolves.toBe(ticket);
    expect(bridge.request).toHaveBeenLastCalledWith("fs:preview-open", { path: "~/.agentroam/artifacts/tmp/job/login.jpg" });
  });

  it("keeps the original reason when the image was never published", async () => {
    const missing = Object.assign(new Error("找不到文件"), { code: "PATH_NOT_FOUND" });
    const bridge = { request: vi.fn().mockRejectedValueOnce(missing).mockRejectedValueOnce({ code: "PATH_NOT_FOUND" }) };
    const gateway = new AgentHttpGateway({} as never, {} as never, bridge);
    await expect(gateway.fileWorkspaceRequest("fs:preview-open", { path: "/tmp/job/gone.png" })).rejects.toBe(missing);
    expect(bridge.request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["/tmp/job/note.txt", "PATH_OUTSIDE_ROOT"],
    ["/tmp/../elsewhere/photo.jpg", "PATH_OUTSIDE_ROOT"],
    ["/work/photo.png", "PATH_OUTSIDE_ROOT"],
    ["/tmp/job/photo.png", "WEB_SHELL_TIMEOUT"],
  ])("preserves the failure for %s with %s", async (path, code) => {
    const error = Object.assign(new Error(code), { code });
    const bridge = { request: vi.fn().mockRejectedValue(error) };
    const gateway = new AgentHttpGateway({} as never, {} as never, bridge);
    await expect(gateway.fileWorkspaceRequest("fs:preview-open", { path })).rejects.toBe(error);
    expect(bridge.request).toHaveBeenCalledTimes(1);
  });

  const originalEventSource = globalThis.EventSource;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.EventSource = originalEventSource;
    ObservableEventSource.instances = [];
  });

  it("stops only the requested native session and keeps another run streaming", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const a = "runtime:zcode:c2Vzc19h";
    const b = "runtime:zcode:c2Vzc19i";
    const http = { post: vi.fn(async (path: string, body: { sessionId: string }) =>
      path === "/api/agent/run" ? { runId: `run-${body.sessionId}` } : {}) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    let bSettled = false;
    const first = gateway.run("first", a);
    const second = gateway.run("second", b).then(() => { bSettled = true; });
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(2));
    const [aStream, bStream] = ObservableEventSource.instances;

    await gateway.abort(a, "keyboard");
    await first;
    expect(http.post).toHaveBeenLastCalledWith("/api/agent/abort", {
      sessionId: a, expectedRunId: `run-${a}`, trigger: "keyboard",
    });
    expect(aStream.close).toHaveBeenCalledTimes(1);
    expect(bStream.close).not.toHaveBeenCalled();
    expect(bSettled).toBe(false);
    emit(bStream, { type: "done", finalText: "completed", _nativeRunId: `run-${b}`, _nativeSequence: 1 });
    await second;
    expect(bSettled).toBe(true);
  });

  it("preserves the active stream when stopping is rejected", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const id = "runtime:zcode:c2Vzc19h";
    const http = { post: vi.fn(async (path: string) => {
      if (path === "/api/agent/abort") throw new Error("stop rejected");
      return { runId: "run-active" };
    }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    let settled = false;
    const run = gateway.run("keep working", id).then(() => { settled = true; });
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    const source = ObservableEventSource.instances[0];
    await expect(gateway.abort(id)).rejects.toThrow("stop rejected");
    expect(source.close).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    emit(source, { type: "done", finalText: "completed", _nativeRunId: "run-active", _nativeSequence: 1 });
    await run;
  });

  it("stops a snapshot-observed native run without a stream cursor", async () => {
    const id = "runtime:codex:snapshot-observed";
    const http = { post: vi.fn().mockResolvedValue({}) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await gateway.abort(id, "button", "run-from-snapshot");

    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post).toHaveBeenCalledWith("/api/agent/abort", {
      sessionId: id, expectedRunId: "run-from-snapshot", trigger: "button",
    });
    expect(ObservableEventSource.instances).toHaveLength(0);
  });

  it("prefers the observed run identity without settling a different remembered run", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const id = "runtime:zcode:stale-cursor";
    const http = { post: vi.fn(async (path: string) => path === "/api/agent/run" ? { runId: "remembered-run" } : {}) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    let settled = false;
    const run = gateway.run("remembered", id).then(() => { settled = true; });
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    const source = ObservableEventSource.instances[0];

    await gateway.abort(id, "keyboard", "observed-run");

    expect(http.post).toHaveBeenLastCalledWith("/api/agent/abort", {
      sessionId: id, expectedRunId: "observed-run", trigger: "keyboard",
    });
    expect(source.close).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    emit(source, { type: "done", finalText: "completed", _nativeRunId: "remembered-run", _nativeSequence: 1 });
    await run;
  });

  it("keeps a pending admission when stopping a snapshot run without a cursor", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const id = "runtime:codex:pending-admission";
    let admit!: (result: { runId: string }) => void;
    const http = { post: vi.fn((path: string) => path === "/api/agent/run"
      ? new Promise(resolve => { admit = resolve; }) : Promise.resolve({})) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    let settled = false;
    const run = gateway.run("new turn", id).then(() => { settled = true; });
    await vi.waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));

    await gateway.abort(id, "button", "previous-snapshot-run");

    expect(http.post).toHaveBeenLastCalledWith("/api/agent/abort", {
      sessionId: id, expectedRunId: "previous-snapshot-run", trigger: "button",
    });
    expect(settled).toBe(false);
    admit({ runId: "newly-admitted-run" });
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    const source = ObservableEventSource.instances[0];
    expect(source.close).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    emit(source, { type: "done", finalText: "completed", _nativeRunId: "newly-admitted-run", _nativeSequence: 1 });
    await run;
  });

  it.each([false, true])("does not close a newer turn when the old stop acknowledgement arrives late (snapshot ID: %s)", async fromSnapshot => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const id = "runtime:zcode:c2Vzc19h";
    let acknowledgeStop!: (result: unknown) => void;
    let runNumber = 0;
    const http = { post: vi.fn((path: string) => path === "/api/agent/abort"
      ? new Promise(resolve => { acknowledgeStop = resolve; })
      : Promise.resolve({ runId: `run-${++runNumber}` })) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const first = gateway.run("first", id);
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    const stopping = gateway.abort(id, undefined, fromSnapshot ? "run-1" : undefined);
    expect(http.post).toHaveBeenLastCalledWith("/api/agent/abort", { sessionId: id, expectedRunId: "run-1" });
    emit(ObservableEventSource.instances[0], { type: "done", finalText: "first", _nativeRunId: "run-1", _nativeSequence: 1 });
    await first;
    const second = gateway.run("second", id);
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(2));
    const nextStream = ObservableEventSource.instances[1];
    acknowledgeStop({});
    await stopping;
    expect(nextStream.close).not.toHaveBeenCalled();
    emit(nextStream, { type: "done", finalText: "second", _nativeRunId: "run-2", _nativeSequence: 1 });
    await second;
  });

  it("sends collaboration commands through the authenticated HTTP port without opening agent streams", async () => {
    const http = { post: vi.fn().mockResolvedValue([{id: "group"}]) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    expect(await gateway.collaboration({action: "groups"})).toEqual([{id: "group"}]);
    expect(http.post).toHaveBeenCalledWith("/api/collaboration", {action: "groups"}, undefined);
  });

  it("frames streamed Codex commentary and flushes it before the next tool event", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:c291cmNl";
    const http = {
      get: vi.fn().mockResolvedValue({
        agentType: "codex",
        status: "running",
        snapshotRevision: 0,
        snapshotRunId: "run-current",
        messages: [],
        events: [],
        history: { delivery: "core", revision: "rev-1" },
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    await gateway.getSession(sessionId, { view: "core", limit: 1 });
    const source = ObservableEventSource.instances[0];
    for (const [sequence, text] of [[1, "查"], [2, "询"], [3, "文件"]] as const) {
      source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
        type: "text_chunk",
        text,
        messagePhase: "commentary",
        turnId: "turn-1",
        itemId: "message-1",
        _nativeRunId: "run-current",
        _nativeSequence: sequence,
      }) }));
    }

    expect(events.filter((event) => event.type === "text_chunk")).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(events.filter((event) => event.type === "text_chunk")).toEqual([expect.objectContaining({
      text: "查询文件",
      _nativeSequence: 3,
    })]);

    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "text_chunk",
      text: "准备写入",
      messagePhase: "commentary",
      turnId: "turn-1",
      itemId: "message-2",
      _nativeRunId: "run-current",
      _nativeSequence: 4,
    }) }));
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "tool_call",
      toolCall: { id: "call-1", name: "write_file", arguments: { file_path: "a.ts" } },
      turnId: "turn-1",
      _nativeRunId: "run-current",
      _nativeSequence: 5,
    }) }));

    expect(events.slice(-2).map((event) => [event.type, event.text])).toEqual([
      ["text_chunk", "准备写入"],
      ["tool_call", undefined],
    ]);
  });

  it("recovers an admitted CA turn when the event stream cannot open", async () => {
    globalThis.EventSource = FailedEventSource as unknown as typeof EventSource;
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-1" }),
      get: vi.fn().mockResolvedValue({ status: "completed", metadata: { lastRunResult: { runId: "run-1" } } }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));

    await expect(gateway.run("hello", "session-1")).resolves.toEqual([]);
    expect(http.post).toHaveBeenCalledOnce();
    expect(events).toEqual([
      expect.objectContaining({ type: "run_admitted", _nativeRunId: "run-1" }),
      expect.objectContaining({ type: "done", _ordinaryRecoveredFromSnapshot: true }),
    ]);
  });

  it("recovers a completed ordinary run when SSE never delivers its terminal event", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-1" }),
      get: vi.fn().mockResolvedValue({
        status: "completed",
        messages: [
          { role: "user", content: "你是" },
          { role: "assistant", content: "我是 AI 助手" },
        ],
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    const run = gateway.run("你是", "ca-session-1");
    await vi.advanceTimersByTimeAsync(0);
    const source = ObservableEventSource.instances[0];
    await vi.advanceTimersByTimeAsync(1_000);
    await run;

    expect(events.filter((event) => event.type === "text_chunk")).toEqual([]);
    expect(events).toContainEqual({ type: "done", finalText: "", _ordinaryRecoveredFromSnapshot: true, _sid: "ca-session-1" });
    expect(source.close).toHaveBeenCalledOnce();
  });

  it("refreshes the saved reply once if an ordinary SSE stream closes after partial text", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-1" }),
      get: vi.fn().mockResolvedValueOnce({
        status: "active",
        activeRun: { running: true, eventId: 3 },
        messages: [{ role: "user", content: "你是" }, { role: "assistant", content: "我是 " }],
      }).mockResolvedValue({
        status: "completed",
        messages: [
          { role: "user", content: "你是" },
          { role: "assistant", content: "我是 AI 助手" },
        ],
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    const run = gateway.run("你是", "ca-session-1");
    await vi.advanceTimersByTimeAsync(0);
    const source = ObservableEventSource.instances[0];
    await vi.advanceTimersByTimeAsync(0);
    emit(source, { type: "text_chunk", text: "我是 " });
    source.readyState = ObservableEventSource.CLOSED;
    source.onerror?.(new Event("error"));
    await vi.advanceTimersByTimeAsync(0);
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(ObservableEventSource.instances).toEqual([source]);
    await vi.advanceTimersByTimeAsync(1_000);
    await run;

    expect(events.filter((event) => event.type === "text_chunk").map((event) => event.text)).toEqual(["我是 "]);
    expect(events.filter((event) => event.type === "done")).toEqual([
      { type: "done", finalText: "", _ordinaryRecoveredFromSnapshot: true, _sid: "ca-session-1" },
    ]);
  });

  it("recovers the persisted server error instead of a generic missing-terminal message", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-failed" }),
      get: vi.fn().mockResolvedValue({
        status: "failed",
        messages: [{ role: "user", content: "执行" }],
        events: [{ type: "error", message: "AI Hub 返回的工具调用 JSON 格式无效" }],
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    const run = gateway.run("执行", "ca-session-failed");
    await vi.advanceTimersByTimeAsync(1_000);
    await run;

    expect(events).toContainEqual({
      type: "error",
      message: "AI Hub 返回的工具调用 JSON 格式无效",
      _ordinaryRecoveredFromSnapshot: true,
      _sid: "ca-session-failed",
    });
  });

  it("admits a native run before opening SSE and does not wait for onopen", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    let resolvePost!: (value: { runId: string; snapshotRevision: number }) => void;
    const http = {
      post: vi.fn(() => new Promise<{ runId: string; snapshotRevision: number }>((resolve) => {
        resolvePost = resolve;
      })),
    };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    const run = gateway.run("hello", "runtime:codex:c291cmNl");
    expect(http.post).toHaveBeenCalledOnce();
    expect(ObservableEventSource.instances).toHaveLength(0);

    resolvePost({ runId: "run-new", snapshotRevision: 3 });
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    const source = ObservableEventSource.instances[0];
    expect(source.url).toBe(
      "/api/agent/stream?sessionId=runtime%3Acodex%3Ac291cmNl&afterSequence=0&afterRunId=run-new",
    );

    for (let sequence = 1; sequence <= 3; sequence += 1) {
      source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
        type: "runtime_progress",
        progressId: `progress-${sequence}`,
        _nativeRunId: "run-new",
        _nativeSequence: sequence,
      }) }));
    }
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "done",
      finalText: "done",
      _nativeRunId: "run-new",
      _nativeSequence: 4,
    }) }));
    await run;

    expect(events.filter((event) => event.type === "runtime_progress")).toHaveLength(3);
    expect(events.find((event) => event.type === "run_admitted")).toEqual({
      type: "run_admitted",
      _nativeRunId: "run-new",
      _sid: "runtime:codex:c291cmNl",
    });
  });

  it("settles a native run whose terminal SSE event was lost without replaying its answer", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:missed-terminal";
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-1" }),
      get: vi.fn().mockResolvedValue({
        status: "idle", snapshotRunId: "run-1", snapshotRevision: 3,
        messages: [{ role: "assistant", content: "Final answer" }],
        events: [{ type: "done", finalText: "Final answer" }],
        history: { delivery: "core" },
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    const run = gateway.run("inspect", sessionId);
    await vi.advanceTimersByTimeAsync(0);
    const source = ObservableEventSource.instances[0];
    emit(source, { type: "text_chunk", text: "Final answer", _nativeRunId: "run-1", _nativeSequence: 2 });

    await vi.advanceTimersByTimeAsync(2_000);
    await run;

    expect(events.filter((event) => event.type === "text_chunk")).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: "done", _nativeRunId: "run-1", _nativeRecoveredFromSnapshot: true,
    }));
    expect(source.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(http.get).toHaveBeenCalledOnce();
  });

  it.each(["run-restored", null])("settles a restored native stream from idle history with snapshot run %s", async (snapshotRunId) => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:restored";
    const http = {
      get: vi.fn()
        .mockResolvedValueOnce({ status: "running", snapshotRunId: "run-restored", snapshotRevision: 1, history: { delivery: "core" } })
        .mockResolvedValue({ status: "idle", snapshotRunId, snapshotRevision: snapshotRunId ? 2 : 0, history: { delivery: "core" } }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    await gateway.getSession(sessionId, { view: "core" });
    const source = ObservableEventSource.instances[0];
    source.onopen?.();

    await vi.advanceTimersByTimeAsync(2_000);

    expect(events).toEqual([expect.objectContaining({ type: "done", _nativeRunId: "run-restored", _nativeRecoveredFromSnapshot: true })]);
    expect(source.close).toHaveBeenCalledOnce();
  });

  it("does not let an old idle request or retired stream finish a new native run", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:generation";
    let resolveOld!: (detail: Record<string, unknown>) => void;
    const http = {
      post: vi.fn().mockResolvedValueOnce({ runId: "run-old" }).mockResolvedValueOnce({ runId: "run-new" }),
      get: vi.fn(() => new Promise<Record<string, unknown>>((resolve) => { resolveOld = resolve; })),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    const first = gateway.run("first", sessionId);
    await vi.advanceTimersByTimeAsync(0);
    const oldSource = ObservableEventSource.instances[0];
    const staleDetail = gateway.getSession(sessionId, { view: "core" });
    emit(oldSource, { type: "done", _nativeRunId: "run-old", _nativeSequence: 1 });
    await first;
    const second = gateway.run("second", sessionId);
    await vi.advanceTimersByTimeAsync(0);
    const currentSource = ObservableEventSource.instances[1];
    resolveOld({ status: "idle", snapshotRunId: null, snapshotRevision: 0, history: { delivery: "core" } });
    await staleDetail;
    emit(oldSource, { type: "done", _nativeRunId: "run-old", _nativeSequence: 2 });

    expect(currentSource.close).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
    emit(currentSource, { type: "done", _nativeRunId: "run-new", _nativeSequence: 1 });
    await second;
  });

  it("does not settle native admission from an idle detail requested before the POST completed", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:admitting";
    let resolvePost!: (detail: { runId: string }) => void;
    let resolveDetail!: (detail: Record<string, unknown>) => void;
    const http = {
      post: vi.fn(() => new Promise<{ runId: string }>((resolve) => { resolvePost = resolve; })),
      get: vi.fn(() => new Promise<Record<string, unknown>>((resolve) => { resolveDetail = resolve; })),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    const run = gateway.run("start", sessionId);
    const detail = gateway.getSession(sessionId, { view: "core" });
    resolvePost({ runId: "run-new" });
    await vi.advanceTimersByTimeAsync(0);
    resolveDetail({ status: "idle", snapshotRunId: null, snapshotRevision: 0 });
    await detail;

    expect(events.some((event) => event.type === "done")).toBe(false);
    const source = ObservableEventSource.instances[0];
    expect(source.close).not.toHaveBeenCalled();
    emit(source, { type: "done", _nativeRunId: "run-new", _nativeSequence: 1 });
    await run;
  });

  it("keeps a native run pending after a closed stream while the server still reports running", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:closed-stream";
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-live" }),
      get: vi.fn().mockResolvedValue({
        status: "running", snapshotRunId: "run-live", snapshotRevision: 2,
        messages: [{ role: "assistant", content: "Intermediate commentary" }],
        history: { delivery: "core" },
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    const run = gateway.run("continue", sessionId);
    await vi.advanceTimersByTimeAsync(0);
    const source = ObservableEventSource.instances[0];
    source.readyState = ObservableEventSource.CLOSED;
    source.onerror?.(new Event("error"));
    await vi.advanceTimersByTimeAsync(0);

    expect(events.some((event) => event.type === "done" || event.type === "text_chunk")).toBe(false);
    expect(ObservableEventSource.instances).toHaveLength(2);
    const recoveredSource = ObservableEventSource.instances[1];
    recoveredSource.onopen?.();
    emit(recoveredSource, { type: "done", _nativeRunId: "run-live", _nativeSequence: 3 });
    await run;
  });

  it("does not settle a new admission when its already-open stream finishes the previous run", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:overlapping-admission";
    let resolvePost!: (detail: { runId: string }) => void;
    const http = {
      get: vi.fn().mockResolvedValue({ status: "running", snapshotRunId: "run-old", snapshotRevision: 1 }),
      post: vi.fn(() => new Promise<{ runId: string }>((resolve) => { resolvePost = resolve; })),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    await gateway.getSession(sessionId);
    const source = ObservableEventSource.instances[0];
    source.onopen?.();
    let finished = false;
    const run = gateway.run("new question", sessionId).then(() => { finished = true; });
    emit(source, { type: "done", _nativeRunId: "run-old", _nativeSequence: 2 });
    resolvePost({ runId: "run-new" });
    await vi.advanceTimersByTimeAsync(0);

    expect(finished).toBe(false);
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(source.close).not.toHaveBeenCalled();
    emit(source, { type: "done", _nativeRunId: "run-new", _nativeSequence: 1 });
    await run;
  });

  it("ignores late old text, tools, and completion after a new run is admitted on the same stream", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:late-old-events";
    const http = {
      get: vi.fn().mockResolvedValue({ status: "running", snapshotRunId: "run-old", snapshotRevision: 1 }),
      post: vi.fn().mockResolvedValue({ runId: "run-new" }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    await gateway.getSession(sessionId);
    const source = ObservableEventSource.instances[0];
    source.onopen?.();
    let finished = false;
    const run = gateway.run("new question", sessionId).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(0);
    emit(source, { type: "text_chunk", text: "old text", _nativeRunId: "run-old", _nativeSequence: 2 });
    emit(source, { type: "tool_call", toolCall: { id: "old-tool", name: "read_file", arguments: {} }, _nativeRunId: "run-old", _nativeSequence: 3 });
    emit(source, { type: "done", _nativeRunId: "run-old", _nativeSequence: 4 });
    await vi.advanceTimersByTimeAsync(0);

    expect(finished).toBe(false);
    expect(events).toEqual([expect.objectContaining({ type: "run_admitted", _nativeRunId: "run-new" })]);
    expect(source.close).not.toHaveBeenCalled();
    emit(source, { type: "done", _nativeRunId: "run-new", _nativeSequence: 1 });
    await run;
  });

  it("accepts a server queued run after fresh history confirms its identity", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:server-queue";
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-first" }),
      get: vi.fn().mockResolvedValue({
        status: "running", snapshotRunId: "run-queued", snapshotRevision: 1,
        history: { delivery: "core" },
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    const run = gateway.run("first", sessionId);
    await vi.advanceTimersByTimeAsync(0);
    const source = ObservableEventSource.instances[0];
    await gateway.getSession(sessionId, { view: "core" });
    emit(source, { type: "text_chunk", text: "queued answer", _nativeRunId: "run-queued", _nativeSequence: 1 });
    emit(source, { type: "text_chunk", text: "late first answer", _nativeRunId: "run-first", _nativeSequence: 4 });
    emit(source, { type: "done", _nativeRunId: "run-first", _nativeSequence: 5 });

    expect(events.filter((event) => event.type === "text_chunk").map((event) => event.text)).toEqual(["queued answer"]);
    expect(source.close).not.toHaveBeenCalled();
    emit(source, { type: "done", _nativeRunId: "run-queued", _nativeSequence: 2 });
    await run;
  });

  it.each(["idle", "failed"])("settles a pending native run when its queued successor is first observed as %s", async (status) => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:finished-successor";
    const terminal = status === "failed"
      ? { type: "error", message: "Queued run failed", code: "MODEL_FAILED" }
      : { type: "done", finalText: "Queued answer" };
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-first" }),
      get: vi.fn().mockImplementation((url: string) => Promise.resolve({
        status, snapshotRunId: "run-queued", snapshotRevision: 3,
        events: url.includes("view=core") ? [] : [terminal],
        history: { delivery: url.includes("view=core") ? "core" : "legacy-full" },
      })),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    let finished = false;
    const run = gateway.run("first", sessionId).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(0);
    const source = ObservableEventSource.instances[0];
    // The first turn and its server-queued successor both finish while SSE
    // is reconnecting, before the next recovery poll observes either end.
    source.readyState = 0;
    await vi.advanceTimersByTimeAsync(2_000);

    expect(finished).toBe(true);
    await run;
    expect(events).toContainEqual(expect.objectContaining({
      type: terminal.type, _nativeRunId: "run-queued", _nativeRecoveredFromSnapshot: true,
      ...(status === "failed" ? { code: "MODEL_FAILED", message: "Queued run failed" } : {}),
    }));
    expect(source.close).toHaveBeenCalledOnce();
    expect(events.some((event) => event.type === "text_chunk")).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(http.get).toHaveBeenCalledTimes(2);
  });

  it.each(["run-finished", null])("settles an unknown native conflict stream from idle history with run %s", async (snapshotRunId) => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:unknown-conflict";
    const http = {
      post: vi.fn().mockRejectedValue(Object.assign(new Error("already running"), { code: "SESSION_ALREADY_RUNNING" })),
      get: vi.fn().mockResolvedValue({
        status: "idle", snapshotRunId, snapshotRevision: snapshotRunId ? 3 : 0,
        events: snapshotRunId ? [{ type: "done" }] : [],
        history: { delivery: "core" },
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    await gateway.run("follow up", sessionId);
    const source = ObservableEventSource.instances[0];
    await vi.advanceTimersByTimeAsync(2_000);

    expect(events).toContainEqual(expect.objectContaining({ type: "done", _nativeRecoveredFromSnapshot: true }));
    expect(source.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(http.get).toHaveBeenCalledOnce();
  });

  it("reads retained terminal events before classifying an idle native core snapshot as successful", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:failed-idle";
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-failed" }),
      get: vi.fn().mockImplementation((url: string) => Promise.resolve({
        status: "idle", snapshotRunId: "run-failed", snapshotRevision: 3,
        events: url.includes("view=core") ? [] : [{ type: "error", message: "Session was acquired by another client", code: "SESSION_OCCUPIED" }],
        history: { delivery: url.includes("view=core") ? "core" : "legacy-full" },
      })),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    const run = gateway.run("inspect", sessionId);
    await vi.advanceTimersByTimeAsync(2_000);
    await run;

    expect(http.get).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(expect.objectContaining({
      type: "error", message: "Session was acquired by another client", code: "SESSION_OCCUPIED", _nativeRecoveredFromSnapshot: true,
    }));
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  it("does not apply a retained terminal lookup after its native lifecycle has been replaced", async () => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:retained-race";
    let resolveRetained!: (detail: Record<string, unknown>) => void;
    const http = {
      post: vi.fn().mockResolvedValueOnce({ runId: "run-old" }).mockResolvedValueOnce({ runId: "run-new" }),
      get: vi.fn().mockImplementation((url: string) => url.includes("view=core")
        ? Promise.resolve({ status: "idle", snapshotRunId: "run-old", snapshotRevision: 2, events: [], history: { delivery: "core" } })
        : new Promise<Record<string, unknown>>((resolve) => { resolveRetained = resolve; })),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));
    const oldRun = gateway.run("old", sessionId);
    await vi.advanceTimersByTimeAsync(0);
    const lookup = gateway.getSession(sessionId, { view: "core" });
    await vi.advanceTimersByTimeAsync(0);
    emit(ObservableEventSource.instances[0], { type: "done", _nativeRunId: "run-old", _nativeSequence: 2 });
    await oldRun;
    const newRun = gateway.run("new", sessionId);
    await vi.advanceTimersByTimeAsync(0);
    const newSource = ObservableEventSource.instances[1];
    resolveRetained({ status: "idle", snapshotRunId: "run-old", events: [{ type: "error", message: "Old failure" }] });
    await lookup;

    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(newSource.close).not.toHaveBeenCalled();
    emit(newSource, { type: "done", _nativeRunId: "run-new", _nativeSequence: 1 });
    await newRun;
  });

  it("keeps an existing native stream open when a refreshed page retries its running session", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const occupied = Object.assign(new Error("Session is already running"), {
      status: 409,
      code: "SESSION_ALREADY_RUNNING",
    });
    const http = {
      get: vi.fn().mockResolvedValue({
        status: "running",
        snapshotRevision: 4,
        snapshotRunId: "native-run-existing",
        messages: [],
        events: [],
      }),
      post: vi.fn().mockRejectedValue(occupied),
    };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: unknown[] = [];
    gateway.onEvent((event) => events.push(event));

    await gateway.getSession("runtime:codex:c291cmNl");
    const source = ObservableEventSource.instances[0];
    source.onopen?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    await gateway.run("retry after refresh", "runtime:codex:c291cmNl");

    expect(http.post).toHaveBeenCalledOnce();
    expect(source.close).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: "error",
      code: "SESSION_ALREADY_RUNNING",
      _preserveActiveRun: true,
      _sid: "runtime:codex:c291cmNl",
    }));
  });

  it("resumes an active customer-agent stream from the session refresh cursor", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      get: vi.fn().mockResolvedValue({
        status: "active",
        activeRun: { runId: "ca-run-1", eventId: 7, brokerEventId: 5, running: true },
        messages: [
          { role: "user", content: "inspect" },
          { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }] },
        ],
        events: [],
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    const session = await gateway.getSession("ca-session-1");

    expect(session).toMatchObject({ status: "active" });
    expect(ObservableEventSource.instances).toHaveLength(1);
    expect(ObservableEventSource.instances[0].url).toBe(
      "/api/agent/stream?sessionId=ca-session-1&brokerCursor=1&afterEventId=5&afterRunId=ca-run-1",
    );
  });

  it("replays progressive native events from zero and reconnects after the greatest dispatched sequence", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:c291cmNl";
    const http = {
      get: vi.fn().mockResolvedValue({
        agentType: "codex",
        status: "running",
        snapshotRevision: 7,
        snapshotRunId: "run-current",
        messages: [],
        events: [],
        history: { delivery: "core", revision: "rev-1" },
      }),
      post: vi.fn().mockResolvedValue({}),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    await gateway.getSession(sessionId, { view: "core", limit: 50 });
    const first = ObservableEventSource.instances[0];
    expect(first.url).toBe(
      "/api/agent/stream?sessionId=runtime%3Acodex%3Ac291cmNl&afterSequence=0&afterRunId=run-current",
    );

    const progress = {
      type: "runtime_progress",
      progressId: "progress-7",
      phase: "thinking",
      label: "working",
      _nativeRunId: "run-current",
      _nativeSequence: 7,
    };
    first.onmessage?.(new MessageEvent("message", { data: JSON.stringify(progress) }));
    first.onmessage?.(new MessageEvent("message", { data: JSON.stringify(progress) }));
    expect(events.filter((event) => event.progressId === "progress-7")).toHaveLength(1);

    await gateway.abort(sessionId);
    await gateway.getSession(sessionId, { view: "core", limit: 50 });
    const second = ObservableEventSource.instances[1];
    expect(second.url).toBe(
      "/api/agent/stream?sessionId=runtime%3Acodex%3Ac291cmNl&afterSequence=7&afterRunId=run-current",
    );

    second.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      ...progress,
      progressId: "new-run-progress",
      _nativeRunId: "run-next",
      _nativeSequence: 1,
    }) }));
    expect(events.filter((event) => event.progressId === "new-run-progress")).toHaveLength(1);
  });

  it.each([false, true])("does not suppress live answer chunks for lifecycle-only reads: %s", async (lifecycleOnly) => {
    vi.useFakeTimers();
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:c291cmNl";
    const http = {
      get: vi.fn().mockResolvedValue({
        agentType: "codex",
        status: "running",
        snapshotRevision: 7,
        snapshotRunId: "run-current",
        messages: [
          { role: "user", content: "inspect" },
          {
            role: "assistant",
            content: "persisted answer",
            presentation: { agentMessagePhase: "final_answer" },
          },
        ],
        events: [],
        history: { delivery: "core", revision: "rev-1" },
      }),
      post: vi.fn().mockResolvedValue({}),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    await gateway.getSession(sessionId, { view: "core", limit: 50 }, { lifecycleOnly });
    const source = ObservableEventSource.instances[0];
    emit(source, {
      type: "text_chunk",
      text: "commentary stays visible",
      messagePhase: "commentary",
      turnId: "turn-1",
      itemId: "commentary-1",
      _nativeRunId: "run-current",
      _nativeSequence: 1,
    });
    emit(source, {
      type: "tool_call",
      toolCall: { id: "call-1", name: "read_file", arguments: {} },
      turnId: "turn-1",
      _nativeRunId: "run-current",
      _nativeSequence: 2,
    });
    emit(source, {
      type: "text_chunk",
      text: "persisted answer",
      messagePhase: "final_answer",
      turnId: "turn-1",
      itemId: "answer-1",
      _nativeRunId: "run-current",
      _nativeSequence: 7,
    });
    emit(source, {
      type: "text_chunk",
      text: "new suffix",
      messagePhase: "final_answer",
      turnId: "turn-1",
      itemId: "answer-1",
      _nativeRunId: "run-current",
      _nativeSequence: 8,
    });
    emit(source, {
      type: "text_chunk",
      text: "next run",
      messagePhase: "final_answer",
      turnId: "turn-2",
      itemId: "answer-2",
      _nativeRunId: "run-next",
      _nativeSequence: 1,
    });

    expect(events.filter((event) => event.type === "text_chunk").map((event) => event.text)).toEqual([
      "commentary stays visible",
      ...(lifecycleOnly ? ["persisted answer"] : []),
      "new suffix",
      "next run",
    ]);
    expect(events.filter((event) => event.type === "tool_call")).toHaveLength(1);

    await gateway.abort(sessionId);
  });

  it("does not carry an ambiguous legacy cursor into a known progressive run", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:c291cmNl";
    const progressive = {
      agentType: "codex",
      status: "running",
      snapshotRevision: 9,
      snapshotRunId: "run-current",
      messages: [],
      events: [],
      history: { delivery: "core", revision: "rev-current" },
    };
    const http = {
      get: vi.fn()
        .mockResolvedValueOnce({
          agentType: "codex",
          status: "running",
          snapshotRevision: 7,
          messages: [],
          events: [],
          history: { delivery: "legacy-full" },
        })
        .mockResolvedValue(progressive),
      post: vi.fn().mockResolvedValue({}),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await gateway.getSession(sessionId);
    expect(ObservableEventSource.instances[0].url).toBe(
      "/api/agent/stream?sessionId=runtime%3Acodex%3Ac291cmNl&afterSequence=7",
    );

    await gateway.abort(sessionId);
    await gateway.getSession(sessionId, { view: "core", limit: 50 });
    const currentRun = ObservableEventSource.instances[1];
    expect(currentRun.url).toBe(
      "/api/agent/stream?sessionId=runtime%3Acodex%3Ac291cmNl&afterSequence=0&afterRunId=run-current",
    );

    currentRun.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "runtime_progress",
      progressId: "current-progress",
      _nativeRunId: "run-current",
      _nativeSequence: 1,
    }) }));
    await gateway.abort(sessionId);
    await gateway.getSession(sessionId, { view: "core", limit: 50 });
    expect(ObservableEventSource.instances[2].url).toBe(
      "/api/agent/stream?sessionId=runtime%3Acodex%3Ac291cmNl&afterSequence=1&afterRunId=run-current",
    );
  });

  it("drops a repeated native chunk before it can corrupt the streaming think filter", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const sessionId = "runtime:codex:c291cmNl";
    const http = {
      get: vi.fn().mockResolvedValue({
        agentType: "codex",
        status: "running",
        snapshotRevision: 2,
        snapshotRunId: "run-current",
        messages: [],
        events: [],
        history: { delivery: "core", revision: "rev-1" },
      }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    await gateway.getSession(sessionId, { view: "core", limit: 50 });
    const source = ObservableEventSource.instances[0];
    const partial = {
      type: "text_chunk",
      text: "<thi",
      _nativeRunId: "run-current",
      _nativeSequence: 1,
    };
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify(partial) }));
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify(partial) }));
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "text_chunk",
      text: "nk>hidden</think>visible",
      _nativeRunId: "run-current",
      _nativeSequence: 2,
    }) }));

    expect(events.filter((event) => event.type === "text_chunk")).toEqual([expect.objectContaining({
      text: "visible",
      _nativeSequence: 2,
    })]);
  });

  it("continues an admitted native run when Safari loses the POST response", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      get: vi.fn()
        .mockResolvedValueOnce({
          status: "idle",
          snapshotRevision: 6,
          snapshotRunId: "run-before",
          messages: [],
          events: [],
        })
        .mockResolvedValueOnce({
          status: "running",
          snapshotRevision: 1,
          snapshotRunId: "run-after",
        }),
      post: vi.fn().mockRejectedValue(new TypeError("Load failed")),
    };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    await gateway.getSession("runtime:codex:c291cmNl");
    const run = gateway.run("inspect image", "runtime:codex:c291cmNl", undefined, undefined, [
      "data:image/png;base64,AAAA",
    ]);
    await vi.waitFor(() => expect(http.get).toHaveBeenCalledTimes(2));
    const source = ObservableEventSource.instances[0];

    expect(http.post).toHaveBeenCalledOnce();
    expect(http.post).toHaveBeenCalledWith("/api/agent/run", expect.objectContaining({
      images: ["data:image/png;base64,AAAA"],
    }));
    expect(events).toContainEqual({
      type: "run_admitted",
      _nativeRunId: "run-after",
      _sid: "runtime:codex:c291cmNl",
    });
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(source.close).not.toHaveBeenCalled();
    expect(source.url).toBe(
      "/api/agent/stream?sessionId=runtime%3Acodex%3Ac291cmNl&afterSequence=0&afterRunId=run-after",
    );

    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "text_chunk",
      text: "still replayed",
      messagePhase: "commentary",
      _nativeRunId: "run-after",
      _nativeSequence: 1,
    }) }));
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "done",
      finalText: "done",
      _nativeRunId: "run-after",
      _nativeSequence: 2,
    }) }));
    await run;

    expect(source.close).toHaveBeenCalledOnce();
    expect(events).toContainEqual(expect.objectContaining({
      type: "text_chunk",
      text: "still replayed",
      _nativeRunId: "run-after",
      _nativeSequence: 1,
    }));
  });

  it("uses an observed native SSE event to recover without another HTTP connection", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    let rejectPost!: (error: Error) => void;
    const http = {
      get: vi.fn().mockResolvedValue({
        status: "running",
        snapshotRevision: 4,
        snapshotRunId: "run-before",
        messages: [],
        events: [],
      }),
      post: vi.fn(() => new Promise((_resolve, reject) => { rejectPost = reject; })),
    };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: Array<Record<string, unknown>> = [];
    gateway.onEvent((event) => events.push(event as Record<string, unknown>));

    await gateway.getSession("runtime:codex:c291cmNl");
    const source = ObservableEventSource.instances[0];
    source.onopen?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const run = gateway.run("inspect image", "runtime:codex:c291cmNl");
    await vi.waitFor(() => expect(http.post).toHaveBeenCalledOnce());
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "thinking",
      _nativeRunId: "run-after",
      _nativeSequence: 1,
    }) }));
    rejectPost(new TypeError("Load failed"));
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: "run_admitted",
      _nativeRunId: "run-after",
    })));

    expect(http.get).toHaveBeenCalledOnce();
    expect(events.some((event) => event.type === "error")).toBe(false);

    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "done",
      finalText: "done",
      _nativeRunId: "run-after",
      _nativeSequence: 2,
    }) }));
    await run;
  });

  it("localizes an unconfirmed native transport failure without retrying the run", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      get: vi.fn().mockResolvedValue({
        status: "idle",
        snapshotRevision: 5,
        snapshotRunId: "old-run",
      }),
      post: vi.fn().mockRejectedValue(new TypeError("Load failed")),
    };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: unknown[] = [];
    gateway.onEvent((event) => events.push(event));

    vi.useFakeTimers();
    const run = gateway.run("inspect image", "runtime:codex:c291cmNl");
    await vi.advanceTimersByTimeAsync(20_000);
    await run;

    expect(http.post).toHaveBeenCalledOnce();
    expect(events).toContainEqual({
      type: "run_unconfirmed",
      message: "发送状态待确认，请先查看会话记录，避免重复发送",
      _sid: "runtime:codex:c291cmNl",
    });
    expect(ObservableEventSource.instances).toHaveLength(0);
  });

  it("persists a queued native message before returning it to the renderer", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const state = {
      active: null,
      queued: [{
        id: "queue-1",
        sessionId: "runtime:codex:c291cmNl",
        objective: "follow up",
        sourceMessageId: "chat-1",
        kind: "message",
        status: "queued",
        position: 0,
        createdAt: 1,
        updatedAt: 1,
      }],
      history: [],
    };
    const http = { post: vi.fn().mockResolvedValue({ state }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    const request = gateway.enqueueSessionMessage("runtime:codex:c291cmNl", {
      sourceMessageId: "chat-1",
      content: "follow up",
      images: ["data:image/png;base64,AAAA"],
      agentIds: ["reviewer"],
      agentName: "Reviewer",
    });
    ObservableEventSource.instances[0].onopen?.();

    await expect(request).resolves.toEqual(state);
    expect(http.post).toHaveBeenCalledWith("/api/sessions/runtime%3Acodex%3Ac291cmNl/goals", {
      kind: "message",
      objective: "follow up",
      sourceMessageId: "chat-1",
      messagePayload: {
        images: ["data:image/png;base64,AAAA"],
        agentIds: ["reviewer"],
        agentName: "Reviewer",
      },
    });
  });

  it("reads and mutates Harness native goals without using the AgentRoam queue or starting a model prompt", async () => {
    const goal = { id: "g", revision: 3, objective: "work", phase: "paused", activation: "disarmed" };
    const http = { get: vi.fn().mockResolvedValue({ goal }), post: vi.fn().mockResolvedValue({ goal }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const id = "runtime:deepseek-harness:bmF0aXZl";
    expect(await gateway.getSessionNativeGoal(id)).toEqual(goal);
    const mutation = { action: "resume" as const, ref: { id: "g", revision: 3 } };
    expect(await gateway.mutateSessionNativeGoal(id, mutation)).toEqual(goal);
    expect(http.get).toHaveBeenCalledWith("/api/sessions/runtime%3Adeepseek-harness%3AbmF0aXZl/native-goal");
    expect(http.post).toHaveBeenCalledWith("/api/sessions/runtime%3Adeepseek-harness%3AbmF0aXZl/native-goal", mutation);
  });

  it("follows the active run when admission reports a same-client conflict before a stream existed", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const conflict = Object.assign(new Error("Session is already running"), {
      status: 409,
      code: "SESSION_ALREADY_RUNNING",
    });
    const http = { post: vi.fn().mockRejectedValue(conflict) };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: unknown[] = [];
    gateway.onEvent((event) => events.push(event));

    const run = gateway.run("queue after refresh", "runtime:codex:c291cmNl");
    await run;

    const source = ObservableEventSource.instances[0];
    expect(source.close).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: "error",
      code: "SESSION_ALREADY_RUNNING",
      _preserveActiveRun: true,
    }));
  });

  it("does not turn a real external ownership conflict into a queued run", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const occupied = Object.assign(new Error("Session is owned by another client"), {
      status: 409,
      code: "SESSION_OCCUPIED",
    });
    const http = { post: vi.fn().mockRejectedValue(occupied) };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: unknown[] = [];
    gateway.onEvent((event) => events.push(event));

    const run = gateway.run("must not queue", "runtime:codex:c291cmNl");
    await run;

    expect(ObservableEventSource.instances).toHaveLength(0);
    expect(events).toContainEqual({
      type: "error",
      code: "SESSION_OCCUPIED",
      message: "Session is owned by another client",
      _sid: "runtime:codex:c291cmNl",
    });
  });

  it("forwards native subagent activity from SSE without flattening its messages", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const http = {
      post: vi.fn().mockResolvedValue({ runId: "run-1", snapshotRevision: 0 }),
    };
    const settings = {
      getModelOverride: vi.fn(() => null),
      getReasoningEffort: vi.fn(() => "off"),
      getRunLimits: vi.fn(() => ({ maxIterations: 10, maxTokens: 100_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);
    const events: unknown[] = [];
    gateway.onEvent((event) => events.push(event));

    const run = gateway.run("delegate", "runtime:claude-code:c2Vzc2lvbg");
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    const source = ObservableEventSource.instances[0];
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "native_subagent_update",
      _nativeRunId: "run-1",
      _nativeSequence: 1,
      activity: {
        taskId: "task-1",
        parentToolCallId: "agent-tool",
        description: "Inspect",
        status: "running",
        messages: [{ role: "assistant", content: "Reading" }],
      },
    }) }));
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "done",
      _nativeRunId: "run-1",
      _nativeSequence: 2,
      finalText: "done",
    }) }));
    await run;

    expect(events).toContainEqual({
      type: "native_subagent_update",
      _nativeRunId: "run-1",
      _nativeSequence: 1,
      _sid: "runtime:claude-code:c2Vzc2lvbg",
      activity: {
        taskId: "task-1",
        parentToolCallId: "agent-tool",
        description: "Inspect",
        status: "running",
        messages: [{ role: "assistant", content: "Reading" }],
      },
    });
  });

  it("sends only the selected profile id for a customer-agent run", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const model = {
      provider: "openai",
      apiKey: "local-key",
      modelId: "gpt-test",
      baseUrl: "https://example.test/v1",
    };
    const http = { post: vi.fn().mockResolvedValue({}) };
    const settings = {
      getModelOverride: vi.fn(() => model),
      getReasoningEffort: vi.fn(() => "high"),
      getRunLimits: vi.fn(() => ({ maxIterations: 24, maxTokens: 256_000 })),
    };
    const gateway = new AgentHttpGateway(http as never, settings as never);

    const run = gateway.run("configured run", "session-settings", undefined, undefined, undefined, {
      profileId: "aihub-deepseek",
    });
    await vi.waitFor(() => expect(ObservableEventSource.instances).toHaveLength(1));
    const source = ObservableEventSource.instances[0];

    expect(http.post).toHaveBeenCalledWith("/api/agent/run", {
      input: "configured run",
      sessionId: "session-settings",
      profileId: "aihub-deepseek",

    });

    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "done", finalText: "done" }) }));
    await run;
  });

  it("forks a session through the encoded native-session endpoint", async () => {
    const forkedSummary = {
      id: "runtime:codex:Zm9yaw",
      nativeSessionId: "fork",
      title: "原会话（副本）",
    };
    const http = { post: vi.fn().mockResolvedValue(forkedSummary) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await expect(gateway.forkSession("runtime:codex:c291cmNl"))
      .resolves.toEqual(forkedSummary);
    expect(http.post).toHaveBeenCalledWith(
      "/api/sessions/runtime%3Acodex%3Ac291cmNl/fork",
      {},
    );
  });

  it("sends a completed-turn boundary through the guarded fork endpoint", async () => {
    const http = { post: vi.fn().mockResolvedValue({ id: "fork" }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    await gateway.forkSession("runtime:codex:source", { turnId: "turn-2" });
    expect(http.post).toHaveBeenCalledWith("/api/sessions/runtime%3Acodex%3Asource/fork-at", { point: { turnId: "turn-2" } });
  });

  it("builds Agent workspace and session pagination URLs", async () => {
    const http = { get: vi.fn().mockResolvedValue({ data: [], nextCursor: null, watermark: null }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await gateway.listAgentWorkspaces("codex", {
      cursor: "page/2",
      limit: 25,
      refresh: true,
      since: "water mark",
    });
    await gateway.listAgentWorkspaceSessions("claude-code", "repo one", {
      cursor: "next page",
      limit: 10,
      refresh: true,
    });

    expect(http.get).toHaveBeenNthCalledWith(
      1,
      "/api/agent-workspaces?agentType=codex&cursor=page%2F2&limit=25&refresh=1&since=water+mark",
    );
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      "/api/agent-workspaces/repo%20one/sessions?agentType=claude-code&cursor=next+page&limit=10&refresh=1",
    );
  });

  it("imports an Agent workspace through the unified HTTP endpoint", async () => {
    const result = { workspace: { workspaceId: "imported:repo" }, existing: true };
    const http = { post: vi.fn().mockResolvedValue(result) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await expect(gateway.importAgentWorkspace("claude-code", "/repo/app", "App"))
      .resolves.toEqual(result);
    expect(http.post).toHaveBeenCalledWith("/api/agent-workspaces", {
      agentType: "claude-code",
      path: "/repo/app",
      name: "App",
    });
  });

  it("removes only the selected Agent workspace through the authenticated HTTP port", async () => {
    const http = { delete: vi.fn().mockResolvedValue({ removed: true }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    await gateway.removeInvalidAgentWorkspace("codex", "native:repo one");
    expect(http.delete).toHaveBeenCalledWith(
      "/api/agent-workspaces?agentType=codex&workspaceId=native%3Arepo+one",
    );
  });

  it("forwards the native workspace cwd when creating a session", async () => {
    const http = { post: vi.fn().mockResolvedValue({ id: "session" }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await gateway.createSession("New", undefined, "codex", "/repo");

    expect(http.post).toHaveBeenCalledWith("/api/sessions", {
      title: "New",
      agentType: "codex",
      cwd: "/repo",
    });
  });

  it("releases a Codex session through its dedicated endpoint", async () => {
    const http = { post: vi.fn().mockResolvedValue({ status: "released" }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await gateway.releaseCodexSession("runtime:codex:c291cmNl");

    expect(http.post).toHaveBeenCalledWith(
      "/api/sessions/runtime%3Acodex%3Ac291cmNl/release",
      {},
    );
  });

  it("steers a durable queued message through one server operation", async () => {
    const state = { active: null, queued: [], history: [] };
    const http = { post: vi.fn().mockResolvedValue({ steered: true, state }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await expect(gateway.steerSessionMessage("runtime:claude-code:c2Vzc2lvbg", "queue-1"))
      .resolves.toEqual(state);
    expect(http.post).toHaveBeenCalledWith("/api/agent/steer", {
      sessionId: "runtime:claude-code:c2Vzc2lvbg",
      messageId: "queue-1",
    });
  });

  it.each([true, false])("returns the steering acknowledgement without starting another run (accepted=%s)", async accepted => {
    const http = { post: vi.fn().mockResolvedValue({ steered: accepted }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const run = vi.spyOn(gateway, "run");
    await expect(gateway.steer("follow up", "runtime:codex:c291cmNl")).resolves.toBe(accepted);
    expect(http.post).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it("requests a bounded history page with an encoded cursor", async () => {
    const detail = { messages: [], events: [], history: { hasMore: true } };
    const http = { get: vi.fn().mockResolvedValue(detail) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await expect(gateway.getSession("runtime:codex:c291cmNl", {
      before: "history.v1.50",
      limit: 50,
    })).resolves.toEqual(detail);

    expect(http.get).toHaveBeenCalledWith(
      "/api/sessions/runtime%3Acodex%3Ac291cmNl?before=history.v1.50&limit=50",
      undefined,
    );
  });

  it("loads a preview or original through the authenticated HTTP transport only when requested", async () => {
    const http = { get: vi.fn().mockResolvedValue({ dataUrl: "data:image/webp;base64,AQID" }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    expect(http.get).not.toHaveBeenCalled();
    await expect(gateway.getSessionImage("image/1", "preview")).resolves.toBe("data:image/webp;base64,AQID");
    expect(http.get).toHaveBeenCalledWith("/api/session-images/image%2F1?variant=preview");
    await gateway.getSessionImage("image/1", "original");
    expect(http.get).toHaveBeenLastCalledWith("/api/session-images/image%2F1?variant=original");
  });

  it("serializes progressive history views and lazy tool-result locators", async () => {
    const body = { turnId: "turn/1", itemId: "call 1", revision: "rev:1", byteSize: 6, content: "output" };
    const http = { get: vi.fn().mockResolvedValue(body) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await gateway.getSession("runtime:codex:c291cmNl", {
      before: "history.v1.50",
      limit: 50,
      view: "trace",
      revision: "rev:1",
      turnId: "turn/1",
    });
    await expect(gateway.getSessionToolResult("runtime:codex:c291cmNl", {
      turnId: "turn/1",
      itemId: "call 1",
      revision: "rev:1",
    })).resolves.toEqual(body);

    expect(http.get).toHaveBeenNthCalledWith(
      1,
      "/api/sessions/runtime%3Acodex%3Ac291cmNl?before=history.v1.50&limit=50&view=trace&revision=rev%3A1&turnId=turn%2F1",
      undefined,
    );
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      "/api/sessions/runtime%3Acodex%3Ac291cmNl/tool-result?turnId=turn%2F1&itemId=call+1&revision=rev%3A1",
    );
  });

  it("requests an anchored page and its newer neighbor independently", async () => {
    const http = { get: vi.fn().mockResolvedValue({ messages: [], events: [] }) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await gateway.getSession("session/one", { anchor: "history-anchor.v1.rev.2", limit: 50 });
    await gateway.getSession("session/one", { after: "history.v1.50", limit: 50 });

    expect(http.get).toHaveBeenNthCalledWith(
      1,
      "/api/sessions/session%2Fone?anchor=history-anchor.v1.rev.2&limit=50",
      undefined,
    );
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      "/api/sessions/session%2Fone?after=history.v1.50&limit=50",
      undefined,
    );
  });

  it("loads the compact query index from its dedicated endpoint", async () => {
    const index = {
      sessionId: "session/one",
      revision: "rev",
      totalQueries: 1,
      entries: [{ messageId: "m1", ordinal: 1, preview: "hello", pageToken: "a1" }],
    };
    const http = { get: vi.fn().mockResolvedValue(index) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await expect(gateway.getSessionQueryIndex("session/one")).resolves.toEqual(index);
    expect(http.get).toHaveBeenCalledWith("/api/sessions/session%2Fone/query-index");
  });

  it.each(["codex", "claude-code"])(
    "does not open a broker event stream while following an external %s run",
    async (agentType) => {
      globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
      const http = {
        get: vi.fn().mockResolvedValue({
          agentType,
          status: "running",
          occupancy: "owned-externally",
          snapshotRevision: 7,
          messages: [],
          events: [],
        }),
      };
      const gateway = new AgentHttpGateway(http as never, {} as never);

      await gateway.getSession(`runtime:${agentType}:c2Vzc2lvbg`);

      expect(ObservableEventSource.instances).toHaveLength(0);
    },
  );

  it("observes native history revisions and closes the SSE subscription", () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const gateway = new AgentHttpGateway({} as never, {} as never);
    const callback = vi.fn();
    const onError = vi.fn();

    const unsubscribe = gateway.observeSession("runtime:codex:c291cmNl", callback, onError);
    const source = ObservableEventSource.instances[0];
    source.onmessage?.(new MessageEvent("message", {
      data: JSON.stringify({ type: "session_history_changed", revision: 2 }),
    }));
    source.onmessage?.(new MessageEvent("message", { data: "not-json" }));

    expect(source.url).toBe("/api/sessions/runtime%3Acodex%3Ac291cmNl/changes");
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith({ type: "session_history_changed", revision: 2 });
    expect(onError).not.toHaveBeenCalled();

    unsubscribe();
    expect(source.close).toHaveBeenCalledOnce();
  });

  it("closes a failed history observer so the renderer can fall back to polling", () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const gateway = new AgentHttpGateway({} as never, {} as never);
    const onError = vi.fn();

    gateway.observeSession("session-1", vi.fn(), onError);
    const source = ObservableEventSource.instances[0];
    source.onerror?.(new Event("error"));

    expect(source.close).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("updates the native Harness mode using the encoded session route", async () => {
    const updated = { id: "runtime:deepseek-harness:test", nativeMode: { currentValue: "cordis" } };
    const http = { patch: vi.fn().mockResolvedValue(updated) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    await expect(gateway.setSessionNativeMode(updated.id, "cordis")).resolves.toEqual(updated);
    expect(http.patch).toHaveBeenCalledWith("/api/sessions/runtime%3Adeepseek-harness%3Atest", { nativeMode: "cordis" });
  });

  it("reads and stops background tasks using encoded identifiers without opening an agent stream", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const id = "runtime:deepseek-harness:tasks";
    const jobId = "bash/task?#one";
    const job = { id: jobId, status: "running" };
    const output = { job, output: "", truncated: false };
    const http = {
      get: vi.fn().mockResolvedValueOnce({ jobs: [job] }).mockResolvedValueOnce(output),
      post: vi.fn().mockResolvedValue({ outcome: "requested" }),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    expect(await gateway.listSessionBackgroundJobs(id)).toEqual([job]);
    expect(await gateway.getSessionBackgroundJobOutput(id, jobId)).toEqual(output);
    expect(await gateway.stopSessionBackgroundJob(id, jobId)).toEqual({ outcome: "requested" });
    const base = "/api/sessions/runtime%3Adeepseek-harness%3Atasks/background-jobs";
    expect(http.get).toHaveBeenNthCalledWith(1, base);
    expect(http.get).toHaveBeenNthCalledWith(2, `${base}/bash%2Ftask%3F%23one`);
    expect(http.post).toHaveBeenCalledWith(`${base}/bash%2Ftask%3F%23one/stop`, {});
    expect(ObservableEventSource.instances).toHaveLength(0);
  });

  it("updates the permission mode for the encoded customer-agent session", async () => {
    const updated = { id: "session/one", permissionMode: "auto-approval" };
    const http = { patch: vi.fn().mockResolvedValue(updated) };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await expect(gateway.setSessionPermissionMode("session/one", "auto-approval"))
      .resolves.toEqual(updated);
    expect(http.patch).toHaveBeenCalledWith("/api/sessions/session%2Fone", {
      permissionMode: "auto-approval",
    });
  });

  it("uses the HTTP project adapter when the shared UI runs standalone", async () => {
    const projects = [{ id: "project-1", name: "customer-agent", description: "/workspace/customer-agent" }];
    const http = {
      get: vi.fn().mockResolvedValueOnce(projects).mockResolvedValueOnce({ valid: true }),
      post: vi.fn().mockResolvedValue(projects[0]),
    };
    const gateway = new AgentHttpGateway(http as never, {} as never);

    await expect(gateway.listProjects()).resolves.toEqual(projects);
    await expect(gateway.checkProjectPath("/workspace/customer-agent")).resolves.toBe(true);
    await expect(gateway.createProject("customer-agent", "/workspace/customer-agent"))
      .resolves.toEqual(projects[0]);

    expect(http.get).toHaveBeenNthCalledWith(1, "/api/projects");
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      "/api/projects/check?path=%2Fworkspace%2Fcustomer-agent",
    );
    expect(http.post).toHaveBeenCalledWith("/api/projects", {
      name: "customer-agent",
      path: "/workspace/customer-agent",
    });
  });

  it("brokers real host projects instead of returning a synthetic project", async () => {
    const project = {
      id: "project-1",
      name: "customer-agent",
      description: "/Users/caoqu/team-agent/customer-agent",
      created: "2026-09-01T00:00:00.000Z",
      updated: "2026-09-01T00:00:00.000Z",
    };
    const bridge = {
      request: vi.fn(async (method: string) => {
        if (method === "project:list") return { projects: [project] };
        if (method === "project:roots") return { roots: ["/Users/caoqu"], initialPath: "/Users/caoqu/.agentroam" };
        if (method === "project:directories") return { entries: [
          { name: "team-agent", path: "/Users/caoqu/team-agent", kind: "directory", hasChildren: true },
          { name: "README.md", path: "/Users/caoqu/README.md", kind: "file", hasChildren: false },
        ] };
        if (method === "project:create") return { project };
        if (method === "project:check") return { valid: true };
        throw new Error(method);
      }),
    };
    const gateway = new AgentHttpGateway({} as never, {} as never, bridge as never);

    await expect(gateway.listProjects()).resolves.toEqual([project]);
    await expect(gateway.listProjectRoots()).resolves.toEqual(["/Users/caoqu"]);
    await expect(gateway.getProjectPickerLocation()).resolves.toEqual({ roots: ["/Users/caoqu"], initialPath: "/Users/caoqu/.agentroam" });
    await expect(gateway.listProjectDirectories("/Users/caoqu")).resolves.toEqual([
      { name: "team-agent", path: "/Users/caoqu/team-agent", kind: "directory", hasChildren: true },
      { name: "README.md", path: "/Users/caoqu/README.md", kind: "file", hasChildren: false },
    ]);
    await expect(gateway.createProject("customer-agent", project.description)).resolves.toEqual(project);
    await expect(gateway.checkProjectPath(project.description)).resolves.toBe(true);
    expect(bridge.request).toHaveBeenCalledWith("project:create", {
      name: "customer-agent",
      path: project.description,
    });
  });

  it("forwards ACP attachments and run options both for direct sends and for queued sends", async () => {
    globalThis.EventSource = ObservableEventSource as unknown as typeof EventSource;
    const state = { active: null, queued: [], history: [] };
    const post = vi.fn().mockImplementation((url: string) => url === "/api/agent/run"
      ? Promise.reject(new Error("Stop after recording the request"))
      : Promise.resolve({ state }));
    const gateway = new AgentHttpGateway({ post } as never, {} as never);
    const attachments = [{ name: "fixture.pdf", mimeType: "application/pdf", data: "UERG" }];
    const runOptions = { model: { id: "model" }, reasoningEffort: "low" as const, attachments };
    const id = "runtime:agy:c2Vzc2lvbg";

    await gateway.run("Read file", id, undefined, undefined, undefined, runOptions);
    expect(post).toHaveBeenCalledWith("/api/agent/run", {
      input: "Read file", sessionId: id, nativeModel: runOptions.model,
      nativeReasoningEffort: "low", attachments,
    });

    const request = gateway.enqueueSessionMessage(id, { sourceMessageId: "second", content: "Read it again", runOptions });
    ObservableEventSource.instances.at(-1)?.onopen?.();
    await expect(request).resolves.toEqual(state);
    expect(post).toHaveBeenCalledWith("/api/sessions/runtime%3Aagy%3Ac2Vzc2lvbg/goals", expect.objectContaining({
      messagePayload: expect.objectContaining({ runOptions }),
    }));
  });
});
