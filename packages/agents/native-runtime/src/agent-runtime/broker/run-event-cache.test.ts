import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteDatabase } from "@agent/core";
import { describe, expect, it, vi } from "vitest";
import { RunEventCache } from "./run-event-cache.js";
import { SQLiteBrokerState } from "./sqlite-state.js";

function row(sequence: number) {
  return { sequence, payload: JSON.stringify({ type: "text_chunk", text: String(sequence) }) };
}

describe("incremental run events", () => {
  it("persists an OpenCode event when another connection tries to write after the run lookup", () => {
    const directory = mkdtempSync(join(tmpdir(), "ar-concurrent-events-"));
    let afterRunLookup: (() => void) | undefined;
    const state = new SQLiteBrokerState(directory, () => {
      afterRunLookup?.();
      return Date.now();
    });
    const other = new SQLiteDatabase(directory);
    try {
      other.db.pragma("busy_timeout = 0");
      const write = other.db.prepare("INSERT INTO settings(key, value) VALUES ('concurrent-test', '1')");
      const { run } = state.admit({
        sessionId: "opencode:chat", agentType: "opencode", nativeSessionId: "chat",
        message: "hello", controller: "web",
      });
      let writerError: unknown;
      afterRunLookup = () => {
        afterRunLookup = undefined;
        try { write.run(); }
        catch (error) { writerError = error; }
      };

      expect(state.appendEvent(run.runId, { type: "text_chunk", text: "hello" })?.sequence).toBe(1);
      expect(writerError).toMatchObject({ code: "SQLITE_BUSY" });
      expect(write.run().changes).toBe(1);
      expect(state.appendTerminal(run.runId, { type: "done", finalText: "hello" })?.sequence).toBe(2);
      expect(state.getSnapshot(run.sessionId).events.map(event => event.event.type)).toEqual(["text_chunk", "done"]);
    } finally {
      other.close();
      state.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reads only appended rows across a long run, retaining previous snapshots and sequence gaps", () => {
    const cache = new RunEventCache();
    const load = vi.fn((after: number) => after === 0
      ? Array.from({ length: 23_000 }, (_, i) => row(i + 1))
      : [{ sequence: 23_001, payload: "{" }, row(23_002)]);
    const previous = cache.read("run", 0, 23_000, load);
    expect(cache.read("run", 0, 23_000, load)).toHaveLength(23_000);
    expect(cache.read("run", 23_000, 23_002, load).map(e => e.sequence)).toEqual([23_002]);
    expect(cache.read("run", 0, 23_002, load)).toHaveLength(23_001);
    expect(cache.read("run", 23_001, 23_002, load)).toHaveLength(1);
    expect(previous).toHaveLength(23_000);
    expect(load.mock.calls).toEqual([[0], [23_000]]);
  });

  it("does not mistake a partial reconnect for full history and evicts old or oversized runs", () => {
    const cache = new RunEventCache(1024, 1);
    const load = vi.fn((cursor: number) => [row(1), row(2)].filter(r => r.sequence > cursor));
    expect(cache.read("a", 1, 2, load)).toHaveLength(1);
    expect(cache.read("a", 0, 2, load)).toHaveLength(2);
    expect(cache.read("b", 0, 2, load)[0].runId).toBe("b");
    expect(cache.read("a", 0, 2, load)[0].runId).toBe("a");
    expect(load.mock.calls).toEqual([[1], [0], [0], [0]]);
    const small = new RunEventCache(1);
    expect(small.read("a", 0, 2, load)).toHaveLength(2);
    expect(small.read("a", 0, 2, load)).toHaveLength(2);
    expect(load).toHaveBeenCalledTimes(6);
  });

  it("keeps SQLite approval visibility, terminal events and run changes authoritative", () => {
    const directory = mkdtempSync(join(tmpdir(), "ar-events-"));
    let now = Date.now();
    const state = new SQLiteBrokerState(directory, () => now);
    try {
      const input = { sessionId: "codex:chat", agentType: "codex", nativeSessionId: "chat", message: "hello", controller: "web" } as const;
      const { run } = state.admit(input);
      state.appendEvent(run.runId, { type: "text_chunk", text: "hello" });
      state.appendEvent(run.runId, { type: "ask_user", questionId: "q", question: "Continue?", options: [] });
      const before = state.getSnapshot(input.sessionId);
      expect(before.events.map(e => e.sequence)).toEqual([1, 2]);
      state.claimApproval("q");
      expect(state.getSnapshot(input.sessionId, 1).events[0].event.type).toBe("ask_user");
      state.resolveApproval("q");
      expect(state.getSnapshot(input.sessionId).events.map(e => e.sequence)).toEqual([1, 3]);
      state.appendTerminal(run.runId, { type: "done", finalText: "hello" });
      expect(state.getSnapshot(input.sessionId, 3).events.map(e => e.event.type)).toEqual(["done"]);
      expect(before.events.map(e => e.sequence)).toEqual([1, 2]);
      now += 601_000;
      expect(state.getSnapshot(input.sessionId).events).toEqual([]);
      const next = state.admit(input).run;
      state.appendEvent(next.runId, { type: "text_chunk", text: "next" });
      expect(state.getSnapshot(input.sessionId).events).toMatchObject([{ runId: next.runId, sequence: 1, event: { text: "next" } }]);
    } finally {
      state.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
