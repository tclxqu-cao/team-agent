import { TrackpadScroll } from "./trackpad-scroll";

export interface TrackpadPoint { x: number; y: number }

export type GestureAction =
  | "mission-control"
  | "app-expose"
  | "space-next"
  | "space-prev"
  | "show-desktop"
  | "launchpad"
  | "nav-back"
  | "nav-forward";

export type TrackpadEvent =
  | { kind: "move"; point: TrackpadPoint }
  | { kind: "click"; button: "left" | "right"; count: number; defer?: boolean; point: TrackpadPoint }
  | { kind: "wheel"; deltaX: number; deltaY: number; point: TrackpadPoint }
  | { kind: "drag"; active: boolean; point: TrackpadPoint }
  | { kind: "zoom"; scale: number; point: TrackpadPoint }
  | { kind: "gesture"; action: GestureAction; point: TrackpadPoint };

/**
 * Trackpad lives while controlling a desktop with a coarse pointer and pan mode
 * off (caller layers imeOn / quickKeys visibility on top).
 * Dimensions must be the unclipped surface size, not the resized viewport.
 */
export function trackpadLayoutMode(input: {
  coarsePointer: boolean;
  isDesktop: boolean;
  hasControl: boolean;
  panMode: boolean;
  width: number;
  height: number;
}): "portrait" | "landscape" | null {
  if (!input.coarsePointer || !input.isDesktop || !input.hasControl || input.panMode) return null;
  if (input.width <= 0 || input.height <= 0) return null;
  return input.width > input.height * 1.2 ? "landscape" : "portrait";
}

const TAP_SLOP = 3;
const HOLD_MS = 390;
export const DOUBLE_TAP_MS = 300;
const SPACE_PX = 36;
const SWIPE_PX = 48;

type Mode = "pending" | "move" | "drag" | "scroll" | "pinch" | "done";
interface Finger extends TrackpadPoint { startX: number; startY: number }
export interface FingerSample extends TrackpadPoint { id: number }
const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

/** Relative pointer and gesture recognition. Coordinates and thresholds are in CSS pixels. */
export class DesktopTrackpad {
  private cursor = { x: 0.5, y: 0.5 };
  private aspect = 1.6;
  private fingers = new Map<number, Finger>();
  private count = 0;
  private mode: Mode = "pending";
  private startAt = 0;
  private lastAt = 0;
  private speed = 0;
  private lastClick: { at: number; count: number; contact: TrackpadPoint } | null = null;
  private lastTwoTap = -Infinity;
  private secondTwoTap = false;
  private braking = false;
  private moved = false;
  private origin = { x: 0, y: 0 };
  private lastMid = this.origin;
  private originSpan = 0;
  private lastSpan = 0;
  private multiSamples = 0;
  private edge: "top" | "bottom" | null = null;
  private readonly scroll = new TrackpadScroll((deltaX, deltaY) =>
    this.emit({ kind: "wheel", deltaX, deltaY, point: this.cursorPoint() }));

  constructor(private readonly emit: (event: TrackpadEvent) => void) {}

  cursorPoint(): TrackpadPoint { return { ...this.cursor }; }
  get touching(): boolean { return this.fingers.size > 0; }
  get coasting(): boolean { return this.scroll.coasting; }
  frame(now: number): void { this.scroll.frame(now); }

  syncCursor(point: TrackpadPoint): void {
    if (this.touching || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    this.cursor = { x: clamp01(point.x), y: clamp01(point.y) };
  }

  setViewport(width: number, height: number): void {
    if (width > 0 && height > 0) this.aspect = width / height;
  }

  private gesture(action: GestureAction): void {
    this.mode = "done";
    this.emit({ kind: "gesture", action, point: this.cursorPoint() });
  }

  private geometry() {
    const points = [...this.fingers.values()];
    let x = 0, y = 0, span = 0;
    for (let i = 0; i < points.length; ++i) {
      x += points[i].x; y += points[i].y;
      for (let j = 0; j < i; ++j) {
        span = Math.max(span, Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y));
      }
    }
    return { mid: { x: x / points.length, y: y / points.length }, span };
  }

