import type { AgentEvent } from "@agent/core";

export type HostedCaEventObserver = (
  sessionId: string, event: AgentEvent, context: { runId?: string; source: "user" | "goal" },
) => void;

export class HostedCaEvents {
  private readonly subscribers = new Map<string, Set<(event: AgentEvent, id: number) => void>>();
  private readonly externalRunIds = new Map<string, string>();
  private readonly recentEvents = new Map<string, { id: number; event: AgentEvent }[]>();
  private readonly eventCounters = new Map<string, number>();
  private globalEventObserver: HostedCaEventObserver | null = null;

  constructor(private readonly activeRun: (sessionId: string) => { runId: string; source: "user" | "goal" } | undefined) {}

  getLatestEventId(sessionId: string): number {
    return this.eventCounters.get(sessionId) ?? 0;
  }

  beginRun(sessionId: string): void {
    // Reset the replay window without invalidating subscribers opened before admission.
    this.recentEvents.set(sessionId, []);
  }

  recentSessionEvents(sessionId: string): AgentEvent[] {
    return (this.recentEvents.get(sessionId) ?? []).slice(-100).map(entry => entry.event);
  }

  subscribe(sessionId: string, fn: (event: AgentEvent, id: number) => void, lastEventId = -1): () => void {
    // Replay buffered events the subscriber missed (late attach after the run
    // already failed, or EventSource auto-reconnect mid-run). Subscribers pass
    // the last SSE id they saw; only newer buffered events are flushed.
    const buffer = this.recentEvents.get(sessionId) ?? [];
    let deliveredEventId = lastEventId;
    for (const entry of buffer) {
      if (entry.id <= deliveredEventId) continue;
      try {
        fn(entry.event, entry.id);
        deliveredEventId = entry.id;
      } catch { /* ignore */ }
    }
    const subscriber = (event: AgentEvent, id: number) => {
      if (id <= deliveredEventId) return;
      try {
        fn(event, id);
        deliveredEventId = id;
      } catch { /* ignore */ }
    };
    const subscribers = this.subscribers.get(sessionId) ?? new Set<(event: AgentEvent, id: number) => void>();
    subscribers.add(subscriber);
    this.subscribers.set(sessionId, subscribers);
    return () => {
      subscribers.delete(subscriber);
      if (subscribers.size === 0) this.subscribers.delete(sessionId);
    };
  }

  /**
   * Process-wide observer over every emitted event (customer-agent and native
   * republishes alike) — used by cross-cutting services such as Web Push that
   * must observe runs even when no SSE client is attached. Observer errors are
   * swallowed: notification delivery must never break the event bus.
   */
  setGlobalEventObserver(observer: HostedCaEventObserver | null): void {
    this.globalEventObserver = observer;
  }

  emit(sessionId: string, event: AgentEvent): void {
    const id = (this.eventCounters.get(sessionId) ?? 0) + 1;
    this.eventCounters.set(sessionId, id);
    const buffer = this.recentEvents.get(sessionId);
    if (buffer) {
      buffer.push({ id, event });
      if (buffer.length > 500) buffer.splice(0, buffer.length - 500);
    }
    for (const fn of this.subscribers.get(sessionId) ?? []) {
      try { fn(event, id); } catch { /* ignore */ }
    }
    const activeRun = this.activeRun(sessionId);
    const runId = activeRun?.runId
      ?? ((event as AgentEvent & { _nativeRunId?: string })._nativeRunId || this.externalRunIds.get(sessionId));
    try { this.globalEventObserver?.(sessionId, event, { runId, source: activeRun?.source ?? "user" }); } catch { /* ignore */ }
  }

  /**
   * Push an event from an external native runtime (Codex / Claude Code) into
   * the SSE bus. Native history stays in the runtime's own storage — nothing
   * is persisted to SQLite here.
   */
  publishExternal(sessionId: string, event: AgentEvent): void {
    const externalRunId = (event as AgentEvent & { _nativeRunId?: string })._nativeRunId;
    if (externalRunId) this.externalRunIds.set(sessionId, externalRunId);
    this.emit(sessionId, event);
    if (event.type === "done" || event.type === "error" || event.type === "turn_aborted") {
      this.externalRunIds.delete(sessionId);
    }
  }

  /** Restart the event sequence for a native session before a new run. */
  resetExternalStream(sessionId: string): void {
    this.eventCounters.set(sessionId, 0);
    this.recentEvents.set(sessionId, []);
  }
}
