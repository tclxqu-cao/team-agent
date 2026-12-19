import { describe, expect, it, vi } from "vitest";
import { DesktopInputGateway, type InputGatewayProcess } from "./desktop-input-gateway";

class FakeHelperProcess implements InputGatewayProcess {
  readonly written: string[] = [];
  exitCode: number | null = null;
  private stdoutListeners: Array<(chunk: Buffer) => void> = [];
  private stderrListeners: Array<(chunk: Buffer) => void> = [];
  private exitListeners: Array<(code: number | null) => void> = [];
  private errorListeners: Array<(error: Error) => void> = [];
  killed = false;

  stdin = { write: (chunk: string) => { this.written.push(chunk); } };
  stdout = { on: (_event: "data", listener: (chunk: Buffer) => void) => { this.stdoutListeners.push(listener); } };
  stderr = { on: (_event: "data", listener: (chunk: Buffer) => void) => { this.stderrListeners.push(listener); } };
  on = ((event: "exit" | "error", listener: (payload: number | null | Error) => void) => {
    if (event === "exit") this.exitListeners.push(listener as (code: number | null) => void);
    else this.errorListeners.push(listener as (error: Error) => void);
  }) as InputGatewayProcess["on"];
  kill() { this.killed = true; this.exitListeners.forEach((listener) => listener(0)); }

  emitLine(line: string) {
    this.emitChunk(Buffer.from(`${line}\n`));
  }
  emitChunk(chunk: Buffer) {
    this.stdoutListeners.forEach((listener) => listener(chunk));
  }
  emitStderr(line: string) {
    this.stderrListeners.forEach((listener) => listener(Buffer.from(line)));
  }
  emitError(error: Error) {
    this.errorListeners.forEach((listener) => listener(error));
  }
}

