import { rmSync } from "node:fs";
import { getDatabase } from "@agent/core";
import { afterAll, describe, expect, it, vi } from "vitest";

const isolatedAgentData = vi.hoisted(() => {
  const previous = process.env.AGENT_DATA_DIR;
  const directory = `${process.env.TMPDIR || "/tmp"}/agentroam-agent-stream-test-${process.pid}-${crypto.randomUUID()}`;
  process.env.AGENT_DATA_DIR = directory;
  return { directory, previous };
});
import { agentHost } from "../../agent-host";
import { GET } from "./route";

const nativeState = vi.hoisted(() => ({
  snapshot: vi.fn(async (sessionId: string, _afterSequence: number) => ({
    sessionId, runId: "native-run-new", snapshotRevision: 1, events: [], controller: "web",
  })),
  afterSequence: null as number | null,
  subscription: undefined as undefined | { afterRunId: string; onDisconnect: () => void },
  events: [] as Array<{
    runId: string;
    sequence: number;
    event: { type: string; [key: string]: unknown };
  }>,
}));

afterAll(() => {
  getDatabase(isolatedAgentData.directory).close();
  rmSync(isolatedAgentData.directory, { recursive: true, force: true });
  if (isolatedAgentData.previous === undefined) delete process.env.AGENT_DATA_DIR;
  else process.env.AGENT_DATA_DIR = isolatedAgentData.previous;
});

vi.mock("../../../../lib/native-runtime/native-runtime-service", () => ({
  isNativeSessionId: (id: string) => id.startsWith("runtime:"),
  getNativeRuntimeService: () => ({
    snapshot: nativeState.snapshot,
    subscribe: async (
      _sessionId: string,
      afterSequence: number,
      listener: (entry: typeof nativeState.events[number]) => void,
      options: typeof nativeState.subscription,
    ) => {
      nativeState.subscription = options;
      nativeState.afterSequence = afterSequence;
      queueMicrotask(() => nativeState.events.forEach(listener));
      return () => undefined;
    },
  }),
}));

describe("GET /api/agent/stream", () => {
  it("flushes a connection frame after the session subscriber is registered", async () => {
    const session = await agentHost.createSession("stream handshake test");
    const response = await GET(new Request(`http://test/api/agent/stream?sessionId=${session.id}`, {
      headers: { authorization: "Bearer test-token" },
    }));
    const reader = response.body?.getReader();

    const firstChunk = await Promise.race([
      reader?.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stream handshake timed out")), 50)),
    ]);

    expect(firstChunk?.done).toBe(false);
    expect(new TextDecoder().decode(firstChunk?.value)).toBe(": connected\n\n");
    await reader?.cancel();
  });

  it("replays buffered customer-agent events after the refresh cursor", async () => {
    const session = await agentHost.createSession("customer-agent replay test");
    agentHost.resetExternalStream(session.id);
    agentHost.publishExternal(session.id, {
      type: "tool_call",
      toolCall: { id: "call-1", name: "lookup", arguments: {} },
    });
    agentHost.publishExternal(session.id, {
      type: "done",
      finalText: "recovered",
    });

    const response = await GET(new Request(
      `http://test/api/agent/stream?sessionId=${session.id}&afterEventId=0`,
    ));
    const body = await response.text();

    expect(body).toContain("id: 1");
    expect(body).toContain('"type":"tool_call"');
    expect(body).toContain("id: 2");
    expect(body).toContain('"finalText":"recovered"');
  });

  it("closes the customer-agent stream on turn_aborted with its result intact", async () => {
    const session = await agentHost.createSession("aborted SSE");
    const result = { status: "cancelled" as const, reason: "user_cancelled" as const, runId: "ca-stop", durationMs: 12 };
    agentHost.resetExternalStream(session.id);
    agentHost.publishExternal(session.id, { type: "turn_aborted", result });
    const response = await GET(new Request(`http://test/api/agent/stream?sessionId=${session.id}&afterEventId=0`));
    const body = await response.text();
    expect(body).toContain('"type":"turn_aborted"');
    expect(body).toContain(JSON.stringify(result));
  });

  it("closes a single SSE channel after exhausted broker recovery without fabricating a terminal event", async () => {
    nativeState.events = [];
    nativeState.subscription = undefined;
    const response = await GET(new Request("http://test/api/agent/stream?sessionId=runtime:codex:abc"));
    await vi.waitFor(() => expect(nativeState.subscription?.afterRunId).toBe("native-run-new"));
    nativeState.subscription!.onDisconnect();
    expect(await response.text()).toBe(": connected\n\n");
  });

  it("reads only the native cursor and lets the subscription replay from the browser position", async () => {
    nativeState.snapshot.mockClear();
    nativeState.events = [{ runId: "native-run-new", sequence: 1, event: { type: "done" } }];
    const response = await GET(new Request(
      "http://test/api/agent/stream?sessionId=runtime:codex:abc&afterRunId=native-run-new&afterSequence=0",
    ));
    expect(await response.text()).toContain("id: native-run-new:1");
    expect(nativeState.snapshot).toHaveBeenCalledTimes(1);
    expect(nativeState.snapshot).toHaveBeenCalledWith("runtime:codex:abc", Number.MAX_SAFE_INTEGER);
    expect(nativeState.afterSequence).toBe(0);
  });

  it("closes the native stream on turn_aborted and preserves the recorded result", async () => {
    const result = { status: "cancelled", reason: "user_cancelled", runId: "native-run-new", durationMs: 12 };
    nativeState.events = [{ runId: "native-run-new", sequence: 2, event: { type: "turn_aborted", result } }];
    const response = await GET(new Request("http://test/api/agent/stream?sessionId=runtime:codex:abc&afterSequence=0"));
    const body = await response.text();
    expect(body).toContain('"type":"turn_aborted"');
    expect(body).toContain(JSON.stringify(result));
  });

  it("replays a new native run from sequence zero when the browser cursor belongs to an older run", async () => {
    nativeState.afterSequence = null;
    nativeState.events = [
      {
        runId: "native-run-new",
        sequence: 1,
        event: {
          type: "native_subagent_update",
          activity: {
            taskId: "task-1",
            parentToolCallId: "agent-tool",
            description: "Inspect",
            status: "running",
            messages: [{ role: "assistant", content: "Reading" }],
          },
        },
      },
      {
        runId: "native-run-new",
        sequence: 2,
        event: { type: "done", finalText: "recovered" },
      },
    ];
    const response = await GET(new Request(
      "http://test/api/agent/stream?sessionId=runtime:codex:abc&afterRunId=native-run-old&afterSequence=8",
    ));
    const reader = response.body?.getReader();
    const chunks: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const next = await Promise.race([
        reader?.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("native stream timed out")), 50)),
      ]);
      if (next?.done) break;
      chunks.push(new TextDecoder().decode(next?.value));
    }

    expect(nativeState.afterSequence).toBe(0);
    expect(chunks.join("")).toContain("id: native-run-new:1");
    expect(chunks.join("")).toContain('"type":"native_subagent_update"');
    expect(chunks.join("")).toContain('"content":"Reading"');
    expect(chunks.join("")).toContain('"finalText":"recovered"');
    await reader?.cancel();
  });
});

