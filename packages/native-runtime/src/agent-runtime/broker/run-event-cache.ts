import type { BrokerRunEvent } from "./contracts.js";
import { parseAgentEvent } from "./session-state.js";

interface EventWindow {
  after: number;
  through: number;
  events: BrokerRunEvent[];
  weight: number;
}

type LoadEvents = (after: number) => Iterable<{ sequence: number; payload: string }>;

/** Runs are append-only. Cache decoded rows, never the mutable approval state. */
export class RunEventCache {
  private readonly windows = new Map<string, EventWindow>();
  private weight = 0;

  constructor(private readonly maxWeight = 64 * 1024 * 1024, private readonly maxRuns = 8) {}

  delete(runId: string): void {
    this.weight -= this.windows.get(runId)?.weight ?? 0;
    this.windows.delete(runId);
  }

  clear(): void {
    this.windows.clear();
    this.weight = 0;
  }

  read(runId: string, after: number, through: number, load: LoadEvents): BrokerRunEvent[] {
    if (after >= through) return [];
    let window = this.windows.get(runId);
    this.delete(runId);
    if (!window || after < window.after || after > window.through || through < window.through) {
      window = { after, through: after, events: [], weight: 0 };
    }

    if (window.through < through) {
      for (const row of load(window.through)) {
        const event = parseAgentEvent(row.payload);
        if (!event) continue;
        window.events.push({ runId, sequence: row.sequence, event });
        // Approximate UTF-16 storage plus a minimum allowance per decoded row.
        window.weight += row.payload.length * 2 + 192;
      }
      window.through = through;
    }
    if (window.weight <= this.maxWeight) {
      this.windows.set(runId, window);
      this.weight += window.weight;
      while (this.weight > this.maxWeight || this.windows.size > this.maxRuns) {
        this.delete(this.windows.keys().next().value!);
      }
    }

    // A snapshot must not grow when the next reader appends to this window.
    // Sequence numbers can have gaps if malformed legacy events were skipped.
    let lo = 0, hi = window.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (window.events[mid].sequence <= after) lo = mid + 1;
      else hi = mid;
    }
    return window.events.slice(lo);
  }
}
