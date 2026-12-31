import { describe, expect, it } from "vitest";
import { TrackpadScroll } from "./trackpad-scroll";

function fixture() {
  const pixels: number[] = [];
  const scroll = new TrackpadScroll((x, y) => { expect(x).toBe(0); pixels.push(y); });
  scroll.start(0);
  return { scroll, pixels, distance: () => pixels.reduce((a, b) => a + b, 0) };
}

describe("trackpad scrolling", () => {
  it.each([10, 20, 40, 80])("preserves fractional motion and suppresses jitter for %i samples", samples => {
    const { scroll, distance } = fixture();
    for (let i = 1; i <= samples; ++i) scroll.move(0.02, -10 / samples, 640 * i / samples);
    expect(distance()).toBe(15);
    scroll.release(650);
    expect(scroll.coasting).toBe(false);
  });

  it("uses time-based decay with a finite tail that is stable across refresh rates", () => {
    const fling = (hz: number) => {
      const { scroll, pixels, distance } = fixture();
      scroll.move(0, -30, 30);
      scroll.release(31);
      expect(scroll.coasting).toBe(true);
      for (let i = 1; i <= hz * 2; i++) scroll.frame(31 + i * 1000 / hz);
      expect(scroll.coasting).toBe(false);
      expect(pixels.every(y => y > 0)).toBe(true);
      expect(pixels[1]).toBeGreaterThan(pixels.at(-1)!);
      expect(distance()).toBeGreaterThan(300);
      return distance();
    };
    expect(Math.abs(fling(60) - fling(120))).toBeLessThanOrEqual(1);
  });

  it("does not fling after a pause or jump when a suspended page resumes", () => {
    const { scroll, distance } = fixture();
    scroll.move(0, 60, 25);
    scroll.release(110);
    expect(scroll.coasting).toBe(false);
    scroll.start(120);
    scroll.move(0, -60, 145);
    scroll.release(148);
    const before = distance();
    scroll.frame(1600);
    expect(scroll.coasting).toBe(false);
    expect(distance()).toBe(before);
  });
});
