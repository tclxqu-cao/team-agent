import type { AgentEvent } from "@agent/core";
import { RuntimeSessionError } from "../types.js";

// One broken transport can wake every attached session at once. Leave room
// for foreground RPCs (the shared CLI accepts 128 pending requests). Keep
// separate queues so a stalled engine cannot block another engine's recovery.
const MAX_CONCURRENT_RECOVERIES = 16;
const queues = new Map<string, { active: number; waiting: Set<() => void> }>();

async function acquireRecoverySlot(engine: string, signal: AbortSignal) {
  const queue = queues.get(engine) ?? { active: 0, waiting: new Set<() => void>() };
  queues.set(engine, queue);
  if (queue.active < MAX_CONCURRENT_RECOVERIES) {
    queue.active++;
  } else {
    await new Promise<void>((resolve, reject) => {
      const resume = () => { signal.removeEventListener("abort", cancel); resolve(); };
      const cancel = () => { queue.waiting.delete(resume); reject(signal.reason); };
      queue.waiting.add(resume);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  return () => {
    const next = queue.waiting.values().next().value;
    if (next) {
      queue.waiting.delete(next);
      next();
    } else if (--queue.active === 0) {
      queues.delete(engine);
    }
  };
}

export function isEventDisconnect(error: unknown): boolean {
  // Fetch may wrap a socket error in one or two layers of Error.cause.
  for (let depth = 0; depth < 3 && error instanceof Error; depth++, error = error.cause) {
    const { code } = error as NodeJS.ErrnoException;
    if (code) return ["RUNTIME_UNAVAILABLE", "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT",
      "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_SOCKET", "ENOENT"].includes(code);
  }
  return false;
}

export function eventDisconnect(label: string) {
  return new RuntimeSessionError(`${label} 事件连接已断开，原任务状态未确认，请刷新原会话查看。未自动重发。`, "RUNTIME_UNAVAILABLE");
}

/** One per admitted run/subscription. Only reads and subscriptions may be retried. */
export class RunEventRecovery {
  private readonly lifecycle = new AbortController();
  private attempts = 0;
  private deadline = 0;

  constructor(private readonly label: string, private readonly emit?: (event: AgentEvent) => void) {}

  get stopped() { return this.lifecycle.signal.aborted; }
  stop() { this.lifecycle.abort(eventDisconnect(this.label)); }
  // An empty snapshot followed immediately by EOF is not progress.
  progress() { this.attempts = 0; }

  notice(): AgentEvent {
    return { type: "runtime_progress", phase: "retry", progressId: "runtime:reconnect",
      label: `${this.label} 连接中断，正在恢复原任务的事件订阅` };
  }

  async restore<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const failure = eventDisconnect(this.label);
    if (!this.attempts || Date.now() >= this.deadline) {
      this.attempts = 0;
      this.deadline = Date.now() + 30_000;
      this.emit?.(this.notice());
    }
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(failure), Math.max(0, this.deadline - Date.now()));
    const signal = AbortSignal.any([this.lifecycle.signal, timeout.signal]);
    let interrupt!: () => void;
    const interrupted = new Promise<never>((_, reject) => { interrupt = () => reject(failure); });
    signal.addEventListener("abort", interrupt, { once: true });
    let waiting: ReturnType<typeof setTimeout> | undefined;
    try {
      while (!signal.aborted && this.attempts < 8 && Date.now() < this.deadline) {
        const wait = Math.min(250 * 2 ** this.attempts++, 5_000);
        await Promise.race([new Promise<void>(resolve => { waiting = setTimeout(resolve, wait); }), interrupted]);
        if (signal.aborted) throw failure;
        // Queue time is part of this recovery's deadline. Backoff and the
        // subsequent live subscription do not hold a slot.
        const release = await acquireRecoverySlot(this.label, signal);
        try {
          if (signal.aborted || Date.now() >= this.deadline) throw failure;
          return await Promise.race([read(signal), interrupted]);
        } catch (error) {
          if (!isEventDisconnect(error)) throw error;
        } finally {
          release();
        }
      }
      throw failure;
    } finally {
      clearTimeout(timer);
      clearTimeout(waiting);
      signal.removeEventListener("abort", interrupt);
    }
  }
}
