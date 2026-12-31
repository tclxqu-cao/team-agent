const GAIN = 1.45;
const DECAY_MS = 215;
const RELEASE_WINDOW_MS = 65;
const FLICK_SPEED = 0.22;
const STOP_SPEED = 0.016;

/** Pixel deltas for the existing wheel transport. Velocity is in CSS px/ms. */
export class TrackpadScroll {
  private velocity = { x: 0, y: 0 };
  private displacement = { x: 0, y: 0 };
  private sent = { x: 0, y: 0 };
  private lastAt = 0;
  private travel = 0;
  private axis: "x" | "y" | null = null;
  private momentum = false;

  constructor(private readonly wheel: (x: number, y: number) => void) {}

  get coasting(): boolean { return this.momentum; }

  start(now: number): void {
    this.lastAt = now;
    this.travel = 0;
    this.axis = null;
    this.velocity = { x: 0, y: 0 };
    this.displacement = { x: 0, y: 0 };
    this.sent = { x: 0, y: 0 };
    this.momentum = false;
  }

  move(dx: number, dy: number, now: number): void {
    if (!dx && !dy) return;
    // Reject small cross-axis tremor without locking a deliberate change of direction.
    if (!this.axis) this.axis = Math.abs(dy) > Math.abs(dx) * 1.6 ? "y" : Math.abs(dx) > Math.abs(dy) * 1.6 ? "x" : null;
    if (this.axis === "y" && Math.abs(dx) < Math.max(2, Math.abs(dy) * 0.65)) dx = 0;
    else if (this.axis === "x" && Math.abs(dy) < Math.max(2, Math.abs(dx) * 0.65)) dy = 0;
    else this.axis = null;
    if (!dx && !dy) return;
    const dt = Math.max(4, now - this.lastAt);
    this.lastAt = now;
    const weight = this.travel ? 1 - Math.exp(-dt / 32) : 1;
    const smooth = (speed: number, delta: number) => {
      const sample = -delta / dt;
      return sample * speed < 0 ? sample : speed + (sample - speed) * weight;
    };
    this.velocity = { x: smooth(this.velocity.x, dx), y: smooth(this.velocity.y, dy) };
    this.travel += Math.hypot(dx, dy);
    this.send(-dx, -dy);
  }

  release(now: number): void {
    const speed = Math.hypot(this.velocity.x, this.velocity.y) * GAIN;
    if (this.travel < 14 || speed < FLICK_SPEED || now - this.lastAt > RELEASE_WINDOW_MS) return;
    const scale = Math.min(1, 3.2 / speed) * Math.exp(-Math.max(0, now - this.lastAt) / 85);
    this.velocity.x *= scale;
    this.velocity.y *= scale;
    this.lastAt = now;
    this.momentum = true;
  }

  frame(now: number): void {
    if (!this.momentum) return;
    const dt = now - this.lastAt;
    if (dt <= 0) return;
    // A suspended page must never replay a large catch-up jump.
    if (dt > 90) { this.momentum = false; return; }
    this.lastAt = now;
    const decay = Math.exp(-dt / DECAY_MS);
    const distance = DECAY_MS * (1 - decay);
    this.send(this.velocity.x * distance, this.velocity.y * distance);
    this.velocity.x *= decay;
    this.velocity.y *= decay;
    this.momentum = Math.hypot(this.velocity.x, this.velocity.y) * GAIN > STOP_SPEED;
  }

  private send(x: number, y: number): void {
    // Round the total, not each sample. Half-pixel ties must give the same result
    // whether the input device reported a stroke as four samples or forty.
    this.displacement.x += x;
    this.displacement.y += y;
    const round = (n: number) => Math.sign(n) * Math.round(Math.abs(n) * GAIN);
    const totalX = round(this.displacement.x), totalY = round(this.displacement.y);
    const dx = totalX - this.sent.x, dy = totalY - this.sent.y;
    this.sent = { x: totalX, y: totalY };
    if (dx || dy) this.wheel(dx, dy);
  }
}
