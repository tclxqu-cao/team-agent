import { describe, expect, it, vi } from "vitest";
import { bindLivePictureZoom, blockBrowserPageZoom, nextLivePictureZoom, nextLivePictureZoomFromGesture } from "./browser-live-zoom";

class GestureLike extends Event {
  scale = 1;
  clientX = 0;
  clientY = 0;
  constructor(type: string, init: Partial<GestureLike> = {}) {
    super(type, { bubbles: true, cancelable: true });
    Object.assign(this, init);
  }
}

class WheelLike extends Event {
  ctrlKey = false;
  metaKey = false;
  deltaY = 0;
  deltaMode = 0;
  clientX = 0;
  clientY = 0;
  constructor(init: Partial<WheelLike> & { cancelable?: boolean } = {}) {
    super("wheel", { bubbles: true, cancelable: init.cancelable ?? true });
    Object.assign(this, init);
  }
}

describe("remote picture zoom", () => {
  it("pinches the picture in and out without leaving the toolbar range", () => {
    expect(nextLivePictureZoom(1, -40)).toBeGreaterThan(1);
    expect(nextLivePictureZoom(1, 40)).toBeLessThan(1);
    expect(nextLivePictureZoom(5, -80)).toBe(5);
    expect(nextLivePictureZoom(0.5, 80)).toBe(0.5);
    expect(nextLivePictureZoom(1.25, 0)).toBe(1.25);
    expect(nextLivePictureZoomFromGesture(1, 2)).toBe(2);
    expect(nextLivePictureZoomFromGesture(2, 0.5)).toBe(1);
    expect(nextLivePictureZoomFromGesture(4, 2)).toBe(5);
  });

  it("cancels browser page zoom and scales only the picture under the pointer", () => {
    const picture = new EventTarget() as HTMLElement;
    picture.closest = (selector: string) => selector === ".browser-live-image-hit-area" ? picture : null;
    picture.getBoundingClientRect = () => ({ left: 10, top: 20, width: 200, height: 100, right: 210, bottom: 120, x: 10, y: 20, toJSON: () => ({}) });
    const surface = picture;
    const applyZoom = vi.fn();
    const release = bindLivePictureZoom(surface, () => 1, applyZoom);
    const zoom = new WheelLike({ ctrlKey: true, deltaY: -40, clientX: 110, clientY: 70 });
    Object.defineProperty(zoom, "target", { value: picture });
    surface.dispatchEvent(zoom);
    const scroll = new WheelLike({ deltaY: 40, clientX: 110, clientY: 70 });
    surface.dispatchEvent(scroll);
    const started = new GestureLike("gesturestart");
    const pinched = new GestureLike("gesturechange", { scale: 2, clientX: 110, clientY: 70 });
    surface.dispatchEvent(started);
    surface.dispatchEvent(pinched);

    expect(zoom.defaultPrevented).toBe(true);
    expect(scroll.defaultPrevented).toBe(false);
    expect(started.defaultPrevented).toBe(true);
    expect(pinched.defaultPrevented).toBe(true);
    expect(applyZoom).toHaveBeenCalledTimes(2);
    expect(applyZoom.mock.calls[1][0]).toBe(2);
    expect(applyZoom.mock.calls[0][0]).toBeGreaterThan(1);
    expect(applyZoom.mock.calls[0][1]).toMatchObject({ x: 0.5, y: 0.5, clientX: 110, clientY: 70 });
    release();
  });

  it("ignores a second Safari gesture stream from the pad while still blocking page zoom", () => {
    const surface = new EventTarget() as HTMLElement;
    const pad = { closest: () => pad };
    const zoom = vi.fn();
    const release = bindLivePictureZoom(surface, () => 1, zoom);
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
      const event = new GestureLike(type, { scale: 2 });
      Object.defineProperty(event, "target", { value: pad });
      surface.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(zoom).not.toHaveBeenCalled();
    release();
  });

  it("blocks page zoom on the remote desktop document without consuming ordinary scrolling", () => {
    const page = new EventTarget();
    const release = blockBrowserPageZoom(page);
    const pinch = new WheelLike({ metaKey: true, deltaY: -10 });
    const scroll = new WheelLike({ deltaY: 10 });
    page.dispatchEvent(pinch);
    page.dispatchEvent(scroll);
    expect(pinch.defaultPrevented).toBe(true);
    expect(scroll.defaultPrevented).toBe(false);
    release();
    const again = new WheelLike({ ctrlKey: true, deltaY: -10 });
    page.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
  });
});
