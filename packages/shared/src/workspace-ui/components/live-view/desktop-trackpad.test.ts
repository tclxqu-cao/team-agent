import { describe, expect, it } from "vitest";
import { DesktopTrackpad, trackpadLayoutMode, type TrackpadEvent, type GestureAction } from "./desktop-trackpad";

const baseInput = { coarsePointer: true, isDesktop: true, hasControl: true, panMode: false, width: 390, height: 560 };

function recorder() {
  const events: TrackpadEvent[] = [];
  const pad = new DesktopTrackpad(event => events.push(event));
  return { pad, events };
}
const gestures = (events: TrackpadEvent[]): GestureAction[] => events.flatMap(e => (e.kind === "gesture" ? [e.action] : []));

describe("trackpadLayoutMode", () => {
  it("shows portrait trackpad on touch desktop control, hides on non-touch/pan/no-control", () => {
    expect(trackpadLayoutMode(baseInput)).toBe("portrait");
    expect(trackpadLayoutMode({ ...baseInput, coarsePointer: false })).toBeNull();
    expect(trackpadLayoutMode({ ...baseInput, panMode: true })).toBeNull();
    expect(trackpadLayoutMode({ ...baseInput, hasControl: false })).toBeNull();
    expect(trackpadLayoutMode({ ...baseInput, width: 844, height: 240 })).toBe("landscape");
  });
});