describe("shared browser run stream", () => {
  function request(channels: string[], signal?: AbortSignal) {
    const query = new URLSearchParams();
    for (const channel of channels) query.append("channel", channel);
    return new Request(`http://test/api/agent/stream?${query}`, { signal });
  }

  it("authorizes the entire set before subscribing and bounds fan-out", async () => {
    const subscribe = vi.spyOn(agentHost, "subscribe");
    try {
      expect((await GET(request(["sessionId=a", "sessionId=personal-agent"]))).status).toBe(403);
      expect((await GET(request(Array(33).fill("sessionId=a")))).status).toBe(400);
      expect((await GET(request(["sessionId=a", "channel=nested"]))).status).toBe(400);
      expect(subscribe).not.toHaveBeenCalled();
    } finally { subscribe.mockRestore(); }
  });

  it("replays independent cursors and keeps quiet siblings subscribed after another finishes", async () => {
    const a = "mux-a", b = "mux-b";
    for (const id of [a, b]) {
      agentHost.resetExternalStream(id);
      agentHost.publishExternal(id, { type: "text_chunk", text: "old" });
    }
    agentHost.publishExternal(a, { type: "done", finalText: "A" });
    const response = await GET(request(["sessionId=mux-a&afterEventId=1", "sessionId=mux-b"]));
    agentHost.publishExternal(b, { type: "done", finalText: "B" });
    const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    expect(frames).toEqual([
      { index: 0, type: "ready", id: "1" },
      { index: 0, type: "event", id: "2", event: { type: "done", finalText: "A" } },
      { index: 1, type: "ready", id: "1" },
      { index: 1, type: "event", id: "2", event: { type: "done", finalText: "B" } },
    ]);
  });

  it("releases all subscriptions on abort including a synchronous terminal replay", async () => {
    const controller = new AbortController();
    const stop = vi.fn();
    const subscribe = vi.spyOn(agentHost, "subscribe").mockImplementation((id, fn) => {
      if (id === "first") fn({ type: "done", finalText: "fast" }, 1);
      return stop;
    });
    try {
      const response = await GET(request(["sessionId=first", "sessionId=second"], controller.signal));
      controller.abort();
      await response.text();
      expect(stop).toHaveBeenCalledTimes(2);
    } finally { subscribe.mockRestore(); }
  });
});
