import { describe, expect, it, vi } from "vitest";
import { highlightBox } from "./interactions";
import { sheetDismissDistance } from "./SheetGrip";
import { reducedMotion } from "./presence";

describe("shared motion", () => {
  it("keeps the highlight aligned through menu scale, borders and scrolling", () => {
    const menu = {
      getBoundingClientRect: () => ({ left: 40, top: 80, width: 180, height: 270 }),
      offsetWidth: 200, offsetHeight: 300, clientLeft: 1, clientTop: 1, scrollLeft: 0, scrollTop: 75,
    } as HTMLElement;
    const item = { getBoundingClientRect: () => ({ left: 49, top: 116, width: 162, height: 27 }) } as Element;
    expect(highlightBox(menu, item)).toEqual({ x: 9, y: 114, width: 180, height: 30 });
  });

  it("ignores hidden menus instead of dividing by zero", () => {
    const hidden = { getBoundingClientRect: () => ({ width: 0, height: 0 }) } as HTMLElement;
    expect(highlightBox(hidden, hidden)).toBeUndefined();
  });

  it("limits the drag needed for short and tall sheets", () => {
    expect(sheetDismissDistance(90)).toBe(48);
    expect(sheetDismissDistance(250)).toBeCloseTo(70);
    expect(sheetDismissDistance(600)).toBe(96);
  });

  it("checks the current OS preference and is safe outside a browser", () => {
    expect(reducedMotion()).toBe(true);
    const preference = { matches: false };
    vi.stubGlobal("window", { matchMedia: () => preference });
    try {
      expect(reducedMotion()).toBe(false);
      preference.matches = true;
      expect(reducedMotion()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
