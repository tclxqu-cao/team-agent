import { describe, expect, it } from "vitest";
import { parallelAgentTypes } from "./ParallelSessions";

describe("parallel session participants", () => {
  it.each([[], ["codex"], ["codex", "codex"], ["codex", "unknown"]].map(list => ({ list })))("rejects an invalid participant list $list", ({ list }) => {
    expect(() => parallelAgentTypes(list)).toThrow();
  });
});