describe("DesktopInputGateway", () => {
  it("preserves Chinese OCR split across chunks and matches replies by id", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    try {
      const reading = gateway.recognizeText("YWJj");
      await Promise.resolve();
      expect(JSON.parse(child.written[0])).toEqual({ id: 1, op: "recognize_text", jpeg: "YWJj" });
      const checking = gateway.checkAccessibility();
      child.emitLine(JSON.stringify({ id: 2, ok: true, trusted: true }));
      await expect(checking).resolves.toBe(true);
      const lines = [{ text: "商品", bounds: { x: 2, y: 4, width: 5, height: 6 } }];
      const bytes = Buffer.from(JSON.stringify({ id: 1, ok: true, lines }) + "\n");
      const split = bytes.indexOf("商") + 1;
      child.emitChunk(bytes.subarray(0, split));
      child.emitChunk(bytes.subarray(split));
      await expect(reading).resolves.toEqual(lines);
    } finally { await gateway.stop(); }
  });

  it("accepts the old hit-test envelope without weakening other command errors", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    try {
      const probe = gateway.dispatch({ op: "hit-test", x: 100, y: 100 });
      child.emitLine(JSON.stringify({ id: 1, editable: true }));
      await expect(probe).resolves.toMatchObject({ ok: true, editable: true });
      const click = gateway.dispatch({ op: "up", x: 100, y: 100 });
      child.emitLine(JSON.stringify({ id: 2, editable: true }));
      await expect(click).rejects.toThrow("desktop input helper error");
      const denied = gateway.dispatch({ op: "hit-test", x: 100, y: 100 });
      child.emitLine(JSON.stringify({ id: 3, ok: false, editable: false, error: "denied" }));
      await expect(denied).rejects.toThrow("denied");
    } finally { await gateway.stop(); }
  });
  it("writes JSON-lines commands and resolves on helper replies", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    const dispatching = gateway.dispatch({ op: "down", x: 120, y: 80, button: "left" });
    const request = JSON.parse(child.written[0]);
    expect(request).toMatchObject({ id: 1, op: "down", x: 120, y: 80, button: "left" });
    child.emitLine(JSON.stringify({ id: 1, ok: true }));
    await expect(dispatching).resolves.toMatchObject({ ok: true });
    await gateway.stop();
    expect(child.killed).toBe(true);
  });

  it("keeps literal Unicode typing distinct from physical-key text input", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    const dispatching = gateway.dispatch({ op: "unicode_text", text: "AgentRoam 你好" });
    expect(JSON.parse(child.written[0])).toMatchObject({
      id: 1,
      op: "unicode_text",
      text: "AgentRoam 你好",
    });
    child.emitLine(JSON.stringify({ id: 1, ok: true }));
    await expect(dispatching).resolves.toMatchObject({ ok: true });
    await gateway.stop();
  });

  it("reads the macOS session lock state without treating an unknown value as unlocked", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    try {
      const locked = gateway.checkDesktopLocked();
      await Promise.resolve();
      expect(JSON.parse(child.written[0])).toEqual({ id: 1, op: "check" });
      child.emitLine(JSON.stringify({ id: 1, ok: true, locked: true }));
      await expect(locked).resolves.toBe(true);
      const unknown = gateway.checkDesktopLocked();
      await Promise.resolve();
      child.emitLine(JSON.stringify({ id: 2, ok: true, locked: null }));
      await expect(unknown).rejects.toThrow("lock state");
    } finally { await gateway.stop(); }
  });

  it("reports accessibility trust from the check command", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    const checking = gateway.checkAccessibility();
    child.emitLine(JSON.stringify({ id: 1, ok: true, trusted: false }));
    await expect(checking).resolves.toBe(false);
    await gateway.stop();
  });

  it("reads signed foreground window bounds without taking an Accessibility snapshot", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    try {
      const rect = { x: -800, y: -50, width: 640, height: 480 };
      const reading = gateway.frontmostWindowBounds();
      await Promise.resolve();
      expect(JSON.parse(child.written[0])).toEqual({ id: 1, op: "frontmost_window_bounds" });
      child.emitLine(JSON.stringify({ id: 1, ok: true, bounds: rect }));
      await expect(reading).resolves.toEqual(rect);

      const empty = gateway.frontmostWindowBounds();
      await Promise.resolve();
      child.emitLine(JSON.stringify({ id: 2, ok: true, bounds: { ...rect, width: 0 } }));
      await expect(empty).resolves.toBeNull();
    } finally { await gateway.stop(); }
  });

  it("sends each permission request once and permits a retry after a helper error", async () => {
    const child = new FakeHelperProcess();
    const onStderr = vi.fn();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child, onStderr });
    await gateway.start();
    try {
      const screen = gateway.requestPermission("screen");
      await gateway.requestPermission("screen");
      expect(child.written.map((line) => JSON.parse(line))).toEqual([
        { id: 1, op: "request_permission", permission: "screen" },
      ]);
      child.emitLine(JSON.stringify({ id: 1, ok: true }));
      await screen;
      await gateway.requestPermission("screen");
      expect(child.written).toHaveLength(1);

      const accessibility = gateway.requestPermission("accessibility");
      await Promise.resolve();
      expect(JSON.parse(child.written[1])).toEqual({ id: 2, op: "request_permission", permission: "accessibility" });
      child.emitLine(JSON.stringify({ id: 2, ok: false, error: "unsupported op request_permission" }));
      await accessibility;
      expect(onStderr).toHaveBeenCalledOnce();

      const retry = gateway.requestPermission("accessibility");
      await Promise.resolve();
      expect(JSON.parse(child.written[2])).toEqual({ id: 3, op: "request_permission", permission: "accessibility" });
      child.emitLine(JSON.stringify({ id: 3, ok: true }));
      await retry;
    } finally { await gateway.stop(); }
  });

  it("shares the persistent helper with AX snapshots and revision-bound actions", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    const snapshot = gateway.snapshotAccessibility();
    expect(JSON.parse(child.written[0])).toMatchObject({ id: 1, op: "ax_snapshot" });
    child.emitLine(JSON.stringify({
      id: 1,
      ok: true,
      status: "ok",
      observation: {
        source: "accessibility",
        revision: "ax_1",
        coverage: "complete",
        app: { name: "Fixture", bundleId: "dev.fixture", pid: 1 },
        nodes: [],
      },
    }));
    await expect(snapshot).resolves.toMatchObject({ status: "ok", observation: { revision: "ax_1" } });

    const pressing = gateway.performAccessibilityAction("ax_1", "ax_1:1", "press");
    expect(JSON.parse(child.written[1])).toMatchObject({
      id: 2,
      op: "ax_action",
      revision: "ax_1",
      nodeId: "ax_1:1",
      action: "press",
    });
    child.emitLine(JSON.stringify({ id: 2, ok: true }));
    await expect(pressing).resolves.toBeUndefined();

    const typing = gateway.setAccessibilityText("ax_1", "ax_1:2", "AgentRoam 你好", true);
    expect(JSON.parse(child.written[2])).toMatchObject({
      id: 3,
      op: "ax_text",
      revision: "ax_1",
      nodeId: "ax_1:2",
      text: "AgentRoam 你好",
      replace: true,
    });
    child.emitLine(JSON.stringify({ id: 3, ok: true }));
    await expect(typing).resolves.toBeUndefined();
    await gateway.stop();
  });

  it("preserves structured helper errors", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    const pressing = gateway.performAccessibilityAction("old", "old:1", "press");
    child.emitLine(JSON.stringify({ id: 1, ok: false, code: "stale_observation", error: "observe again" }));
    await expect(pressing).rejects.toMatchObject({ code: "stale_observation" });
    await gateway.stop();
  });

  it("rejects pending requests when the helper exits", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child });
    await gateway.start();
    const dispatching = gateway.dispatch({ op: "move", x: 1, y: 2 });
    child.kill();
    await expect(dispatching).rejects.toThrow("exited");
  });

  it("rejects start with the spawn error and reports the helper as not running", async () => {
    const child = new FakeHelperProcess();
    const gateway = new DesktopInputGateway({ helperPath: "/nonexistent/desktop-input", spawnImpl: () => child });
    const starting = gateway.start();
    child.emitError(Object.assign(new Error("spawn /nonexistent/desktop-input ENOENT"), { code: "ENOENT" }));
    await expect(starting).rejects.toThrow("ENOENT");
    await expect(gateway.checkAccessibility()).rejects.toThrow("not running");
  });

  it("surfaces helper stderr through the onError hook", async () => {
    const child = new FakeHelperProcess();
    const onStderr = vi.fn();
    const gateway = new DesktopInputGateway({ helperPath: "/tmp/desktop-input", spawnImpl: () => child, onStderr });
    await gateway.start();
    child.emitStderr("helper says hi\n");
    expect(onStderr).toHaveBeenCalledWith("helper says hi");
    await gateway.stop();
  });
});
