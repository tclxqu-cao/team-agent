import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentHttpGateway } from "@agent/shared/http/agent-gateway";
import { BoundedEventSourcePool } from "./bounded-event-source";

class ControlledEventSource {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly close = vi.fn(() => { this.readyState = 2; });
  constructor(readonly url: string) {}
}

describe("Web gateway observation policy", () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the default SSE observation contract and releases it on unsubscribe", () => {
    const source = new ControlledEventSource("/changes");
    const create = vi.fn(() => source as unknown as EventSource);
    const gateway = new AgentHttpGateway({} as never, {} as never, undefined, create);
    const change = vi.fn();
    const error = vi.fn();
    expect(gateway.sessionHistoryObservationMode).toBe("sse");
    const stop = gateway.observeSession("runtime:codex:observed", change, error);
    expect(create).toHaveBeenCalledWith("/api/sessions/runtime%3Acodex%3Aobserved/changes");
    source.onmessage?.(new MessageEvent("message", { data: '{"type":"session_history_changed","revision":9}' }));
    expect(change).toHaveBeenCalledWith({ type: "session_history_changed", revision: 9 });
    expect(error).not.toHaveBeenCalled();
    stop();
    stop();
    expect(source.close).toHaveBeenCalledTimes(1);
  });

  it("exposes polling as an explicit policy without manufacturing an observation error", () => {
    const create = vi.fn();
    const gateway = new AgentHttpGateway({} as never, {} as never, undefined, create, undefined, {
      historyObservation: "polling",
    });
    expect(gateway.sessionHistoryObservationMode).toBe("polling");
    expect(create).not.toHaveBeenCalled();
  });

  it("replays each CA turn from its admission and ignores a previous run's delayed events", async () => {
    vi.useFakeTimers();
    const sources: ControlledEventSource[] = [];
    const post = vi.fn().mockResolvedValueOnce({ runId: "first" }).mockResolvedValueOnce({ runId: "second" });
    const gateway = new AgentHttpGateway({ post } as never, {} as never, undefined, url => {
      const source = new ControlledEventSource(url);
      sources.push(source);
      return source as unknown as EventSource;
    });
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    const emit = (lastEventId: string, data: object) => sources.at(-1)?.onmessage?.(
      new MessageEvent("message", { lastEventId, data: JSON.stringify(data) }),
    );
    for (const runId of ["first", "second"]) {
      const run = gateway.run("check", "ordinary");
      await vi.advanceTimersByTimeAsync(0);
      expect(sources.at(-1)?.url).toBe(
        `/api/agent/stream?sessionId=ordinary&brokerCursor=1&afterEventId=0&afterRunId=${runId}`,
      );
      if (runId === "second") {
        emit("first:1", { type: "text_chunk", text: "stale" });
        emit("first:2", { type: "done" });
      }
      emit(runId + ":1", { type: "text_chunk", text: runId });
      emit(runId + ":2", { type: "done", finalText: runId });
      await run;
      expect(sources.at(-1)?.close).toHaveBeenCalledOnce();
    }
    expect(events).toEqual(["first", "second"].flatMap(runId => [
      expect.objectContaining({ type: "run_admitted", _nativeRunId: runId }),
      expect.objectContaining({ type: "text_chunk", text: runId }),
      expect.objectContaining({ type: "done", finalText: runId }),
    ]));
    expect(post).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("persists a queued CA message without waiting for SSE", async () => {
    const state = { active: null, queued: [{ id: "queued" }], history: [] };
    const post = vi.fn(async () => ({ state }));
    const create = vi.fn(() => new ControlledEventSource("/stream") as unknown as EventSource);
    const gateway = new AgentHttpGateway({ post } as never, {} as never, undefined, create);
    const request = gateway.enqueueSessionMessage("ordinary", { sourceMessageId: "chat-1", content: "check" });
    expect(post).toHaveBeenCalledWith("/api/sessions/ordinary/goals", expect.objectContaining({
      kind: "message", sourceMessageId: "chat-1", objective: "check",
    }));
    await expect(request).resolves.toEqual(state);
    expect(post).toHaveBeenCalledOnce();
  });

  it.each(["ordinary", "personal-agent", "personal-agent:other"])("sends %s once even if SSE never opens", async id => {
    vi.useFakeTimers();
    const source = new ControlledEventSource("/stream");
    const create = vi.fn(() => source as unknown as EventSource);
    const post = vi.fn(async () => ({ runId: "current-turn" }));
    const get = vi.fn().mockResolvedValue({ status: "active" });
    const gateway = new AgentHttpGateway({ post, get } as never, {} as never, undefined, create);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    const run = gateway.run("check", id, undefined, undefined, undefined, { profileId: "free" });
    expect(post).toHaveBeenCalledWith("/api/agent/run", { input: "check", sessionId: id, profileId: "free" });
    expect(create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(create).toHaveBeenCalledOnce();
    expect(events).toEqual([expect.objectContaining({ type: "run_admitted" })]);
    get.mockResolvedValue({ status: "completed", metadata: { lastRunResult: { runId: "current-turn" } } });
    await vi.advanceTimersByTimeAsync(1_000);
    await run;
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "done", _ordinaryRecoveredFromSnapshot: true });
    expect(source.close).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers a missed CA completion after a queued turn has already finished", async () => {
    vi.useFakeTimers();
    const source = new ControlledEventSource("/stream");
    const post = vi.fn(async () => ({ runId: "current" }));
    const get = vi.fn()
      .mockResolvedValueOnce({
        status: "completed", history: { hasMore: true }, metadata: { lastRunResult: { runId: "queued" } },
      })
      .mockResolvedValueOnce({
        messages: ["current", "queued"].map(runId => ({ role: "assistant", presentation: { runResult: { runId } } })),
      });
    const gateway = new AgentHttpGateway({ post, get } as never, {} as never, undefined, () => source as unknown as EventSource);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    const run = gateway.run("check", "ordinary");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events).toEqual([
      expect.objectContaining({ type: "run_admitted" }),
      expect.objectContaining({ type: "done", _ordinaryRecoveredFromSnapshot: true }),
    ]);
    await run;
    expect(source.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ordinary", "personal-agent"])("keeps rejected %s requests out of stream and history recovery", async id => {
    vi.useFakeTimers();
    const create = vi.fn();
    const post = vi.fn().mockRejectedValue(new Error("会话不存在"));
    const gateway = new AgentHttpGateway({ post } as never, {} as never, undefined, create);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    await gateway.run("check", id);
    expect(create).not.toHaveBeenCalled();
    expect(events).toEqual([expect.objectContaining({ type: "error", message: "会话不存在" })]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ordinary", "personal-agent"])("ignores a previous %s completion during startup", async id => {
    vi.useFakeTimers();
    const source = new ControlledEventSource("/stream");
    const post = vi.fn(async () => ({ runId: "current" }));
    const get = vi.fn(async () => ({ status: "completed", metadata: { lastRunResult: { runId: "previous" } } }));
    const gateway = new AgentHttpGateway({ post, get } as never, {} as never, undefined, () => source as unknown as EventSource);
    const events: unknown[] = [];
    gateway.onEvent(event => events.push(event));
    const run = gateway.run("check", id);
    await vi.advanceTimersByTimeAsync(1_000);
    const complete = (runId: string) => source.onmessage?.(new MessageEvent("message", {
      data: JSON.stringify({ type: "done", result: { runId }, finalText: runId }),
    }));
    complete("previous");
    expect(source.close).not.toHaveBeenCalled();
    complete("current");
    await run;
    expect(events).toEqual([
      expect.objectContaining({ type: "run_admitted" }),
      expect.objectContaining({ type: "done", finalText: "current" }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an admitted native run pending while its stream waits for a physical slot", async () => {
    vi.useFakeTimers();
    const physical: ControlledEventSource[] = [];
    const pool = new BoundedEventSourcePool({
      maxConnections: 1, leaseMs: 100, yieldMs: 1,
      createEventSource: url => {
        const source = new ControlledEventSource(url);
        physical.push(source);
        queueMicrotask(() => {
          if (source.readyState === 2) return;
          source.readyState = 1;
          source.onopen?.(new Event("open"));
        });
        return source as unknown as EventSource;
      },
    });
    const blocker = pool.open("/api/agent/stream?sessionId=runtime%3Acodex%3Aother&afterSequence=0&afterRunId=other-run");
    await vi.advanceTimersByTimeAsync(1);
    const post = vi.fn(async () => ({ runId: "target-run", snapshotRevision: 0 }));
    const gateway = new AgentHttpGateway({ post } as never, {} as never, undefined, url => pool.open(url));
    const id = "runtime:codex:queued";
    let settled = false;
    const run = gateway.run("queued on the client", id).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledWith("/api/agent/run", { input: "queued on the client", sessionId: id }, { timeoutMs: 8_000 });
    expect(physical).toHaveLength(1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(101);
    const source = physical.find(candidate => new URL(candidate.url, "http://agent.test").searchParams.get("sessionId") === id)!;
    expect(source).toBeDefined();
    expect(settled).toBe(false);
    source.onmessage?.(new MessageEvent("message", {
      lastEventId: "target-run:1",
      data: JSON.stringify({ type: "done", finalText: "completed", _nativeRunId: "target-run", _nativeSequence: 1 }),
    }));
    await run;
    expect(settled).toBe(true);
    expect(source.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(303);
    expect(physical.filter(candidate => new URL(candidate.url, "http://agent.test").searchParams.get("sessionId") === id)).toHaveLength(1);
    blocker.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
