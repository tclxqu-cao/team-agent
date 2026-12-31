import { afterEach, describe, expect, it, vi } from "vitest";
import { bindDesktopTrackpad } from "./trackpad-touch";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture() {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  let next: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { next = callback; return 0; });
  vi.stubGlobal("cancelAnimationFrame", () => { next = undefined; });
  const frame = (now: number) => {
    const fn = next; next = undefined;
    fn?.(now);
  };
  const pad = new EventTarget() as HTMLElement;
  pad.getBoundingClientRect = () => ({ left: 0, top: 0, width: 360, height: 240 } as DOMRect);
  const sendInput = vi.fn<(input: Record<string, unknown>) => void | Promise<unknown>>();
  const gesture = vi.fn(), zoomAtCursor = vi.fn();
  const unbind = bindDesktopTrackpad(pad, {
    readCursor: () => ({ x: 0.25, y: 0.65 }), sendInput, gesture, zoomAtCursor, dragging: vi.fn(),
  });
  const touch = (type: string, at: number, ...contacts: number[][]) => {
    const event = new Event("touch" + type, { cancelable: true });
    Object.defineProperty(event, "timeStamp", { value: at });
    Object.assign(event, { changedTouches: contacts.map(([clientX, clientY], identifier) => ({ identifier, clientX, clientY })) });
    pad.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };
  const pair = (type: string, at: number, y = 140) => touch(type, at, [110, y], [170, y]);
  return { touch, pair, frame, unbind, sendInput, gesture, zoomAtCursor };
}

describe("trackpad native event binding", () => {
  it("uses the latest cursor and cancels the delayed right-click as soon as a second tap begins", () => {
    const f = fixture();
    f.pair("start", 0); f.pair("end", 90);
    vi.advanceTimersByTime(280);
    f.pair("start", 370);
    vi.advanceTimersByTime(120);
    f.pair("end", 490);
    expect(f.gesture).toHaveBeenCalledWith("mission-control");
    expect(f.sendInput).not.toHaveBeenCalled();
    f.pair("start", 900); f.pair("end", 940);
    vi.advanceTimersByTime(310);
    expect(f.sendInput.mock.calls.map(([p]) => p)).toEqual(["down", "up"].map(action =>
      ({ kind: "pointer", action, x: 0.25, y: 0.65, button: "right" })));
    f.unbind();
  });

  it("combines wheel samples within a frame, coasts, then brakes without clicking", () => {
    const f = fixture();
    f.pair("start", 0); f.pair("move", 10, 130); f.pair("move", 16, 120);
    expect(f.sendInput).not.toHaveBeenCalled();
    f.frame(17);
    expect(f.sendInput).toHaveBeenCalledTimes(1);
    expect(f.sendInput).toHaveBeenCalledWith({ kind: "pointer", action: "wheel", x: 0.25, y: 0.65, deltaX: 0, deltaY: 29 });
    f.pair("end", 19, 120); f.frame(34);
    expect(f.sendInput).toHaveBeenCalledTimes(2);
    f.touch("start", 40, [80, 100]); f.touch("end", 44, [80, 100]);
    f.frame(50); f.frame(68);
    expect(f.sendInput).toHaveBeenCalledTimes(2);
    f.unbind();
  });

  it("limits unacknowledged wheel input and invalidates queued motion on an outside tap", async () => {
    const f = fixture();
    let ack!: () => void;
    const pending = new Promise<void>(resolve => { ack = resolve; });
    f.sendInput.mockReturnValue(pending);
    f.pair("start", 0);
    for (let i = 1; i <= 12; i++) {
      f.pair("move", 16 * i, 140 - i * 6); f.frame(16 * i);
    }
    expect(f.sendInput).toHaveBeenCalledTimes(6);
    ack(); await pending; f.frame(208);
    const pixels = f.sendInput.mock.calls.reduce((sum, [event]) => sum + Number(event.deltaY), 0);
    expect(pixels).toEqual(Math.round(72 * 1.45));
    f.pair("end", 211, 68);
    document.dispatchEvent(new Event("pointerdown"));
    f.frame(226);
    expect(f.sendInput).toHaveBeenCalledTimes(7);
    f.unbind();
  });

  it.each(["cancel", "blur", "pagehide", "unbind"])("releases a held drag once on %s", interrupt => {
    const f = fixture();
    f.touch("start", 0, [80, 100]); f.touch("move", 450, [100, 120]);
    if (interrupt === "cancel") f.touch("cancel", 470);
    else if (interrupt === "unbind") f.unbind();
    else window.dispatchEvent(new Event(interrupt));
    f.unbind();
    expect(f.sendInput.mock.calls.map(([p]) => p.action)).toEqual(["down", "move", "up"]);
  });

  it("pinches around the remote cursor without sending any wheel or keyboard events", () => {
    const f = fixture();
    f.pair("start", 0);
    f.touch("move", 16, [80, 140], [200, 140]);
    f.touch("end", 20, [80, 140], [200, 140]);
    expect(f.zoomAtCursor).toHaveBeenCalledWith(2, { x: 0.25, y: 0.65 });
    expect(f.gesture).not.toHaveBeenCalled();
    expect(f.sendInput).not.toHaveBeenCalled();
    f.unbind();
  });
});

it("runs momentum on the animation clock for epoch timestamps, then stops on tab hide", () => {
  const f = fixture();
  const start = performance.timeOrigin;
  f.pair("start", start); f.pair("move", start + 20, 110); f.frame(21);
  f.pair("end", start + 24, 110);
  f.frame(40);
  expect(f.sendInput).toHaveBeenCalledTimes(2);
  Object.defineProperty(document, "hidden", { value: true });
  document.dispatchEvent(new Event("visibilitychange"));
  f.frame(60);
  expect(f.sendInput).toHaveBeenCalledTimes(2);
  f.unbind();
});
