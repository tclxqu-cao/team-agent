import { describe, expect, it, vi } from "vitest";
import { NATIVE_AGENT_TYPES, type AgentEvent } from "@agent/core";
import { decodeUnifiedSessionId, encodeUnifiedSessionId } from "./session-id.js";
import type {
  AgentRuntimeAdapter,
  AgentType,
  UnifiedSessionDetail,
  UnifiedSessionSummary,
} from "../types.js";
import { RuntimeSessionError } from "../types.js";
import { NativeStdioChannel } from "../transport/native-stdio-channel.js";
import { UnifiedSessionService } from "./unified-session-service.js";

describe("composer predictions", () => {
  it("delegates by session to any capable adapter, without falling back to a different engine", async () => {
    const openCode = adapter("opencode", []);
    const codex = adapter("codex", []);
    openCode.requestComposerPrediction = vi.fn(async () => "下一句");
    codex.requestComposerPrediction = vi.fn(async () => "other");
    const service = new UnifiedSessionService([openCode, codex, adapter("grok", [])], async () => []);
    await expect(service.requestComposerPrediction(encodeUnifiedSessionId("opencode", "ses_1"), "msg")).resolves.toBe("下一句");
    expect(openCode.requestComposerPrediction).toHaveBeenCalledWith("ses_1", "msg");
    await expect(service.requestComposerPrediction(encodeUnifiedSessionId("grok", "other"), "msg")).resolves.toBeNull();
    expect(codex.requestComposerPrediction).not.toHaveBeenCalled();
  });
});

describe("independent live discovery", () => {
  it("publishes fast Agents while a slow Agent is still pending, and coalesces refreshes", async () => {
    const codex = adapter("codex", [summary("codex", "new", "/repo", "2026-11-17", { status: "running" })]);
    const slow = adapter("qoder", []);
    let release!: (sessions: UnifiedSessionSummary[]) => void;
    slow.discoverSessions = vi.fn(() => new Promise<UnifiedSessionSummary[]>(resolve => { release = resolve; }));
    const service = new UnifiedSessionService([codex, slow], async () => []);
    await service.liveSessions();
    await vi.waitFor(async () => expect((await service.liveSessions()).agentTypes).toContain("codex"));
    const partial = await service.liveSessions();
    expect(partial.sessions.map(session => session.nativeSessionId)).toEqual(["new"]);
    expect(partial.agentTypes).not.toContain("qoder");
    expect(slow.discoverSessions).toHaveBeenCalledTimes(1);
    release([summary("qoder", "external", "/repo", "2026-11-17", { status: "running" })]);
    await vi.waitFor(async () => expect((await service.liveSessions()).sessions).toHaveLength(2));
    expect(codex.discoverSessions).toHaveBeenCalledTimes(1);
  });

  it("notices external creation and completion after the live interval without clearing history caches", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      const codex = adapter("codex", []);
      const service = new UnifiedSessionService([codex], async () => []);
      await service.list();
      vi.mocked(codex.discoverSessions).mockResolvedValue([summary("codex", "external", "/repo", "2026-11-17", { status: "running" })]);
      clock.mockReturnValue(102_001);
      await service.liveSessions();
      await vi.waitFor(async () => expect((await service.liveSessions()).sessions[0]?.status).toBe("running"));
      vi.mocked(codex.discoverSessions).mockResolvedValue([summary("codex", "external", "/repo", "2026-11-17")]);
      clock.mockReturnValue(104_002);
      await service.liveSessions();
      await vi.waitFor(async () => expect((await service.liveSessions()).sessions[0]?.status).toBe("idle"));
    } finally { clock.mockRestore(); }
  });
});

