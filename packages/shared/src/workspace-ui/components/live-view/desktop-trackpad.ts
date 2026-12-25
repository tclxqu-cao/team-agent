export interface TrackpadPoint { x: number; y: number }

export type GestureAction =
  | "mission-control"
  | "app-expose"
  | "space-next"
  | "space-prev"
  | "show-desktop"
  | "launchpad"
  | "nav-back"
  | "nav-forward"
  | "zoom-in"
  | "zoom-out";

export type TrackpadEvent =
  | { kind: "move"; point: TrackpadPoint }
  | { kind: "click"; button: "left" | "right"; count: number; point: TrackpadPoint }
  | { kind: "wheel"; deltaX: number; deltaY: number; point: TrackpadPoint }
  | { kind: "drag"; active: boolean; point: TrackpadPoint }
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

const TAP_SLOP_PX = 9;
const TAP_MAX_MS = 420;
const DOUBLE_TAP_MS = 340;
const LONG_PRESS_MS = 420;
const MOVE_GAIN = 1.6;
const DECIDE_PX = 14;
const SWIPE_MIN_PX = 48;
const H_SWIPE_MIN_PX = 36;
const PINCH_STEP_PX = 38;

type Mode = "undecided" | "move" | "drag" | "scroll" | "h-swipe" | "pinch" | "multi-swipe";

interface Finger { x: number; y: number; startX: number; startY: number; downAt: number }

function clamp01(value: number): number {
  return Math.max(0.002, Math.min(0.998, value));
}

/**
 * Magic-Trackpad recognizer (pure logic, no DOM/network).
 * Two-finger gestures carry the primary navigation (iOS Safari reliably delivers
 * at most two touches); 3/4-finger gestures are an enhancement on other browsers.
 */
export class DesktopTrackpad {
  private cursor: TrackpadPoint = { x: 0.5, y: 0.5 };
  private points = new Map<number, Finger>();
  private maxFingers = 0;
  private mode: Mode = "undecided";
  private moved = false;
  private twoMoved = false;
  private lastClickAt: number | null = null;
  private lastTwoTapAt: number | null = null;
  private lastMid: TrackpadPoint | null = null;
  private accX = 0;
  private accY = 0;
  private pinchStepDist = 0;
  private originDist = 0;
  private originSpan = 0;
  private edgeY: "top" | "bottom" | null = null;
  private fired = false;

  constructor(private readonly emit: (event: TrackpadEvent) => void) {}

  cursorPoint(): TrackpadPoint { return { ...this.cursor }; }

  syncCursor(point: TrackpadPoint): void {
    this.cursor = { x: clamp01(point.x), y: clamp01(point.y) };
  }

  private emitGesture(action: GestureAction): void {
    this.emit({ kind: "gesture", action, point: this.cursorPoint() });
  }

