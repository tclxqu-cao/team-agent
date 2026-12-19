import { describe, expect, it } from "vitest";
import { composerPopoverPosition } from "./composer-popover-position";

describe("composerPopoverPosition", () => {
  const viewport = { top: 0, left: 0, width: 1200, height: 900 };

  it("keeps a directory menu inside the leftmost narrow task column", () => {
    const result = composerPopoverPosition({ top: 700, left: 0, right: 190, bottom: 736 }, viewport, 420, { align: "left" });
    expect(result).toEqual({ left: 16, top: 272, width: 320, maxHeight: 420 });
  });

  it("opens the directory menu above the left edge of its wide button", () => {
    const result = composerPopoverPosition({ top: 700, left: 590, right: 1130, bottom: 748 }, viewport, 420, { align: "left" });
    expect(result).toEqual({ left: 590, top: 272, width: 320, maxHeight: 420 });
  });

  it("moves a left-aligned directory menu inside a narrow viewport", () => {
    const result = composerPopoverPosition(
      { top: 700, left: 240, right: 372, bottom: 748 },
      { ...viewport, width: 390 },
      420,
      { align: "left" },
    );
    expect(result.left + result.width).toBe(374);
  });

  it("clamps the menu to the right window edge", () => {
    const result = composerPopoverPosition({ top: 700, left: 890, right: 1210, bottom: 736 }, viewport, 420);
    expect(result.left + result.width).toBe(1184);
  });

  it("opens below a high composer and constrains a tall workspace list", () => {
    const result = composerPopoverPosition({ top: 40, left: 20, right: 220, bottom: 76 }, { ...viewport, height: 300 }, 700);
    expect(result.top).toBe(84);
    expect(result.maxHeight).toBe(200);
    expect(result.top + result.maxHeight).toBe(284);
  });

  it("uses the visible mobile viewport including offsets and available width", () => {
    const result = composerPopoverPosition({ top: 380, left: 40, right: 280, bottom: 416 }, { top: 120, left: 20, width: 280, height: 360 }, 420);
    expect(result.left).toBe(36);
    expect(result.width).toBe(248);
    expect(result.top).toBe(136);
    expect(result.maxHeight).toBe(236);
  });

  it("keeps a long skill list fully on screen above the composer in a small window", () => {
    const result = composerPopoverPosition(
      { top: 149, left: 12, right: 448, bottom: 318 },
      { top: 0, left: 0, width: 460, height: 328 },
      1800,
      { width: 436, maxHeight: 320 },
    );
    expect(result).toEqual({ left: 16, top: 16, width: 428, maxHeight: 125 });
  });
});