describe("session catalog failure isolation", () => {
  it("keeps a healthy Agent usable when another Agent's process exits during discovery", async () => {
    const child = new NativeStdioChannel({
      command: process.execPath,
      args: ["-e", "process.stdin.once('data', () => process.exit(17))"],
      responseKey: packet => String(packet.id),
    });
    const crashed = adapter("zcode", []);
    vi.mocked(crashed.discoverSessions).mockImplementation(async () => {
      await child.request("discovery", { id: "discovery", method: "session/list" });
      return [];
    });
    const session = summary("codex", "ready", "/repo", "2026-12-24");
    const service = new UnifiedSessionService([crashed, adapter("codex", [session])], async () => []);
    try {
      await expect(service.refresh()).resolves.toEqual([session]);
      expect(service.getCachedHealth()).toMatchObject([
        { agentType: "zcode", available: false, error: "Native CLI exited (17)" },
      ]);
      await expect(drain(service.run(session.id, "continue"))).resolves.toEqual([
        { type: "done", finalText: "ok" },
      ]);
    } finally { await child.dispose(); }
  });

  it.each(NATIVE_AGENT_TYPES)(
    "bounds a cold catalog refresh when %s never returns, while Customer Agent remains usable",
    async agentType => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const session = summary("customer-agent", "ca-1", "/repo", "2026-12-24");
        const healthy = adapter("customer-agent", [session]);
        const stalled = adapter(agentType, []);
        vi.mocked(stalled.discoverSessions).mockImplementation(() => new Promise(() => {}));
        const service = new UnifiedSessionService([stalled, healthy], async () => []);

        const returned = vi.fn();
        void service.refresh().then(returned);
        void service.list().then(returned);
        await vi.advanceTimersByTimeAsync(0);
        expect(stalled.discoverSessions).toHaveBeenCalledOnce();
        await expect(drain(service.run(session.id, "continue"))).resolves.toEqual([
          { type: "done", finalText: "ok" },
        ]);

        await vi.advanceTimersByTimeAsync(2_000);
        expect(returned).toHaveBeenCalledTimes(2);
        expect(returned).toHaveBeenCalledWith([session]);
        expect(warn).toHaveBeenCalledWith("[native-runtime] session discovery timed out", expect.objectContaining({
          agentType,
        }));
        await expect(service.refresh()).resolves.toEqual([session]);
        expect(stalled.discoverSessions).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("preserves a timed-out Agent's cached sessions and picks up a late successful result", async () => {
    vi.useFakeTimers();
    try {
      const oldSession = summary("zcode", "old", "/repo", "2026-12-23");
      const newSession = summary("zcode", "new", "/repo", "2026-12-24");
      const healthySession = summary("codex", "healthy", "/repo", "2026-12-24");
      const zcode = adapter("zcode", [oldSession]);
      const codex = adapter("codex", []);
      const service = new UnifiedSessionService([codex, zcode], async () => []);
      await expect(service.list()).resolves.toEqual([oldSession]);

      let release!: (sessions: UnifiedSessionSummary[]) => void;
      vi.mocked(zcode.discoverSessions).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      vi.mocked(codex.discoverSessions).mockResolvedValue([healthySession]);
      const refreshed = service.refresh();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(refreshed).resolves.toEqual([healthySession, oldSession]);
      await expect(service.list()).resolves.toEqual([healthySession, oldSession]);

      release([newSession]);
      await vi.advanceTimersByTimeAsync(0);
      await expect(service.list()).resolves.toEqual([healthySession, newSession]);
      expect(zcode.discoverSessions).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("retries a stalled Agent independently and discards its superseded result", async () => {
    vi.useFakeTimers();
    try {
      const oldSession = summary("qoder", "old", "/repo", "2026-12-23");
      const newSession = summary("qoder", "new", "/repo", "2026-12-24");
      const qoder = adapter("qoder", [newSession]);
      const codex = adapter("codex", []);
      let release!: (sessions: UnifiedSessionSummary[]) => void;
      vi.mocked(qoder.discoverSessions).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      const service = new UnifiedSessionService([qoder, codex], async () => []);
      const first = service.list();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(first).resolves.toEqual([]);

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(service.list()).resolves.toEqual([newSession]);
      release([oldSession]);
      await vi.advanceTimersByTimeAsync(0);
      await expect(service.list()).resolves.toEqual([newSession]);
      expect(qoder.discoverSessions).toHaveBeenCalledTimes(2);
      expect(codex.discoverSessions).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("includes an Agent that finishes within the discovery budget", async () => {
    vi.useFakeTimers();
    try {
      const session = summary("codex", "ready", "/repo", "2026-12-24");
      const codex = adapter("codex", []);
      vi.mocked(codex.discoverSessions).mockImplementation(() => new Promise(resolve => {
        setTimeout(() => resolve([session]), 1_500);
      }));
      const service = new UnifiedSessionService([codex], async () => []);
      const refreshed = service.refresh();
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(refreshed).resolves.toEqual([session]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

interface AdapterOverrides {
  events?: AgentEvent[];
  runError?: unknown;
  occupancy?: Record<string, UnifiedSessionSummary["occupancy"]>;
  canResume?: Record<string, boolean>;
  sessions?: UnifiedSessionSummary[];
  health?: Partial<Record<AgentType, unknown>>;
  supportsArchive?: boolean;
  supportsDelete?: boolean;
  forkResult?: UnifiedSessionSummary;
  steerResult?: boolean;
}

function summary(
  agentType: AgentType,
  nativeSessionId: string,
  cwd: string,
  updated: string,
  overrides: Partial<UnifiedSessionSummary> = {},
): UnifiedSessionSummary {
  return {
    id: agentType === "customer-agent" ? nativeSessionId : encodeUnifiedSessionId(agentType, nativeSessionId),
    agentType,
    nativeSessionId,
    title: nativeSessionId,
    cwd,
    created: updated,
    updated,
    status: "idle",
    occupancy: "available",
    sourceLabel: agentType,
    canResume: true,
    canDelete: agentType === "customer-agent",
    ...overrides,
  };
}

function detail(from: UnifiedSessionSummary): UnifiedSessionDetail {
  return { ...from, messages: [], events: [] };
}

function adapter(agentType: AgentType, discovered: UnifiedSessionSummary[], overrides: AdapterOverrides = {}): AgentRuntimeAdapter {
  const sessions = overrides.sessions ?? discovered;
  const build = {
    agentType,
    runAdmissionMode: agentType === "codex" ? "adapter-writer-lock" : agentType === "zcode" ? "external-guidance" : undefined,
    health: vi.fn(async () => {
      if (overrides.health && agentType in overrides.health) {
        const value = overrides.health[agentType];
        if (value instanceof Error) throw value;
      }
      return { agentType, available: true, label: agentType };
    }),
    discoverSessions: vi.fn(async () => discovered),
    getSession: vi.fn(async (id: string) => {
      const found = sessions.find((session) => session.nativeSessionId === id);
      if (!found) {
        throw new Error(`missing session ${id}`);
      }
      return detail({
        ...found,
        ...(overrides.occupancy?.[id] ? { occupancy: overrides.occupancy[id]! } : {}),
        ...(overrides.canResume?.[id] !== undefined ? { canResume: overrides.canResume[id]! } : {}),
      });
    }),
    getSessionWatchPath: vi.fn(async (id: string) => `/sessions/${id}.jsonl`),
    create: vi.fn(async () => discovered[0]),
    async *run(): AsyncIterable<AgentEvent> {
      if (overrides.runError) throw overrides.runError;
      for (const event of overrides.events ?? [{ type: "done", finalText: "ok" }]) yield event;
    },
    ...(overrides.steerResult !== undefined
      ? { steer: vi.fn(async () => overrides.steerResult!) }
      : {}),
    abort: vi.fn(async () => undefined),
    answerQuestion: vi.fn(async () => false),
    ...(overrides.forkResult ? { fork: vi.fn(async () => overrides.forkResult!) } : {}),
    ...(overrides.supportsArchive ? { archiveSession: vi.fn(async () => undefined) } : {}),
    ...(overrides.supportsDelete === false ? {} : { delete: vi.fn(async () => undefined) }),
    dispose: vi.fn(async () => undefined),
  };
  return build as unknown as AgentRuntimeAdapter;
}

describe("UnifiedSessionService", () => {
  it("restores Copilot approvals on latest history pages and forwards durable steering IDs", async () => {
    const native = summary("copilot", "ahp-session:/earth", "/repo", "2026-11-03T14:50:48Z", { status: "running" });
    const copilot = adapter("copilot", [native], { steerResult: true });
    const pending: AgentEvent = { type: "ask_user", questionId: "copilot:cdn", question: "Allow CDN check?" };
    copilot.getSession = vi.fn(async () => ({ ...detail(native), events: [pending] }));
    const service = new UnifiedSessionService([copilot], async () => []);
    expect((await service.get(native.id, { limit: 50 })).events).toEqual([pending]);
    expect((await service.get(native.id, { limit: 50, view: "core" })).events).toEqual([pending]);
    await expect(service.steer(native.id, "follow up", "queue-id")).resolves.toBe(true);
    expect(copilot.steer).toHaveBeenCalledWith(native.nativeSessionId, "follow up", "queue-id");
  });

  it("uses fresh summary-only admission metadata when the adapter supports it", async () => {
    const session = summary("opencode", "ses_1", "/repo", "2026-01-02T00:00:00.000Z");
    const opencode = adapter("opencode", [session]);
    opencode.getSessionSummary = vi.fn(async () => session);
    opencode.getSession = vi.fn(async () => { throw new Error("terminated reading history"); });
    const service = new UnifiedSessionService([opencode], async () => [{ id: "root", description: "/repo" }]);

    await expect(service.getRunSummary(session.id)).resolves.toMatchObject({ ...session, projectId: "root" });
    await expect(drain(service.run(session.id, "continue"))).resolves.toEqual([{ type: "done", finalText: "ok" }]);
    expect(opencode.getSession).not.toHaveBeenCalled();
    expect(opencode.getSessionSummary).toHaveBeenCalledTimes(2);

    opencode.getSessionSummary = vi.fn(async () => ({ ...session, canResume: false, occupancy: "owned-externally" as const }));
    await expect(drain(service.run(session.id, "continue"))).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
    expect(opencode.getSession).not.toHaveBeenCalled();
  });

  it("does not fall back to a stale transcript when summary admission fails", async () => {
    const session = summary("opencode", "ses_1", "/repo", "2026-01-02T00:00:00.000Z");
    const opencode = adapter("opencode", [session]);
    opencode.getSessionSummary = vi.fn(async () => { throw new Error("fetch failed"); });
    const service = new UnifiedSessionService([opencode], async () => []);
    await expect(service.getRunSummary(session.id)).rejects.toThrow("fetch failed");
    await expect(drain(service.run(session.id, "continue"))).rejects.toThrow("fetch failed");
    expect(opencode.getSession).not.toHaveBeenCalled();
  });

  it("resolves transcript watch paths through the owning adapter", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const service = new UnifiedSessionService([codex], async () => []);

    await expect(service.getSessionWatchPath(encodeUnifiedSessionId("codex", "cx-1")))
      .resolves.toBe("/sessions/cx-1.jsonl");
    expect(codex.getSessionWatchPath).toHaveBeenCalledWith("cx-1");
  });

  it("isolates runtime discovery failures, sorts results, and matches the most specific project", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo/packages/app", "2026-01-03T00:00:00.000Z")]);
    const claude = adapter("claude-code", []);
    claude.discoverSessions = vi.fn(async () => { throw new Error("unavailable"); });
    const service = new UnifiedSessionService([ca, codex, claude], async () => [
      { id: "root", description: "/repo" },
      { id: "app", description: "/repo/packages/app" },
    ]);

    const sessions = await service.list();
    expect(sessions.map((session) => session.nativeSessionId)).toEqual(["cx-1", "ca-1"]);
    expect(sessions[0].projectId).toBe("app");
    expect(sessions[1].projectId).toBe("root");
  });

  it("routes an encoded ID to exactly one adapter", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const service = new UnifiedSessionService([ca, codex], async () => []);

    const events: AgentEvent[] = [];
    for await (const event of service.run(encodeUnifiedSessionId("codex", "cx-1"), "hello")) events.push(event);
    expect(events).toEqual([{ type: "done", finalText: "ok" }]);
    expect(codex.getSession).toHaveBeenCalledWith("cx-1");
    expect(ca.getSession).not.toHaveBeenCalled();
  });

  it("invalidates cached Codex discovery after compatibility settles", async () => {
    const primary = summary("codex", "cx-primary", "/repo", "2026-01-02T00:00:00.000Z");
    let status: "checking" | "direct" = "checking";
    const codex = adapter("codex", [primary]);
    codex.discoverSessions = vi.fn(async () => [primary, summary(
      "codex", "cx-supplemental", "/repo", "2026-01-01T00:00:00.000Z", {
        canResume: status === "direct",
        compatibility: { status, readerVersion: "0.153.0" },
      },
    )]);
    const service = new UnifiedSessionService([codex], async () => []);

    expect((await service.list()).find((session) => session.nativeSessionId === "cx-supplemental")?.compatibility?.status)
      .toBe("checking");
    status = "direct";
    service.invalidateSessionCatalog("codex");

    expect((await service.list()).find((session) => session.nativeSessionId === "cx-supplemental")?.compatibility?.status)
      .toBe("direct");
    expect(codex.discoverSessions).toHaveBeenCalledTimes(2);
  });

  it("reuses the complete detail cache for older-page projection", async () => {
    const codexSession = summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z");
    const codex = adapter("codex", [codexSession]);
    const service = new UnifiedSessionService([codex], async () => []);

    await service.getUnpaginated(codexSession.id);
    await service.getUnpaginated(codexSession.id, true);

    expect(codex.getSession).toHaveBeenCalledTimes(1);
  });

  it("refreshes latest history while reusing its detail for the index and older page", async () => {
    const codexSession = summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z");
    const codex = adapter("codex", [codexSession]);
    codex.getSession = vi.fn(async (): Promise<UnifiedSessionDetail> => ({
      ...detail(codexSession),
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "second" },
        { role: "assistant", content: "second answer" },
      ],
    }));
    const service = new UnifiedSessionService([codex], async () => []);

    const firstPage = await service.get(codexSession.id, { limit: 2 });
    const index = await service.getQueryIndex(codexSession.id);
    await service.get(codexSession.id, { limit: 2 });
    await service.get(codexSession.id, {
      before: firstPage.history?.olderCursor ?? undefined,
      limit: 2,
    });

    expect(index.entries.map((entry) => entry.preview)).toEqual(["first", "second"]);
    expect(codex.getSession).toHaveBeenCalledTimes(2);
  });

  it("forwards image data URLs to the owning adapter in upload order", async () => {
    const codexSession = summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z");
    const codex = adapter("codex", [codexSession]);
    const run = vi.fn(async function* (
      _nativeSessionId: string,
      _input: string,
      _images?: string[],
    ): AsyncIterable<AgentEvent> {
      yield { type: "done", finalText: "ok" };
    });
    codex.run = run;
    const service = new UnifiedSessionService([codex], async () => []);
    const images = ["data:image/png;base64,first", "data:image/jpeg;base64,second"];

    await drain(service.run(codexSession.id, "inspect", images));

    expect(run).toHaveBeenCalledWith("cx-1", "inspect", images, undefined, undefined);
  });

  it("forks through the owning adapter and invalidates discovery", async () => {
    const source = summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z");
    const forked = summary("codex", "cx-fork", "/repo", "2026-01-03T00:00:00.000Z");
    const codex = adapter("codex", [source], { forkResult: forked });
    const service = new UnifiedSessionService([codex], async () => []);
    await service.list();

    await expect(service.fork(source.id)).resolves.toEqual(forked);
    await service.list();

    expect(codex.fork).toHaveBeenCalledWith("cx-1");
    expect(codex.discoverSessions).toHaveBeenCalledTimes(2);
  });

  it("rejects forks for runtimes without fork support", async () => {
    const claudeSession = summary("claude-code", "cc-1", "/repo", "2026-01-02T00:00:00.000Z");
    const claude = adapter("claude-code", [claudeSession]);
    const service = new UnifiedSessionService([claude], async () => []);

    await expect(service.fork(claudeSession.id)).rejects.toMatchObject({
      code: "OPERATION_NOT_SUPPORTED",
    });
  });

  it("keeps healthy runtimes listing when one discovery fails", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const claude = adapter("claude-code", []);
    claude.discoverSessions = vi.fn(async () => { throw new Error("claude exploded"); });

    const service = new UnifiedSessionService([ca, codex, claude], async () => []);
    await service.health();

    const sessions = await service.list();
    expect(sessions.map((session) => session.nativeSessionId)).toEqual(["cx-1", "ca-1"]);
    expect(service.getCachedHealth().find((entry) => entry.agentType === "claude-code")).toMatchObject({
      available: false,
      error: "claude exploded",
    });
  });

  it("records health failures per runtime without hiding healthy ones", async () => {
    const ca = adapter("customer-agent", [], { health: { "customer-agent": new Error("no cli") } });
    const codex = adapter("codex", []);
    const service = new UnifiedSessionService([ca, codex], async () => []);

    const health = await service.health();

    expect(health.find((entry) => entry.agentType === "customer-agent")).toMatchObject({
      available: false,
      error: "no cli",
    });
    expect(health.find((entry) => entry.agentType === "codex")?.available).toBe(true);
  });

  it("leaves sessions without a matching project unassigned", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/somewhere/else", "2026-01-01T00:00:00.000Z")]);
    const service = new UnifiedSessionService([codex], async () => [{ id: "root", description: "/repo" }]);

    const [session] = await service.list();

    expect(session.projectId).toBeUndefined();
  });

  it("does not treat a sibling directory prefix as a project match", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo-other/app", "2026-01-01T00:00:00.000Z")]);
    const service = new UnifiedSessionService([codex], async () => [{ id: "root", description: "/repo" }]);

    const [session] = await service.list();

    expect(session.projectId).toBeUndefined();
  });

  it("filters by project and lists child sessions", async () => {
    const sessions = [
      summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z"),
      summary("customer-agent", "ca-2", "/repo", "2026-01-02T00:00:00.000Z", { parentSessionId: "ca-1" }),
    ];
    const ca = adapter("customer-agent", sessions);
    const service = new UnifiedSessionService([ca], async () => [{ id: "root", description: "/repo" }]);

    await expect(service.list("root")).resolves.toHaveLength(2);
    await expect(service.list("missing")).resolves.toHaveLength(0);
    await expect(service.listChildren("ca-1")).resolves.toEqual([
      expect.objectContaining({ nativeSessionId: "ca-2" }),
    ]);
  });

  it("refreshes a cached discovery result", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const service = new UnifiedSessionService([ca], async () => []);

    await service.list();
    ca.discoverSessions = vi.fn(async () => [
      summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z"),
      summary("customer-agent", "ca-2", "/repo", "2026-01-02T00:00:00.000Z"),
    ]);

    await expect(service.list()).resolves.toHaveLength(1);
    await expect(service.refresh()).resolves.toHaveLength(2);
  });

  it("treats a legacy customer-agent UUID as its own runtime", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const service = new UnifiedSessionService([ca, codex], async () => []);

    expect(service.agentTypeFor("ca-1")).toBe("customer-agent");
    expect(decodeUnifiedSessionId("ca-1")).toEqual({ agentType: "customer-agent", nativeSessionId: "ca-1" });

    for await (const _event of service.run("ca-1", "legacy call")) void _event;
    expect(ca.getSession).toHaveBeenCalledWith("ca-1");
    expect(codex.getSession).not.toHaveBeenCalled();
  });

  it("refuses to run a non-codex session owned by another client", async () => {
    const claude = adapter("claude-code", [
      summary("claude-code", "cc-1", "/repo", "2026-01-01T00:00:00.000Z", {
        occupancy: "owned-externally",
        canResume: false,
      }),
    ]);
    const service = new UnifiedSessionService([claude], async () => []);

    await expect(
      drain(service.run(encodeUnifiedSessionId("claude-code", "cc-1"), "hello")),
    ).rejects.toMatchObject({ name: "RuntimeSessionError", code: "SESSION_OCCUPIED" });

    const sessions = await service.list();
    expect(sessions[0].canResume).toBe(false);
  });

  it("attempts the takeover run for an occupied codex session", async () => {
    const codex = adapter("codex", [
      summary("codex", "cx-1", "/repo", "2026-01-01T00:00:00.000Z", {
        occupancy: "owned-externally",
        canResume: false,
      }),
    ]);
    const service = new UnifiedSessionService([codex], async () => []);

    // Codex occupancy is advisory; the app-server writer lock decides, so the
    // service must hand the run to the adapter instead of refusing upfront.
    await expect(
      drain(service.run(encodeUnifiedSessionId("codex", "cx-1"), "hello")),
    ).resolves.toEqual([{ type: "done", finalText: "ok" }]);
  });

  it("refuses concurrent runs of the same session", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-01T00:00:00.000Z")], {
      events: [{ type: "text_chunk", text: "slow" }],
    });
    const service = new UnifiedSessionService([codex], async () => []);
    const id = encodeUnifiedSessionId("codex", "cx-1");

    const iterator = service.run(id, "first")[Symbol.asyncIterator]();
    await iterator.next();

    await expect(drain(service.run(id, "second"))).rejects.toMatchObject({
      name: "RuntimeSessionError",
      code: "SESSION_ALREADY_RUNNING",
    });

    await iterator.return?.();
    await expect(drain(service.run(id, "third"))).resolves.toEqual([{ type: "text_chunk", text: "slow" }]);
  });

  it("routes steering only while a supported runtime run is active", async () => {
    const claude = adapter(
      "claude-code",
      [summary("claude-code", "cc-1", "/repo", "2026-01-01T00:00:00.000Z")],
      { events: [{ type: "text_chunk", text: "slow" }], steerResult: true },
    );
    const service = new UnifiedSessionService([claude], async () => []);
    const id = encodeUnifiedSessionId("claude-code", "cc-1");

    await expect(service.steer(id, "before run")).resolves.toBe(false);
    const iterator = service.run(id, "start")[Symbol.asyncIterator]();
    await iterator.next();
    await expect(service.steer(id, "guide now")).resolves.toBe(true);
    expect(claude.steer).toHaveBeenCalledWith("cc-1", "guide now");
    await iterator.return?.();
  });

  it("rejects steering for runtimes without a steering adapter", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const service = new UnifiedSessionService([codex], async () => []);

    await expect(service.steer(encodeUnifiedSessionId("codex", "cx-1"), "guide"))
      .rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
  });

  it("routes image steering only to an adapter that declares image support", async () => {
    const claude = { ...adapter("claude-code", [summary("claude-code", "cc-1", "/repo", "2026-01-01")], {
      events: [{ type: "text_chunk" as const, text: "working" }], steerResult: true,
    }), supportsImageSteering: true };
    const service = new UnifiedSessionService([claude], async () => []);
    const id = encodeUnifiedSessionId("claude-code", "cc-1");
    const running = service.run(id, "start")[Symbol.asyncIterator](); await running.next();
    const images = ["data:image/png;base64,iVBORw0KGgoB"];
    try {
      await expect(service.steer(id, "inspect", undefined, images)).resolves.toBe(true);
      expect(claude.steer).toHaveBeenCalledWith("cc-1", "inspect", undefined, images);
      claude.supportsImageSteering = false;
      await expect(service.steer(id, "inspect", undefined, images)).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
      expect(claude.steer).toHaveBeenCalledTimes(1);
    } finally { await running.return?.(); }
  });

  it("routes deletion through both native and customer-agent adapters", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")], {
      supportsDelete: true,
    });
    const service = new UnifiedSessionService([ca, codex], async () => []);

    await expect(service.delete(encodeUnifiedSessionId("codex", "cx-1"))).resolves.toBeUndefined();
    expect(codex.delete).toHaveBeenCalledWith("cx-1");

    await expect(service.delete("ca-1")).resolves.toBeUndefined();
    expect(ca.delete).toHaveBeenCalledWith("ca-1");
  });

  it("archives through the owning adapter using the native ID and invalidates discovery", async () => {
    const codexSession = summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z");
    const codex = adapter("codex", [codexSession], { supportsArchive: true });
    const service = new UnifiedSessionService([codex], async () => []);
    await service.list();

    await expect(service.archive(codexSession.id)).resolves.toBeUndefined();
    await service.list();

    expect(codex.archiveSession).toHaveBeenCalledWith("cx-1");
    expect(codex.discoverSessions).toHaveBeenCalledTimes(2);
  });

  it("rejects archive when the owning adapter does not support it", async () => {
    const claudeSession = summary("claude-code", "cc-1", "/repo", "2026-01-02T00:00:00.000Z");
    const claude = adapter("claude-code", [claudeSession]);
    const service = new UnifiedSessionService([claude], async () => []);

    await expect(service.archive(claudeSession.id)).rejects.toMatchObject({
      code: "OPERATION_NOT_SUPPORTED",
    });
  });

  it("rejects archiving a session while AgentRoam is running it", async () => {
    const codexSession = summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z");
    const codex = adapter("codex", [codexSession], {
      events: [{ type: "text_chunk", text: "slow" }],
      supportsArchive: true,
    });
    const service = new UnifiedSessionService([codex], async () => []);
    const iterator = service.run(codexSession.id, "keep running")[Symbol.asyncIterator]();
    await iterator.next();

    await expect(service.archive(codexSession.id)).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
    expect(codex.archiveSession).not.toHaveBeenCalled();
    await iterator.return?.();
  });

  it("rejects deleting a session while AgentRoam is running it", async () => {
    const ca = adapter("customer-agent", [
      summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z"),
    ], { events: [{ type: "text_chunk", text: "slow" }] });
    const service = new UnifiedSessionService([ca], async () => []);
    const iterator = service.run("ca-1", "keep running")[Symbol.asyncIterator]();
    await iterator.next();

    await expect(service.delete("ca-1")).rejects.toMatchObject({ code: "SESSION_OCCUPIED" });
    expect(ca.delete).not.toHaveBeenCalled();
    await iterator.return?.();
  });

  it("validates create payloads per runtime", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const service = new UnifiedSessionService([ca, codex], async () => []);

    await expect(service.create({ title: "x", cwd: "/repo", agentType: "codex" })).resolves.toBeDefined();
    await expect(service.create({ title: "x", cwd: "", agentType: "codex" })).rejects.toMatchObject({
      code: "INVALID_SESSION_ID",
    });
    await expect(service.create({ title: "x", cwd: "/repo", agentType: "claude-code" })).rejects.toMatchObject({
      code: "RUNTIME_UNAVAILABLE",
    });
    await expect(service.create({ title: "x", cwd: "", agentType: "customer-agent" })).resolves.toBeDefined();
  });

  it("invalidates discovery after create and delete", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const service = new UnifiedSessionService([ca], async () => []);

    await expect(service.list()).resolves.toHaveLength(1);
    await service.create({ title: "new", cwd: "/repo", agentType: "customer-agent" });
    ca.discoverSessions = vi.fn(async () => [
      summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z"),
      summary("customer-agent", "ca-2", "/repo", "2026-01-02T00:00:00.000Z"),
    ]);

    await expect(service.list()).resolves.toHaveLength(2);
  });

  it("restores persisted drafts through their owning adapter", () => {
    const draft = summary("claude-code", "cc-draft", "/repo", "2026-01-03T00:00:00.000Z");
    const claude = adapter("claude-code", []);
    claude.restoreDraft = vi.fn();
    const service = new UnifiedSessionService([claude], async () => []);

    service.restoreDrafts([draft]);

    expect(claude.restoreDraft).toHaveBeenCalledWith(draft);
  });

  it.each([true, false])("answers a recognized question at its owning adapter when it returns %s", async (resolved) => {
    const claude = adapter("claude-code", []);
    const codex = adapter("codex", []);
    const copilot = adapter("copilot", []);
    const questionId = "codex:thread:async:item:0";
    const answer = { answer: "允许一次" };
    codex.questionRoute = (id) => id === questionId ? "native-with-receipt" : undefined;
    codex.answerQuestion = vi.fn(async () => resolved);
    const service = new UnifiedSessionService([claude, codex, copilot], async () => []);

    expect(service.questionRoute(questionId)).toBe("native-with-receipt");
    await expect(service.answerQuestion(questionId, answer)).resolves.toBe(resolved);
    expect(codex.answerQuestion).toHaveBeenCalledWith(questionId, answer);
    expect(codex.answerQuestion).toHaveBeenCalledTimes(1);
    expect(claude.answerQuestion).not.toHaveBeenCalled();
    expect(copilot.answerQuestion).not.toHaveBeenCalled();
  });

  it("polls adapters for legacy question IDs and stops at the first hit", async () => {
    const ca = adapter("customer-agent", []);
    const codex = adapter("codex", []);
    (codex.answerQuestion as any) = vi.fn(async () => true);
    const service = new UnifiedSessionService([ca, codex], async () => []);

    await expect(service.answerQuestion("q-1", { answer: "允许一次" })).resolves.toBe(true);
    expect(ca.answerQuestion).toHaveBeenCalledWith("q-1", { answer: "允许一次" });
    expect(codex.answerQuestion).toHaveBeenCalledTimes(1);
  });

  it("routes abort to one session and falls back to every runtime", async () => {
    const ca = adapter("customer-agent", [summary("customer-agent", "ca-1", "/repo", "2026-01-01T00:00:00.000Z")]);
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const service = new UnifiedSessionService([ca, codex], async () => []);

    await service.abort(encodeUnifiedSessionId("codex", "cx-1"));
    expect(codex.abort).toHaveBeenCalledWith("cx-1");
    expect(ca.abort).not.toHaveBeenCalled();

    await service.abort();
    expect(ca.abort).toHaveBeenCalledWith("");
    expect(codex.abort).toHaveBeenCalledWith("");
  });

  it("releases only Codex sessions through their owning adapter", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    codex.release = vi.fn(async () => undefined);
    const service = new UnifiedSessionService([codex], async () => []);

    await service.release(encodeUnifiedSessionId("codex", "cx-1"));

    expect(codex.release).toHaveBeenCalledWith("cx-1");
  });

  it("passes runtime events through untouched and disposes every adapter", async () => {
    const events: AgentEvent[] = [
      { type: "text_chunk", text: "a" },
      { type: "tool_call", toolCall: { id: "t1", name: "Bash", arguments: {} } },
      { type: "done", finalText: "a" },
    ];
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-01T00:00:00.000Z")], { events });
    const service = new UnifiedSessionService([codex], async () => []);

    await expect(drain(service.run(encodeUnifiedSessionId("codex", "cx-1"), "go"))).resolves.toEqual(events);

    await service.dispose();
    expect(codex.dispose).toHaveBeenCalled();
  });

  it("reports the owning runtime for encoded identifiers", () => {
    const service = new UnifiedSessionService([], async () => []);

    expect(service.agentTypeFor(encodeUnifiedSessionId("codex", "cx-1"))).toBe("codex");
    expect(service.agentTypeFor(encodeUnifiedSessionId("claude-code", "cc-1"))).toBe("claude-code");
    expect(service.agentTypeFor(encodeUnifiedSessionId("customer-agent", "ca-1"))).toBe("customer-agent");
  });
});

