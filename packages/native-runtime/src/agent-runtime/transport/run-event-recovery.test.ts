import { afterEach, describe, expect, it, vi } from "vitest";
import { RunEventRecovery, eventDisconnect } from "./run-event-recovery.js";
import { NativeRpcClient } from "./native-rpc-client.js";
import { RuntimeSessionError } from "../types.js";

describe("event recovery budget", () => {
  afterEach(() => vi.useRealTimers());

  it("bounds a hung snapshot read and aborts its transport", async () => {
    vi.useFakeTimers();
    const recovery = new RunEventRecovery("test");
    let signal: AbortSignal | undefined;
    const check = expect(recovery.restore(async current => {
      signal = current;
      return new Promise(() => {});
    })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await vi.advanceTimersByTimeAsync(30_000);
    await check;
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops immediately during backoff and never opens a new stream", async () => {
    vi.useFakeTimers();
    const recovery = new RunEventRecovery("test");
    const read = vi.fn();
    const check = expect(recovery.restore(read)).rejects.toThrow("未自动重发");
    recovery.stop();
    await check;
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds repeated failures and never retries protocol errors", async () => {
    vi.useFakeTimers();
    const recovery = new RunEventRecovery("test");
    const read = vi.fn().mockRejectedValue(eventDisconnect("test"));
    const check = expect(recovery.restore(read)).rejects.toThrow("原任务状态未确认");
    await vi.runAllTimersAsync();
    await check;
    expect(read).toHaveBeenCalledTimes(8);
    recovery.progress();
    read.mockRejectedValue(new RuntimeSessionError("wrong session", "NATIVE_PROTOCOL_ERROR"));
    const malformed = expect(recovery.restore(read)).rejects.toThrow("wrong session");
    await vi.runAllTimersAsync();
    await malformed;
    expect(read).toHaveBeenCalledTimes(9);
  });

  it("keeps a simultaneous reconnect below the shared CLI's pending request limit", async () => {
    const fixture = `
      require("node:readline").createInterface({input:process.stdin}).on("line", line => {
        const {id, params} = JSON.parse(line);
        setTimeout(() => console.log(JSON.stringify({id, result:params})), 20);
      });
    `;
    const launch = vi.fn(async () => ({ command: process.execPath, args: ["-e", fixture] }));
    const client = new NativeRpcClient(launch, false);
    let active = 0, peak = 0;
    try {
      const ids = Array.from({ length: 160 }, (_, i) => String(i));
      const results = await Promise.allSettled(ids.map(sessionId =>
        new RunEventRecovery("ZCode").restore(async () => {
          peak = Math.max(peak, ++active);
          try { return (await client.request("session/subscribe", { sessionId })).sessionId; }
          finally { active--; }
        })));
      expect(results.filter(r => r.status === "rejected")).toHaveLength(0);
      expect(results.map(r => r.status === "fulfilled" && r.value)).toEqual(ids);
      expect(launch).toHaveBeenCalledOnce();
      expect(peak).toBeLessThanOrEqual(16);
    } finally { await client.dispose(); }
  });

  it("cancels queued reads, isolates engines and releases slots when reads time out", async () => {
    vi.useFakeTimers();
    const blocked = vi.fn(() => new Promise<never>(() => {}));
    const waiting = new RunEventRecovery("busy");
    const cancelledRead = vi.fn();
    const all = Promise.allSettled([
      ...Array.from({ length: 16 }, () => new RunEventRecovery("busy").restore(blocked)),
      waiting.restore(cancelledRead),
    ]);
    const independent = new RunEventRecovery("other").restore(async () => "ok");
    await vi.advanceTimersByTimeAsync(300);
    expect(blocked).toHaveBeenCalledTimes(16);
    expect(cancelledRead).not.toHaveBeenCalled();
    await expect(independent).resolves.toBe("ok");
    waiting.stop();
    const next = new RunEventRecovery("busy").restore(async () => "next");
    await vi.advanceTimersByTimeAsync(29_700);
    await expect(next).resolves.toBe("next");
    expect((await all).every(result => result.status === "rejected")).toBe(true);
    expect(cancelledRead).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
