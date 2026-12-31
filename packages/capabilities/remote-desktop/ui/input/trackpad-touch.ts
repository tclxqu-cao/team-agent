import { DesktopTrackpad, DOUBLE_TAP_MS, type GestureAction, type TrackpadEvent, type TrackpadPoint } from "./desktop-trackpad";

export interface TrackpadControls {
  readCursor(): TrackpadPoint | undefined;
  viewport?: { width: number; height: number };
  sendInput(input: Record<string, unknown>): void | Promise<unknown>;
  zoomAtCursor(scale: number, point: TrackpadPoint): void;
  gesture(action: GestureAction): void;
  dragging(active: boolean): void;
}

/** One binding per controlled surface. Never carry timers, momentum or a held button to the next display. */
export function bindDesktopTrackpad(element: HTMLElement, controls: TrackpadControls): () => void {
  let rightClick: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let wheel: Extract<TrackpadEvent, { kind: "wheel" }> | undefined;
  let inFlight = 0;
  let bounds: DOMRect;
  const pointer = (action: string, point: TrackpadPoint, extra: Record<string, unknown>) =>
    controls.sendInput({ kind: "pointer", action, ...point, ...extra });
  const flushWheel = () => {
    if (!wheel) return;
    const { point, deltaX, deltaY } = wheel;
    wheel = undefined;
    if (!deltaX && !deltaY) return;
    const receipt = pointer("wheel", point, { deltaX, deltaY });
    if (receipt) {
      inFlight++;
      const settled = () => { inFlight--; };
      receipt.then(settled, settled);
    }
  };
  const schedule = () => {
    frame ??= requestAnimationFrame(now => {
      pad.frame(now);
      // Keep room in the 16-operation reliable window for click/drag barriers.
      // A slow connection accumulates distance, never a backlog of individual frames.
      if (inFlight < 6) flushWheel();
      frame = undefined;
      if (pad.coasting || wheel) schedule();
    });
  };
  const pad = new DesktopTrackpad(event => {
    if (event.kind === "wheel") {
      if (wheel) {
        wheel.deltaX += event.deltaX;
        wheel.deltaY += event.deltaY;
      } else wheel = event;
      schedule();
      return;
    }
    flushWheel();
    if (event.kind === "move") pointer("move", event.point, { button: "left" });
    else if (event.kind === "drag") {
      pointer(event.active ? "down" : "up", event.point, { button: "left" });
      controls.dragging(event.active);
    } else if (event.kind === "zoom") controls.zoomAtCursor(event.scale, event.point);
    else if (event.kind === "gesture") controls.gesture(event.action);
    else {
      const click = () => {
        const button = { button: event.button, ...(event.count > 1 ? { click: event.count } : {}) };
        pointer("down", event.point, button);
        pointer("up", event.point, button);
      };
      if (event.defer) rightClick = setTimeout(click, DOUBLE_TAP_MS);
      else click();
    }
  });

  const consume = (event: Event) => {
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
  };
  // Keep release time and animation frames on the same clock even for epoch-based TouchEvents.
  const timestamp = (event: Event) => event.timeStamp > 1e12 ? event.timeStamp - performance.timeOrigin : event.timeStamp;
  const samples = (list: TouchList) => Array.from(list, t => ({
    id: t.identifier, x: t.clientX - bounds.left, y: t.clientY - bounds.top,
  }));
  const onStart = (event: TouchEvent) => {
    consume(event);
    if (!pad.touching) {
      clearTimeout(rightClick);
      if (pad.coasting) wheel = undefined;
      else flushWheel();
      bounds = element.getBoundingClientRect();
      const point = controls.readCursor();
      if (point) pad.syncCursor(point);
      const viewport = controls.viewport;
      if (viewport) pad.setViewport(viewport.width, viewport.height);
    }
    for (const { id, x, y } of samples(event.changedTouches)) {
      pad.down(id, { x, y }, timestamp(event), bounds.width, bounds.height);
    }
  };
  const onMove = (event: TouchEvent) => {
    consume(event);
    if (pad.touching) pad.moveTouches(samples(event.changedTouches), timestamp(event), bounds.width);
  };
  const onEnd = (event: TouchEvent) => {
    consume(event);
    if (!pad.touching) return;
    const ended = samples(event.changedTouches);
    // A fast flick can have its final position delivered only on touchend.
    pad.moveTouches(ended, timestamp(event), bounds.width);
    for (const { id } of ended) pad.up(id, timestamp(event));
    if (pad.coasting) schedule();
  };
  const cancel = () => {
    clearTimeout(rightClick);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    wheel = undefined;
    pad.reset();
  };
  const onOutsidePress = (event: Event) => {
    if (!event.composedPath().includes(element)) cancel();
  };
  const onCancel = (event: Event) => { consume(event); cancel(); };
  const onVisibility = () => { if (document.hidden) cancel(); };
  element.addEventListener("touchstart", onStart, { passive: false });
  element.addEventListener("touchmove", onMove, { passive: false });
  element.addEventListener("touchend", onEnd, { passive: false });
  element.addEventListener("touchcancel", onCancel, { passive: false });
  element.addEventListener("contextmenu", consume);
  window.addEventListener("blur", cancel);
  window.addEventListener("pagehide", cancel);
  document.addEventListener("visibilitychange", onVisibility);
  document.addEventListener("pointerdown", onOutsidePress, true);
  return () => {
    element.removeEventListener("touchstart", onStart);
    element.removeEventListener("touchmove", onMove);
    element.removeEventListener("touchend", onEnd);
    element.removeEventListener("touchcancel", onCancel);
    element.removeEventListener("contextmenu", consume);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("pagehide", cancel);
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("pointerdown", onOutsidePress, true);
    cancel();
  };
}
