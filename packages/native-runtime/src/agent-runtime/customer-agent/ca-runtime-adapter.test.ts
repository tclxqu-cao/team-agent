/// <reference lib="esnext.array" />
import { expect, it, vi } from "vitest";
import type { CaAgentClient } from "ca-agent/sdk";
import { CaRuntimeAdapter } from "./ca-runtime-adapter.js";

it.each(["done", "error", "turn_aborted"])("follows the existing CA run through a disconnect to %s", async type => {
  const startRun = vi.fn(async () => ({ runId: "original" }));
  const events = vi.fn(async function* (_id, _runId, after) {
    yield { sequence: 1, event: { type: "text_chunk", text: "once", turnId: "original" } };
    if (!after) throw Object.assign(new Error("closed"), { code: "ECONNRESET" });
    yield { sequence: 2, event: { type, turnId: "original" } };
  });
  const adapter = new CaRuntimeAdapter({ startRun, events } as unknown as CaAgentClient);
  const result = await Array.fromAsync(adapter.run("session", "hello"));
  expect(result.map(event => event.type)).toEqual(["text_chunk", "runtime_progress", type]);
  expect(events.mock.calls.map(call => call.slice(0, 3))).toEqual([["session", "original", 0], ["session", "original", 1]]);
  expect(startRun).toHaveBeenCalledOnce();
});

it("does not restart a CA run or retry on a malformed event", async () => {
  const events = vi.fn(async function* () { yield { sequence: 3, event: { type: "done" } }; });
  const client = { startRun: async () => ({ runId: "one" }), events };
  await expect(Array.fromAsync(new CaRuntimeAdapter(client as unknown as CaAgentClient).run("session", "hello")))
    .rejects.toMatchObject({ code: "NATIVE_PROTOCOL_ERROR" });
  expect(events).toHaveBeenCalledOnce();
});
