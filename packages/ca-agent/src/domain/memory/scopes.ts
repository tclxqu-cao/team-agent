import { resolve } from "node:path";
import { MEMORY_SCOPE_PRIORITY, type MemoryScopeRef } from "@agent/core";

export interface RunMemoryScopeInput {
  /** Project root; the project scope keys off it so each repo keeps its own memories. */
  projectRoot: string;
  /** Current conversation. Scratch notes never outlive the session. */
  sessionId?: string;
  /** Agent definition id, when the run is bound to one. */
  agentId?: string;
  /** Caller-declared scopes, e.g. from a flow or a sub-agent hand-off. */
  extra?: readonly MemoryScopeRef[];
}

function key(ref: MemoryScopeRef): string {
  return `${ref.scope}\u0000${ref.scopeId}`;
}

/**
 * Read order for one run, narrowest first: this session, this agent, this
 * project, then cross-project preferences. Duplicates collapse so a caller
 * cannot list the same scope twice and skew ranking.
 */
export function memoryScopesForRun(input: RunMemoryScopeInput): MemoryScopeRef[] {
  const project: MemoryScopeRef = { scope: "project", scopeId: resolve(input.projectRoot) };
  const candidates: MemoryScopeRef[] = [
    ...(input.sessionId ? [{ scope: "session" as const, scopeId: input.sessionId }] : []),
    ...(input.agentId ? [{ scope: "agent" as const, scopeId: input.agentId }] : []),
    ...(input.extra ?? []),
    project,
    { scope: "global", scopeId: "" },
  ];

  const seen = new Set<string>();
  return candidates
    .filter((ref) => {
      const identity = key(ref);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })
    // Sort so caller-declared order cannot reorder the read priority.
    .sort((left, right) => MEMORY_SCOPE_PRIORITY.indexOf(left.scope) - MEMORY_SCOPE_PRIORITY.indexOf(right.scope));
}