  #midpoint(): TrackpadPoint {
    const list = [...this.points.values()];
    const sum = list.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y }), { x: 0, y: 0 });
    return { x: sum.x / list.length, y: sum.y / list.length };
  }

  #span(): number {
    const list = [...this.points.values()];
    let max = 0;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        max = Math.max(max, Math.hypot(list[i].x - list[j].x, list[i].y - list[j].y));
      }
    }
    return max;
  }

  #distanceForTwo(): number {
    const list = [...this.points.values()];
    return list.length >= 2 ? Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y) : 0;
  }

  private resetGestureState(edgeY: "top" | "bottom" | null): void {
    this.mode = "undecided";
    this.moved = false;
    this.twoMoved = false;
    this.fired = false;
    this.maxFingers = 0;
    this.lastMid = null;
    this.accX = 0; this.accY = 0;
    this.originDist = 0; this.originSpan = 0;
    this.edgeY = edgeY;
  }

  down(id: number, point: TrackpadPoint, now: number, padWidth = 360, padHeight = 360): void {
    if (this.points.size === 0) {
      if (this.mode === "drag") this.emit({ kind: "drag", active: false, point: this.cursorPoint() });
      const edgeY = point.y < padHeight * 0.24 ? "top" : point.y > padHeight * 0.76 ? "bottom" : null;
      this.resetGestureState(edgeY);
    }
    this.points.set(id, { x: point.x, y: point.y, startX: point.x, startY: point.y, downAt: now });
    this.maxFingers = Math.max(this.maxFingers, this.points.size);
    if (this.points.size === 2) {
      if (this.mode === "drag") this.emit({ kind: "drag", active: false, point: this.cursorPoint() });
      this.mode = "undecided";
      this.twoMoved = false;
      this.originDist = this.#distanceForTwo();
      this.pinchStepDist = this.originDist;
      this.originSpan = this.originDist;
      this.accX = 0; this.accY = 0;
      this.lastMid = this.#midpoint();
    } else if (this.points.size >= 3) {
      if (this.mode === "drag") this.emit({ kind: "drag", active: false, point: this.cursorPoint() });
      this.mode = "multi-swipe";
      this.originDist = this.#distanceForTwo();
      this.originSpan = this.#span();
      this.accX = 0; this.accY = 0;
      this.lastMid = this.#midpoint();
    }
  }

  move(id: number, point: TrackpadPoint, now: number, padWidth: number, padHeight: number): void {
    const prev = this.points.get(id);
    if (!prev) return;
    const dx = point.x - prev.x;
    const dy = point.y - prev.y;
    prev.x = point.x; prev.y = point.y;
    if (Math.hypot(point.x - prev.startX, point.y - prev.startY) > TAP_SLOP_PX) this.moved = true;

    if (this.maxFingers >= 3 || this.mode === "multi-swipe") {
      const mid = this.#midpoint();
      if (this.lastMid && this.points.size >= this.maxFingers) {
        this.accX += mid.x - this.lastMid.x;
        this.accY += mid.y - this.lastMid.y;
      }
      this.lastMid = mid;
      if (this.points.size >= 2) this.#tryMulti();
      return;
    }

    if (this.points.size === 2) {
      const mid = this.#midpoint();
      const mx = this.lastMid ? mid.x - this.lastMid.x : 0;
      const my = this.lastMid ? mid.y - this.lastMid.y : 0;
      this.lastMid = mid;
      const dist = this.#distanceForTwo();

      if (this.mode === "pinch") {
        this.#emitPinchStep(dist - this.pinchStepDist);
        return;
      }
      if (this.mode === "scroll") {
        this.#emitWheel(mx, my);
        return;
      }
      if (this.mode === "h-swipe") {
        this.accX += mx; this.accY += my;
        if (!this.fired && Math.abs(this.accX) >= H_SWIPE_MIN_PX) {
          this.fired = true;
          this.emitGesture(this.accX < 0 ? "space-next" : "space-prev");
        }
        return;
      }

      // undecided: accumulate centroid pan and finger separation until intent is clear.
      this.accX += mx; this.accY += my;
      const pan = Math.hypot(this.accX, this.accY);
      const spread = Math.abs(dist - this.originDist);
      if (pan >= DECIDE_PX || spread >= 22) this.twoMoved = true;
      if (pan < DECIDE_PX && spread < 22) return;

      if (this.edgeY === "bottom" && this.accY <= -18 && -this.accY > Math.abs(this.accX) * 1.8) {
        this.fired = true;
        this.mode = "h-swipe";
        this.emitGesture("mission-control");
      } else if (this.edgeY === "top" && this.accY >= 18 && this.accY > Math.abs(this.accX) * 1.8) {
        this.fired = true;
        this.mode = "h-swipe";
        this.emitGesture("app-expose");
      } else if (spread >= 22 && spread > pan * 1.25) {
        this.mode = "pinch";
        this.pinchStepDist = dist;
        this.emitGesture(dist - this.originDist > 0 ? "zoom-in" : "zoom-out");
      } else if (Math.abs(this.accX) >= 16 && Math.abs(this.accX) > Math.abs(this.accY) * 1.3) {
        // Horizontal intent has priority; keep accumulating X until threshold.
        if (Math.abs(this.accX) >= H_SWIPE_MIN_PX && !this.fired) {
          this.fired = true;
          this.mode = "h-swipe";
          this.emitGesture(this.accX < 0 ? "space-next" : "space-prev");
        } else {
          return;
        }
      } else if (Math.abs(this.accY) > Math.abs(this.accX) * 1.2) {
        this.mode = "scroll";
        this.#emitWheel(this.accX, this.accY);
      } else {
        return;
      }
      this.accX = 0; this.accY = 0;
      return;
    }

    if (this.points.size !== 1 || (!dx && !dy)) return;
    if (this.mode === "undecided" && now - prev.downAt >= LONG_PRESS_MS && this.moved) {
      this.mode = "drag";
      this.emit({ kind: "drag", active: true, point: this.cursorPoint() });
    }
    if (this.mode !== "drag") this.mode = "move";
    this.cursor = {
      x: clamp01(this.cursor.x + (dx / Math.max(1, padWidth)) * MOVE_GAIN),
      y: clamp01(this.cursor.y + (dy / Math.max(1, padHeight)) * MOVE_GAIN),
    };
    this.emit({ kind: "move", point: this.cursorPoint() });
  }

  up(id: number, now: number, _padWidth = 360): void {
    const entry = this.points.get(id);
    if (!entry) return;
    const countBefore = this.points.size;
    this.points.delete(id);
    if (countBefore >= 3) {
      if (this.points.size === 0) this.resetGestureState(null);
      else this.lastMid = this.#midpoint();
      return;
    }
    if (this.mode === "drag" && this.points.size === 0) {
      this.mode = "undecided";
      this.emit({ kind: "drag", active: false, point: this.cursorPoint() });
      return;
    }
    if (countBefore === 2 && this.points.size === 1) {
      if (this.twoMoved || this.mode !== "undecided") { this.moved = true; this.mode = "move"; }
      return;
    }
    if (this.points.size === 0) {
      if (this.maxFingers === 1 && !this.moved && now - entry.downAt <= TAP_MAX_MS) {
        const isDouble = this.lastClickAt !== null && now - this.lastClickAt < DOUBLE_TAP_MS;
        this.lastClickAt = isDouble ? null : now;
        this.emit({ kind: "click", button: "left", count: isDouble ? 2 : 1, point: this.cursorPoint() });
      } else if (this.maxFingers === 2 && !this.twoMoved && this.mode === "undecided") {
        const isDouble = this.lastTwoTapAt !== null && now - this.lastTwoTapAt < DOUBLE_TAP_MS;
        this.lastTwoTapAt = isDouble ? null : now;
        if (isDouble) this.emitGesture("mission-control");
        else this.emit({ kind: "click", button: "right", count: 1, point: this.cursorPoint() });
      }
      this.resetGestureState(null);
    }
  }

  reset(): void {
    if (this.mode === "drag") this.emit({ kind: "drag", active: false, point: this.cursorPoint() });
    this.points.clear();
    this.resetGestureState(null);
  }

  #emitWheel(mx: number, my: number): void {
    // Natural scrolling: fingers move up -> content moves up (wheel deltaY > 0).
    const deltaX = Math.max(-160, Math.min(160, Math.round(-mx * 1.2)));
    const deltaY = Math.max(-160, Math.min(160, Math.round(-my * 1.2)));
    if (deltaX || deltaY) this.emit({ kind: "wheel", deltaX, deltaY, point: this.cursorPoint() });
  }

  #emitPinchStep(delta: number): void {
    if (Math.abs(delta) < PINCH_STEP_PX) return;
    const steps = Math.trunc(delta / PINCH_STEP_PX);
    this.pinchStepDist += steps * PINCH_STEP_PX;
    for (let i = 0; i < Math.min(3, Math.abs(steps)); i++) {
      this.emitGesture(steps > 0 ? "zoom-in" : "zoom-out");
    }
  }

  #tryMulti(): void {
    if (this.fired) return;
    const spanDelta = this.#span() - this.originSpan;
    if (this.maxFingers >= 4) {
      if (spanDelta >= SWIPE_MIN_PX * 0.8) { this.fired = true; this.emitGesture("show-desktop"); return; }
      if (spanDelta <= -SWIPE_MIN_PX * 0.8) { this.fired = true; this.emitGesture("launchpad"); return; }
    }
    const adx = Math.abs(this.accX), ady = Math.abs(this.accY);
    if (Math.max(adx, ady) < SWIPE_MIN_PX) return;
    if (adx > ady * 1.3) {
      this.fired = true;
      if (this.maxFingers === 3) this.emitGesture(this.accX < 0 ? "space-next" : "space-prev");
      else this.emitGesture(this.accX < 0 ? "space-next" : "space-prev");
    } else if (this.maxFingers === 3 && ady > adx * 1.2) {
      this.fired = true;
      this.emitGesture(this.accY < 0 ? "mission-control" : "app-expose");
    }
  }
}
