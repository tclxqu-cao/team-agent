import type { AgentRuntimeAdapter, AgentType, RuntimeHealth } from "../types.js";

const HEALTH_TTL_MS = 60_000;
const FAILURE_TTL_MS = 5_000;
const PROBE_TIMEOUT_MS = 2_000;
const STALLED_RETRY_MS = 30_000;

interface HealthEntry {
  result?: RuntimeHealth;
  expiresAt: number;
  pending?: Promise<RuntimeHealth>;
}

function unavailable(agentType: AgentType, label: string, error: unknown): RuntimeHealth {
  return { agentType, available: false, label, error: error instanceof Error ? error.message : String(error) };
}

async function probe(adapter: AgentRuntimeAdapter): Promise<RuntimeHealth> {
  try {
    const result = await adapter.health();
    if (!result.available) return result;
    const extra = await adapter.getCapabilities?.().catch(() => undefined);
    if (!adapter.setNativePermissionPreset && !extra) return result;
    return { ...result, capabilities: {
      ...(adapter.setNativePermissionPreset ? { nativePermissionPresets: true } : {}),
      ...extra, ...result.capabilities,
    } };
  } catch (error) {
    return unavailable(adapter.agentType, adapter.agentType, error);
  }
}

/** One deadline per Agent, including its capability check. Never cancel a shared session transport. */
export class RuntimeHealthChecks {
  private readonly entries = new Map<AgentType, HealthEntry>();

  results(): RuntimeHealth[] {
    return [...this.entries.values()].flatMap(entry => entry.result ? [entry.result] : []);
  }

  recordFailure(type: AgentType, error: unknown): void {
    const result = unavailable(type, this.entries.get(type)?.result?.label ?? type, error);
    this.entries.set(type, { result, expiresAt: Date.now() + FAILURE_TTL_MS });
  }

  check(adapter: AgentRuntimeAdapter): Promise<RuntimeHealth> {
    const type = adapter.agentType;
    const previous = this.entries.get(type);
    if (previous?.pending) return previous.pending;
    if (previous?.result && previous.expiresAt > Date.now()) return Promise.resolve(previous.result);

    // Replace the entry on retry so a late completion cannot overwrite a newer result.
    const entry: HealthEntry = { result: previous?.result, expiresAt: 0 };
    this.entries.set(type, entry);
    entry.pending = new Promise(resolve => {
      const timer = setTimeout(() => {
        entry.result = unavailable(type, entry.result?.label ?? type, "运行时健康检查超时");
        // The underlying CLI may still be starting. Reuse its late result, but
        // don't keep a never-settling adapter locked out forever.
        entry.expiresAt = Date.now() + STALLED_RETRY_MS;
        entry.pending = undefined;
        resolve(entry.result);
      }, PROBE_TIMEOUT_MS);
      void probe(adapter).then(result => {
        clearTimeout(timer);
        entry.result = result;
        entry.expiresAt = Date.now() + (result.available ? HEALTH_TTL_MS : FAILURE_TTL_MS);
        entry.pending = undefined;
        resolve(result);
      });
    });
    return entry.pending;
  }
}