  down(id: number, point: TrackpadPoint, now: number, _width = 360, height = 360): void {
    if (this.fingers.has(id)) return;
    if (this.touching && this.coasting) this.scroll.start(now);
    if (!this.touching) {
      this.braking = this.coasting;
      this.scroll.start(now);
      this.startAt = this.lastAt = now;
      this.origin = point;
      this.speed = 0;
      this.count = 0;
      this.mode = "pending";
      this.moved = false;
      this.secondTwoTap = now - this.lastTwoTap < DOUBLE_TAP_MS;
      this.lastTwoTap = -Infinity;
    }
    this.fingers.set(id, { ...point, startX: point.x, startY: point.y });
    if (this.mode === "done" || this.fingers.size <= this.count) return;
    this.count = this.fingers.size;
    if (this.count === 1) return;
    this.lastClick = null;
    if (this.mode === "drag") {
      this.endDrag();
      return;
    }
    if (this.mode === "scroll" || this.mode === "pinch" || this.count > 4) {
      this.mode = "done";
      return;
    }
    const { mid, span } = this.geometry();
    this.mode = "pending";
    this.origin = this.lastMid = mid;
    this.multiSamples = 0;
    this.originSpan = this.lastSpan = span;
    this.scroll.start(now);
    const band = Math.min(28, height * 0.12);
    this.edge = mid.y <= band ? "top" : mid.y >= height - band ? "bottom" : null;
  }

  move(id: number, point: TrackpadPoint, now: number, width: number, _height: number): void {
    this.moveTouches([{ id, ...point }], now, width);
  }

