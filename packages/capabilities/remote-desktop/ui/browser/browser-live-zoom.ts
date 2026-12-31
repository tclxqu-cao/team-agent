export const LIVE_PICTURE_ZOOM_MIN = 0.5;
export const LIVE_PICTURE_ZOOM_MAX = 5;

export interface LivePictureZoomAnchor {
  x: number;
  y: number;
  clientX: number;
  clientY: number;
}

/** Trackpad pinch and Ctrl/Cmd+wheel are the browser's page-zoom gesture. */
export function isBrowserPageZoomWheel(event: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return event.ctrlKey || event.metaKey;
}

/** Pinch out (positive deltaY) shrinks the picture; pinch in grows it. Stays inside the toolbar range. */
export function nextLivePictureZoom(current: number, deltaY: number, deltaMode = 0): number {
  const safe = clampLivePictureZoom(current);
  if (!Number.isFinite(deltaY) || deltaY === 0) return safe;
  const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return clampLivePictureZoom(safe * Math.exp(-pixels * 0.002));
}

export function clampLivePictureZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(LIVE_PICTURE_ZOOM_MAX, Math.max(LIVE_PICTURE_ZOOM_MIN, value));
}

/** iOS pinch reports a scale relative to where the gesture began (1 = unchanged). */
export function nextLivePictureZoomFromGesture(startZoom: number, scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return clampLivePictureZoom(startZoom);
  return clampLivePictureZoom(clampLivePictureZoom(startZoom) * scale);
}

const GESTURE_EVENTS = ["gesturestart", "gesturechange", "gestureend"] as const;
const LISTENER_OPTIONS = { capture: true, passive: false } as const;

interface ZoomWheel extends Event {
  ctrlKey: boolean;
  metaKey: boolean;
  deltaY: number;
  deltaMode?: number;
  clientX: number;
  clientY: number;
}

interface PinchGesture extends Event {
  scale?: number;
  clientX?: number;
  clientY?: number;
}

function gestureScale(event: Event): number | null {
  const scale = (event as PinchGesture).scale;
  return typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? scale : null;
}

function isZoomWheel(event: Event): event is ZoomWheel {
  return "deltaY" in event && typeof (event as ZoomWheel).deltaY === "number";
}

function pictureRect(target: EventTarget | null, fallback: HTMLElement): Pick<DOMRect, "left" | "top" | "width" | "height"> {
  const element = target as (Element & { closest?: Element["closest"] }) | null;
  const picture = element?.closest?.(".browser-live-image-hit-area") ?? fallback;
  return picture.getBoundingClientRect();
}

/** Stop Safari/Chrome from scaling the whole page. Does not apply the picture zoom itself. */
export function blockBrowserPageZoom(target: EventTarget): () => void {
  const stopGesture = (event: Event) => {
    if (event.cancelable) event.preventDefault();
  };
  const stopWheel = (event: Event) => {
    if (!isZoomWheel(event) || !isBrowserPageZoomWheel(event) || !event.cancelable) return;
    event.preventDefault();
  };
  target.addEventListener("wheel", stopWheel, LISTENER_OPTIONS);
  for (const name of GESTURE_EVENTS) target.addEventListener(name, stopGesture, LISTENER_OPTIONS);
  return () => {
    target.removeEventListener("wheel", stopWheel, LISTENER_OPTIONS);
    for (const name of GESTURE_EVENTS) target.removeEventListener(name, stopGesture, LISTENER_OPTIONS);
  };
}

/**
 * Keep pinch / Ctrl+wheel on the live picture: cancel the browser page zoom and
 * scale only the remote image. Touch pinches are handled separately by pointer events.
 */
export function bindLivePictureZoom(
  element: HTMLElement,
  readZoom: () => number,
  applyZoom: (next: number, anchor: LivePictureZoomAnchor) => void,
): () => void {
  let gestureStartZoom: number | null = null;
  const onGesture = (event: Event) => {
    if (event.cancelable) event.preventDefault();
    // Safari also sends GestureEvents for a touch sequence handled by the pad.
    if ((event.target as Element | null)?.closest?.(".browser-live-trackpad__pad")) return;
    if (event.type === "gesturestart") {
      gestureStartZoom = readZoom();
      if (element.dataset) element.dataset.liveGestureZoom = "1";
      return;
    }
    if (event.type === "gestureend") {
      gestureStartZoom = null;
      if (element.dataset) delete element.dataset.liveGestureZoom;
      return;
    }
    const scale = gestureScale(event);
    if (gestureStartZoom == null || scale == null) return;
    const next = nextLivePictureZoomFromGesture(gestureStartZoom, scale);
    const rect = pictureRect(event.target, element);
    const pinch = event as PinchGesture;
    const clientX = typeof pinch.clientX === "number" ? pinch.clientX : rect.left + rect.width / 2;
    const clientY = typeof pinch.clientY === "number" ? pinch.clientY : rect.top + rect.height / 2;
    applyZoom(next, {
      x: (clientX - rect.left) / (rect.width || 1),
      y: (clientY - rect.top) / (rect.height || 1),
      clientX,
      clientY,
    });
  };
  const onWheel = (event: Event) => {
    if (!isZoomWheel(event) || !isBrowserPageZoomWheel(event)) return;
    if (event.cancelable) event.preventDefault();
    const next = nextLivePictureZoom(readZoom(), event.deltaY, event.deltaMode ?? 0);
    const rect = pictureRect(event.target, element);
    applyZoom(next, {
      x: (event.clientX - rect.left) / (rect.width || 1),
      y: (event.clientY - rect.top) / (rect.height || 1),
      clientX: event.clientX,
      clientY: event.clientY,
    });
  };
  element.addEventListener("wheel", onWheel, LISTENER_OPTIONS);
  for (const name of GESTURE_EVENTS) element.addEventListener(name, onGesture, LISTENER_OPTIONS);
  return () => {
    element.removeEventListener("wheel", onWheel, LISTENER_OPTIONS);
    for (const name of GESTURE_EVENTS) element.removeEventListener(name, onGesture, LISTENER_OPTIONS);
    if (element.dataset) delete element.dataset.liveGestureZoom;
  };
}