async function drain(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe("UnifiedSessionService.listModels", () => {
  it("forwards to the owning adapter", async () => {
    const codex = adapter("codex", []);
    (codex as unknown as Record<string, unknown>).listModels = vi.fn(async () => [{ id: "gpt-5.6-sol" }]);
    const service = new UnifiedSessionService([codex], async () => []);

    await expect(service.listModels("codex")).resolves.toEqual([{ id: "gpt-5.6-sol" }]);
    expect(codex.listModels).toHaveBeenCalled();
  });

  it("reports OPERATION_NOT_SUPPORTED for runtimes without a model list", async () => {
    const codex = adapter("codex", []);
    const service = new UnifiedSessionService([codex], async () => []);

    await expect(service.listModels("codex")).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    await expect(service.listModels("customer-agent")).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
  });
});

describe("UnifiedSessionService paged history routing", () => {
  function pagedAdapter() {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const pagedDetail = {
      ...summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z"),
      messages: [],
      events: [],
      history: { nextCursor: "history.v1.8", hasMore: true, pageSize: 2, totalItems: 10 },
    };
    (codex as unknown as Record<string, unknown>).getSessionPaged = vi.fn(async () => pagedDetail);
    return codex;
  }

  it("routes latest and older windowed queries to the adapter paged path", async () => {
    const codex = pagedAdapter();
    const service = new UnifiedSessionService([codex], async () => []);
    const id = encodeUnifiedSessionId("codex", "cx-1");

    await service.get(id, { limit: 2 });
    await service.get(id, { before: "history.v1.8", limit: 2 });
    expect(codex.getSessionPaged).toHaveBeenCalledTimes(2);
    expect(codex.getSession).not.toHaveBeenCalled();
  });

  it("keeps no-query reads on the legacy full path", async () => {
    const codex = pagedAdapter();
    const service = new UnifiedSessionService([codex], async () => []);

    await service.get(encodeUnifiedSessionId("codex", "cx-1"));
    expect(codex.getSessionPaged).not.toHaveBeenCalled();
    expect(codex.getSession).toHaveBeenCalledWith("cx-1");
  });

  it("falls back to the legacy full read when paging is unsupported", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    (codex as unknown as Record<string, unknown>).getSessionPaged = vi.fn(async () => {
      throw new RuntimeSessionError("no paging", "OPERATION_NOT_SUPPORTED");
    });
    const service = new UnifiedSessionService([codex], async () => []);

    const detail = await service.get(encodeUnifiedSessionId("codex", "cx-1"), { limit: 50 });
    expect(codex.getSession).toHaveBeenCalledWith("cx-1");
    expect(detail.messages).toEqual([]);
  });

  it("never substitutes a transcript page for an unsupported Codex turn trace", async () => {
    const codex = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    const service = new UnifiedSessionService([codex], async () => []);
    const id = encodeUnifiedSessionId("codex", "cx-1");
    const query = { view: "trace", turnId: "new", revision: "rev" } as const;
    await expect(service.get(id, query)).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    codex.getSessionPaged = vi.fn(async () => {
      throw new RuntimeSessionError("catalog session", "OPERATION_NOT_SUPPORTED");
    });
    await expect(service.getPagedDetail(id, query)).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    expect(codex.getSession).not.toHaveBeenCalled();
    for (const view of ["core", "trace"] as const) {
      expect((await service.get(id, { view, limit: 1 })).history?.delivery).toBe("legacy-full");
    }
  });

  it("routes one lazy tool-result locator to the owning adapter", async () => {
    const codex = pagedAdapter();
    const result = {
      turnId: "turn-1",
      itemId: "call-1",
      revision: "rev-1",
      byteSize: 6,
      content: "output",
    };
    (codex as unknown as Record<string, unknown>).getSessionToolResult = vi.fn(async () => result);
    const service = new UnifiedSessionService([codex], async () => []);
    const id = encodeUnifiedSessionId("codex", "cx-1");
    const locator = { turnId: "turn-1", itemId: "call-1", revision: "rev-1" };

    await expect(service.getSessionToolResult(id, locator)).resolves.toEqual(result);
    expect(codex.getSessionToolResult).toHaveBeenCalledWith("cx-1", locator);
  });

  it("prefers the adapter query index and falls back when it returns null", async () => {
    const nativeIndex = { sessionId: "s", revision: "r1", totalQueries: 1, entries: [] };
    const codex = pagedAdapter();
    (codex as unknown as Record<string, unknown>).getQueryIndex = vi.fn(async () => nativeIndex);
    const service = new UnifiedSessionService([codex], async () => []);
    await expect(service.getQueryIndex(encodeUnifiedSessionId("codex", "cx-1"))).resolves.toBe(nativeIndex);

    const plain = adapter("codex", [summary("codex", "cx-1", "/repo", "2026-01-02T00:00:00.000Z")]);
    (plain as unknown as Record<string, unknown>).getQueryIndex = vi.fn(async () => null);
    const fallback = new UnifiedSessionService([plain], async () => []);
    await expect(fallback.getQueryIndex(encodeUnifiedSessionId("codex", "cx-1"))).resolves.toHaveProperty("sessionId");
    expect(plain.getSession).toHaveBeenCalled();
  });
});