  /** Commit every contact from the same native sample before classifying translation vs spread. */
  moveTouches(samples: FingerSample[], now: number, width: number): void {
    if (!this.touching || this.fingers.size !== this.count || this.mode === "done") return;
    let dx = 0, dy = 0;
    for (const sample of samples) {
      const finger = this.fingers.get(sample.id);
      if (!finger) continue;
      dx = sample.x - finger.x; dy = sample.y - finger.y;
      finger.x = sample.x; finger.y = sample.y;
      if (Math.hypot(finger.x - finger.startX, finger.y - finger.startY) > TAP_SLOP) this.moved = true;
    }
    if (this.count === 1) {
      if (!this.moved) return;
      if (this.mode === "pending") {
        const finger = this.fingers.values().next().value!;
        dx = finger.x - finger.startX; dy = finger.y - finger.startY;
        const repeat = this.lastClick && this.startAt - this.lastClick.at < DOUBLE_TAP_MS
          && Math.hypot(finger.startX - this.lastClick.contact.x, finger.startY - this.lastClick.contact.y) < 28;
        this.mode = now - this.startAt >= HOLD_MS || repeat ? "drag" : "move";
        this.lastClick = null;
        if (this.mode === "drag") this.emit({ kind: "drag", active: true, point: this.cursorPoint() });
      }
      if (!dx && !dy) return;
      const dt = Math.max(4, now - this.lastAt);
      const speed = Math.hypot(dx, dy) / dt;
      // Smooth the gain only. Filtering the position would add latency on direction changes.
      this.speed += (speed - this.speed) * (1 - Math.exp(-dt / 24));
      this.lastAt = now;
      const t = clamp01((this.speed - 0.07) / 0.95);
      const gain = (0.32 + 2.4 * t * t * (3 - 2 * t)) / Math.max(1, width);
      this.cursor = { x: clamp01(this.cursor.x + dx * gain), y: clamp01(this.cursor.y + dy * gain * this.aspect) };
      this.emit({ kind: "move", point: this.cursorPoint() });
      return;
    }

    // Some providers split a frame by finger. One isolated update could be
    // either a fast parallel swipe or a pinch with a stationary anchor.
    if (++this.multiSamples === 1 && samples.length < this.count) return;
    const { mid, span } = this.geometry();
    const x = mid.x - this.origin.x, y = mid.y - this.origin.y;
    const ax = Math.abs(x), ay = Math.abs(y);
    const spread = span - this.originSpan;
    const pan = Math.hypot(x, y);
    if (this.count >= 3) {
      if (this.count === 4 && Math.abs(spread) >= 40 && Math.abs(spread) > pan * 1.3) {
        this.gesture(spread > 0 ? "show-desktop" : "launchpad");
      } else if (ax >= SWIPE_PX && ax > ay * 1.3) {
        // Keep ordinary horizontal swipes on Spaces. Three fingers entering
        // from a side edge navigate history in apps supporting Command+[ / ].
        const inward = this.count === 3 && [...this.fingers.values()].some(finger =>
          x > 0 ? finger.startX <= 24 : finger.startX >= width - 24);
        if (inward) this.gesture(x > 0 ? "nav-back" : "nav-forward");
        else this.gesture(x < 0 ? "space-next" : "space-prev");
      } else if (this.count === 3 && ay >= SWIPE_PX && ay > ax * 1.2) {
        this.gesture(y < 0 ? "mission-control" : "app-expose");
      }
      return;
    }

    if (this.mode === "pending") {
      const separation = Math.abs(spread);
      const pinchThreshold = Math.max(9, this.originSpan * 0.065);
      if (separation >= pinchThreshold && separation > pan * 1.3) {
        this.mode = "pinch";
      } else if (pan < 4 || separation > pan * 1.3) {
        return;
      } else if (ax > ay * 1.3) {
        if (ax >= SPACE_PX) this.gesture(x < 0 ? "space-next" : "space-prev");
        return;
      } else if (ay > ax * 1.8 && ((this.edge === "bottom" && y < 0) || (this.edge === "top" && y > 0))) {
        if (ay >= SPACE_PX) this.gesture(y < 0 ? "mission-control" : "app-expose");
        return;
      } else if (ay >= ax || pan >= 12) {
        this.mode = "scroll";
      } else return;
    }
    if (this.mode === "pinch") {
      const scale = Math.max(12, span) / Math.max(12, this.lastSpan);
      if (scale !== 1) this.emit({ kind: "zoom", scale, point: this.cursorPoint() });
      this.lastSpan = span;
    } else if (this.mode === "scroll") {
      this.scroll.move(mid.x - this.lastMid.x, mid.y - this.lastMid.y, now);
      this.lastMid = mid;
    }
  }

  up(id: number, now: number, _width = 360): void {
    if (!this.fingers.delete(id)) return;
    if (this.mode === "drag") this.endDrag();
    if (this.mode === "scroll") {
      this.scroll.release(now);
      this.mode = "done";
    }
    // Once a finger lifts, the remaining contacts belong to the finished gesture.
    if (this.touching || this.mode !== "pending" || this.moved || this.braking) return;
    const held = now - this.startAt;
    if (this.count === 1 && held < 700) {
      const count = this.lastClick && now - this.lastClick.at < DOUBLE_TAP_MS ? this.lastClick.count + 1 : 1;
      this.lastClick = count === 3 ? null : { at: now, count, contact: this.origin };
      this.emit({ kind: "click", button: "left", count, point: this.cursorPoint() });
    } else if (this.count === 1 && held >= 700) {
      this.lastClick = null;
      this.emit({ kind: "click", button: "right", count: 1, point: this.cursorPoint() });
    } else if (this.count === 2 && held <= HOLD_MS) {
      if (this.secondTwoTap) this.gesture("mission-control");
      else {
        this.lastTwoTap = now;
        this.emit({ kind: "click", button: "right", count: 1, defer: true, point: this.cursorPoint() });
      }
    }
  }

  private endDrag(): void {
    this.mode = "done";
    this.emit({ kind: "drag", active: false, point: this.cursorPoint() });
  }

  reset(): void {
    if (this.mode === "drag") this.endDrag();
    this.fingers.clear();
    this.lastClick = null;
    this.lastTwoTap = -Infinity;
    this.scroll.start(0);
    this.mode = "pending";
  }
}