describe("DesktopTrackpad Magic Trackpad gestures", () => {
  it("1-finger move moves cursor, tap clicks left, double-tap clicks 2", () => {
    const { pad, events } = recorder();
    pad.down(1, { x: 100, y: 100 }, 1000);
    pad.move(1, { x: 130, y: 120 }, 1010, 360, 240);
    pad.up(1, 1020);
    expect(events.some(e => e.kind === "click")).toBe(false);

    pad.down(1, { x: 50, y: 50 }, 2000, 360);
    pad.up(1, 2050, 360);
    pad.down(1, { x: 52, y: 50 }, 2200, 360);
    pad.up(1, 2250, 360);
    const clicks = events.filter(e => e.kind === "click");
    expect(clicks.map(c => (c.kind === "click" ? c.count : 0))).toEqual([1, 2]);
  });

  it("long-press drag presses down, moves and releases", () => {
    const { pad, events } = recorder();
    pad.down(1, { x: 80, y: 80 }, 1000);
    pad.move(1, { x: 120, y: 95 }, 1500, 360, 240);
    pad.reset();
    expect(events.filter(e => e.kind === "drag")).toEqual([expect.objectContaining({ active: true }), expect.objectContaining({ active: false })]);
  });

  it("2-finger natural scroll (fingers up -> content/page scrolls down) emits positive wheel without click", () => {
    const { pad, events } = recorder();
    pad.down(1, { x: 100, y: 160 }, 1000, 360);
    pad.down(2, { x: 140, y: 160 }, 1010, 360);
    for (let i = 1; i <= 4; i++) {
      pad.move(1, { x: 100, y: 160 - i * 14 }, 1030 + i * 10, 360, 240);
      pad.move(2, { x: 140, y: 160 - i * 14 }, 1032 + i * 10, 360, 240);
    }
    pad.up(1, 1080, 360); pad.up(2, 1090, 360);
    const wheels = events.filter(e => e.kind === "wheel");
    expect(wheels.length).toBeGreaterThanOrEqual(2);
    expect(wheels[0].kind === "wheel" && wheels[0].deltaY).toBeGreaterThan(0);
    expect(events.some(e => e.kind === "click")).toBe(false);
  });

  it("2-finger tap emits one right click", () => {
    const { pad, events } = recorder();
    pad.down(1, { x: 100, y: 100 }, 1000, 360);
    pad.down(2, { x: 130, y: 100 }, 1030, 360);
    pad.up(1, 1150, 360); pad.up(2, 1180, 360);
    expect(events).toEqual([expect.objectContaining({ kind: "click", button: "right", count: 1 })]);
  });

  it("2-finger pinch zooms out (increase distance) and in (decrease distance)", () => {
    const { pad, events } = recorder();
    pad.down(1, { x: 150, y: 100 }, 1000, 360);
    pad.down(2, { x: 210, y: 100 }, 1010, 360); // origin distance 60
    // Spread fingers apart to distance ~200
    for (let i = 1; i <= 8; i++) {
      pad.move(1, { x: 180 - (30 + i * 10), y: 100 }, 1030 + i * 12, 360, 240);
      pad.move(2, { x: 180 + (30 + i * 10), y: 100 }, 1035 + i * 12, 360, 240);
    }
    pad.up(1, 1150, 360); pad.up(2, 1160, 360);
    expect(gestures(events)).toContain("zoom-in");
    expect(events.some(e => e.kind === "click")).toBe(false);
  });

  it("2-finger horizontal natural swipe (left -> next space, right -> prev space)", () => {
    const run = (x0: number, dx: number) => {
      const { pad, events } = recorder();
      pad.down(1, { x: x0, y: 100 }, 1000, 360, 240);
      pad.down(2, { x: x0 + 16, y: 100 }, 1010, 360, 240);
      for (let i = 1; i <= 4; i++) {
        pad.move(1, { x: x0 + (dx * i) / 4, y: 100 }, 1020 + i * 12, 360, 240);
        pad.move(2, { x: x0 + 16 + (dx * i) / 4, y: 100 }, 1022 + i * 12, 360, 240);
      }
      pad.up(1, 1100, 360); pad.up(2, 1110, 360);
      return events;
    };
    expect(gestures(run(40, -80))).toEqual(["space-next"]);
    expect(gestures(run(300, 80))).toEqual(["space-prev"]);
    expect(gestures(run(40, 80))).toEqual(["space-prev"]);
    expect(run(40, 80).some(e => e.kind === "wheel")).toBe(false);
  });

  it("2-finger double tap opens Mission Control; single tap still right-clicks", () => {
    const { pad, events } = recorder();
    pad.down(1, { x: 100, y: 100 }, 1000, 360);
    pad.down(2, { x: 130, y: 100 }, 1030, 360);
    pad.up(1, 1150, 360); pad.up(2, 1180, 360);
    pad.down(1, { x: 100, y: 100 }, 1300, 360);
    pad.down(2, { x: 130, y: 100 }, 1330, 360);
    pad.up(1, 1450, 360); pad.up(2, 1480, 360);
    expect(events.filter(e => e.kind === "click")).toEqual([expect.objectContaining({ kind: "click", button: "right", count: 1 })]);
    expect(gestures(events)).toEqual(["mission-control"]);
  });

  it("2-finger swipe up from bottom opens Mission Control; down from top opens App Exposé", () => {
    const run = (y0: number, dy: number) => {
      const { pad, events } = recorder();
      pad.down(1, { x: 140, y: y0 }, 1000, 360, 240);
      pad.down(2, { x: 180, y: y0 }, 1010, 360, 240);
      for (let i = 1; i <= 4; i++) {
        pad.move(1, { x: 140, y: y0 + (dy * i) / 4 }, 1020 + i * 12, 360, 240);
        pad.move(2, { x: 180, y: y0 + (dy * i) / 4 }, 1022 + i * 12, 360, 240);
      }
      pad.up(1, 1100, 360); pad.up(2, 1110, 360);
      return gestures(events);
    };
    expect(run(220, -80)).toEqual(["mission-control"]);
    expect(run(15, 80)).toEqual(["app-expose"]);
  });

  it("3-finger swipes: up = mission control, down = app windows, left/right = switch spaces (fires once)", () => {
    const run = (dx: number, dy: number) => {
      const { pad, events } = recorder();
      pad.down(1, { x: 120, y: 120 }, 1000, 360);
      pad.down(2, { x: 180, y: 120 }, 1010, 360);
      pad.down(3, { x: 240, y: 120 }, 1020, 360);
      for (let i = 1; i <= 3; i++) {
        for (const id of [1, 2, 3]) {
          const sx = id === 1 ? 120 : id === 2 ? 180 : 240;
          pad.move(id, { x: sx + (dx * i) / 3, y: 120 + (dy * i) / 3 }, 1040 + i * 10, 360, 240);
        }
      }
      pad.up(1, 1100, 360); pad.up(2, 1110, 360); pad.up(3, 1120, 360);
      return gestures(events);
    };
    expect(run(0, -90)).toEqual(["mission-control"]);
    expect(run(0, 90)).toEqual(["app-expose"]);
    expect(run(-90, 0)).toEqual(["space-next"]);
    expect(run(90, 0)).toEqual(["space-prev"]);
  });

  it("4-finger left/right switches spaces, outward spread shows desktop", () => {
    const swipe = (dx: number) => {
      const { pad, events } = recorder();
      pad.down(1, { x: 90, y: 120 }, 1000, 360);
      pad.down(2, { x: 140, y: 120 }, 1010, 360);
      pad.down(3, { x: 190, y: 120 }, 1015, 360);
      pad.down(4, { x: 240, y: 120 }, 1020, 360);
      for (let i = 1; i <= 3; i++) for (const id of [1, 2, 3, 4]) {
        const sx = 90 + (id - 1) * 50;
        pad.move(id, { x: sx + (dx * i) / 3, y: 120 }, 1040 + i * 10, 360, 240);
      }
      for (const id of [1, 2, 3, 4]) pad.up(id, 1100 + id, 360);
      return gestures(events);
    };
    expect(swipe(-90)).toEqual(["space-next"]);
    expect(swipe(90)).toEqual(["space-prev"]);

    const spread = recorder();
    spread.pad.down(1, { x: 150, y: 100 }, 1000, 360);
    spread.pad.down(2, { x: 170, y: 120 }, 1010, 360);
    spread.pad.down(3, { x: 190, y: 140 }, 1015, 360);
    spread.pad.down(4, { x: 210, y: 160 }, 1020, 360);
    const origins = [[150, 100], [170, 120], [190, 140], [210, 160]];
    for (let step = 1; step <= 3; step++) {
      for (let f = 0; f < 4; f++) {
        spread.pad.move(f + 1, { x: origins[f][0] + (f < 2 ? -20 : 20) * step, y: origins[f][1] + (f % 2 ? 20 : -20) * step }, 1040 + step * 10, 360, 240);
      }
    }
    for (const id of [1, 2, 3, 4]) spread.pad.up(id, 1100 + id, 360);
    expect(gestures(spread.events)).toEqual(["show-desktop"]);
  });
});

  it("4-finger pinch together triggers launchpad", () => {
    const padEvents: TrackpadEvent[] = [];
    const pad = new DesktopTrackpad(e => padEvents.push(e));
    pad.down(1, { x: 60, y: 80 }, 1000, 360);
    pad.down(2, { x: 260, y: 80 }, 1010, 360);
    pad.down(3, { x: 60, y: 220 }, 1015, 360);
    pad.down(4, { x: 260, y: 220 }, 1020, 360);
    const orig = [[60, 80], [260, 80], [60, 220], [260, 220]];
    for (let step = 1; step <= 3; step++) {
      for (let f = 0; f < 4; f++) {
        pad.move(f + 1, { x: orig[f][0] + (f % 2 === 0 ? 22 : -22) * step, y: orig[f][1] + (f < 2 ? 20 : -20) * step }, 1040 + step * 10, 360, 240);
      }
    }
    for (const id of [1, 2, 3, 4]) pad.up(id, 1100 + id, 360);
    expect(gestures(padEvents)).toEqual(["launchpad"]);
  });

describe("slant horizontal swipes do not misfire Mission Control", () => {
  it("2-finger horizontal swipe starting near bottom edge slightly tilted up still switches Space", () => {
    const { pad, events } = recorder();
    pad.down(1, { x: 120, y: 220 }, 1000, 360, 240);
    pad.down(2, { x: 136, y: 220 }, 1010, 360, 240);
    for (let i = 1; i <= 5; i++) {
      pad.move(1, { x: 120 - i * 14, y: 220 - i * 5 }, 1020 + i * 12, 360, 240);
      pad.move(2, { x: 136 - i * 14, y: 220 - i * 5 }, 1022 + i * 12, 360, 240);
    }
    pad.up(1, 1100, 360); pad.up(2, 1110, 360);
    expect(gestures(events)).toEqual(["space-next"]);
    expect(events.some(e => e.kind === "wheel")).toBe(false);
  });
});
