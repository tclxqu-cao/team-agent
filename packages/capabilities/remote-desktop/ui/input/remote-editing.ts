import type { BrowserLiveSession } from "@agent/shared/contracts/agent-api";

/** A tapped text field on the remote screen, in logical screen coordinates. */
export interface RemoteEditableField {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** True when an incoming session view would regress an established controller
 *  state. Takeover/return RPC replies travel through the audit path and can
 *  lose the race against the faster event-stream confirm; merging them would
 *  flip the panel back to a transitional state that no further event will
 *  ever correct. */
export function isStaleControlReply(
  existing: BrowserLiveSession | null | undefined,
  incoming: BrowserLiveSession,
): boolean {
  if (!existing) return false;
  // The takeover reply lost against its own user-controlled confirm.
  if (existing.state === "user-controlled" && existing.isController === true && incoming.state === "handoff-requested") return true;
  // The return reply lost against its own agent-controlled confirm; a fresh
  // return-requested can only follow user-controlled, never agent-controlled.
  if (existing.state === "agent-controlled" && incoming.state === "return-requested") return true;
  return false;
}

const TOUCH_SCROLL_MIN_PX = 2;

/** Whether a viewport-fraction point lands inside (or near) a remembered region. */
export function remoteFieldContains(
  field: RemoteEditableField | null,
  viewport: { width: number; height: number } | null | undefined,
  x: number,
  y: number,
  pad = 0.02,
): boolean {
  if (!field || !viewport || !viewport.width || !viewport.height) return false;
  const left = field.x / viewport.width - pad;
  const top = field.y / viewport.height - pad;
  const right = (field.x + field.w) / viewport.width + pad;
  const bottom = (field.y + field.h) / viewport.height + pad;
  return x >= left && x <= right && y >= top && y <= bottom;
}

/** Maps a two-finger drag to a remote wheel delta. Swiping up (to.y < from.y)
 *  scrolls the remote content down, matching how a phone page scrolls. */
export function touchScrollDelta(
  from: { x: number; y: number },
  to: { x: number; y: number },
  min = TOUCH_SCROLL_MIN_PX,
): { deltaX: number; deltaY: number } | null {
  const delta = { deltaX: Math.round(from.x - to.x), deltaY: Math.round(from.y - to.y) };
  if (Math.abs(delta.deltaX) < min && Math.abs(delta.deltaY) < min) return null;
  return delta;
}