describe("runtime health probes", () => {
  it("shares concurrent probes, caches successes and retries failures independently", async () => {
    vi.useFakeTimers();
    try {
      const fast = adapter("codex", []);
      const failed = adapter("workbuddy", []);
      vi.mocked(failed.health).mockRejectedValueOnce(new Error("signed out"));
      const service = new UnifiedSessionService([fast, failed], async () => []);
      const replies = await Promise.all(Array.from({ length: 32 }, () => service.health()));
      expect(replies[0].map(row => row.available)).toEqual([true, false]);
      expect(fast.health).toHaveBeenCalledOnce();
      expect(failed.health).toHaveBeenCalledOnce();
      await service.health();
      expect(failed.health).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await service.health()).map(row => row.available)).toEqual([true, true]);
      expect(failed.health).toHaveBeenCalledTimes(2);
      expect(fast.health).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(55_000);
      await service.health();
      expect(fast.health).toHaveBeenCalledTimes(2);
      expect(failed.health).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("bounds both health and capability checks without stacking slow CLI launches", async () => {
    vi.useFakeTimers();
    try {
      const slow = adapter("workbuddy", []);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      vi.mocked(slow.health).mockImplementationOnce(async () => {
        await gate;
        return { agentType: "workbuddy", available: true, label: "WorkBuddy" };
      });
      const stalled = adapter("qoder", []);
      stalled.getCapabilities = vi.fn(() => new Promise<never>(() => {}));
      const service = new UnifiedSessionService([slow, adapter("codex", []), stalled], async () => []);
      const check = service.health();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await check).toMatchObject([
        { available: false, error: expect.stringContaining("超时") },
        { available: true },
        { available: false, error: expect.stringContaining("超时") },
      ]);
      await service.health();
      expect(slow.health).toHaveBeenCalledOnce();
      expect(stalled.health).toHaveBeenCalledOnce();
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect((await service.health())[0].available).toBe(true);
      expect(slow.health).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("recovers from a stalled probe and ignores its obsolete late response", async () => {
    vi.useFakeTimers();
    try {
      const agent = adapter("workbuddy", []);
      let reject!: (error: Error) => void;
      vi.mocked(agent.health).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
      const service = new UnifiedSessionService([agent], async () => []);
      const first = service.health();
      await vi.advanceTimersByTimeAsync(32_000);
      expect((await first)[0].available).toBe(false);
      expect((await service.health())[0].available).toBe(true);
      reject(new Error("old failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(service.getCachedHealth()[0].available).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});
