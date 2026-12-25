import { useEffect, useRef, useState } from "react";
import { DesktopTrackpad, type GestureAction, type TrackpadEvent } from "./desktop-trackpad";

export type TouchDeckLayout = "portrait" | "landscape";
type Modifier = "Meta" | "Shift" | "Control" | "Alt";

const MODIFIERS: Array<{ id: Modifier; label: string }> = [
  { id: "Meta", label: "⌘" },
  { id: "Shift", label: "⇧" },
  { id: "Control", label: "⌃" },
  { id: "Alt", label: "⌥" },
];

const RAIL_KEYS: Array<{ label: string; key: string; code: string }> = [
  { label: "esc", key: "Escape", code: "Escape" },
  { label: "Tab", key: "Tab", code: "Tab" },
  { label: "←", key: "ArrowLeft", code: "ArrowLeft" },
  { label: "↑", key: "ArrowUp", code: "ArrowUp" },
  { label: "↓", key: "ArrowDown", code: "ArrowDown" },
  { label: "→", key: "ArrowRight", code: "ArrowRight" },
  { label: "回车", key: "Enter", code: "Enter" },
  { label: "退格", key: "Backspace", code: "Backspace" },
];

/** Magic-Trackpad multi-finger gestures -> native macOS Mission Control / app shortcuts. */
export const TRACKPAD_GESTURE_SHORTCUTS: Record<GestureAction, { label: string; key: string; code: string; modifiers: Modifier[] }> = {
  "mission-control": { label: "调度中心（再双击退出）", key: "MissionControl", code: "GestureMissionControl", modifiers: [] },
  "app-expose": { label: "当前应用的窗口", key: "ArrowDown", code: "ArrowDown", modifiers: ["Control"] },
  "space-next": { label: "切到本屏下一个桌面/全屏 →", key: "SpaceNext", code: "GestureSpaceNext", modifiers: [] },
  "space-prev": { label: "← 切到本屏上一个桌面/全屏", key: "SpacePrev", code: "GestureSpacePrev", modifiers: [] },
  "show-desktop": { label: "显示桌面", key: "F3", code: "F3", modifiers: ["Meta"] },
  launchpad: { label: "启动台", key: "F4", code: "F4", modifiers: [] },
  "nav-back": { label: "后退", key: "[", code: "BracketLeft", modifiers: ["Meta"] },
  "nav-forward": { label: "前进", key: "]", code: "BracketRight", modifiers: ["Meta"] },
  "zoom-in": { label: "放大", key: "=", code: "Equal", modifiers: ["Meta"] },
  "zoom-out": { label: "缩小", key: "-", code: "Minus", modifiers: ["Meta"] },
};

interface Props {
  layout: TouchDeckLayout;
  sendInput: (input: Record<string, unknown>) => void;
  sendKey: (key: string, code: string, modifiers?: string[]) => void;
}

/** Touch-only controls shown while controlling a desktop (portrait trackpad / landscape key rails). */
export function DesktopTouchDeck({ layout, sendInput, sendKey }: Props) {
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;
  const sendKeyRef = useRef(sendKey);
  sendKeyRef.current = sendKey;
  // Two-finger scroll events arrive at ~60Hz but the reliable input channel is
  // strictly ordered (each request awaits the previous reply). Coalesce deltas
  // into one wheel event every 40ms so scrolling never queues up behind itself.
  const wheelBufferRef = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> | null }>({ x: 0, y: 0, timer: null });
  const [feedback, setFeedback] = useState<string | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rightClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRightClick = () => {
    if (rightClickTimerRef.current) { clearTimeout(rightClickTimerRef.current); rightClickTimerRef.current = null; }
  };
  const padRef = useRef<DesktopTrackpad | null>(null);
  if (!padRef.current) {
    padRef.current = new DesktopTrackpad((event: TrackpadEvent) => {
      const send = sendInputRef.current;
      if (event.kind === "move") {
        send({ kind: "pointer", action: "move", ...event.point, button: "left" });
      } else if (event.kind === "wheel") {
        const buffer = wheelBufferRef.current;
        buffer.x += event.deltaX;
        buffer.y += event.deltaY;
        if (!buffer.timer) {
          buffer.timer = setTimeout(() => {
            buffer.timer = null;
            const deltaX = buffer.x, deltaY = buffer.y;
            buffer.x = 0; buffer.y = 0;
            send({ kind: "pointer", action: "wheel", ...padRef.current!.cursorPoint(), deltaX, deltaY });
          }, 40);
        }
      } else if (event.kind === "drag") {
        send({ kind: "pointer", action: event.active ? "down" : "up", ...event.point, button: "left" });
      } else if (event.kind === "gesture") {
        // A second two-finger tap cancels the pending right-click of the first tap.
        cancelRightClick();
        const shortcut = TRACKPAD_GESTURE_SHORTCUTS[event.action];
        sendKeyRef.current(shortcut.key, shortcut.code, shortcut.modifiers);
        setFeedback(shortcut.label);
        if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = setTimeout(() => setFeedback(null), event.action === "zoom-in" || event.action === "zoom-out" ? 650 : 1100);
      } else if (event.button === "right" && event.count === 1) {
        cancelRightClick();
        const point = event.point;
        rightClickTimerRef.current = setTimeout(() => {
          rightClickTimerRef.current = null;
          send({ kind: "pointer", action: "down", ...point, button: "right" });
          send({ kind: "pointer", action: "up", ...point, button: "right" });
        }, 260);
      } else {
        const click = event.count > 1 ? { click: event.count } : {};
        send({ kind: "pointer", action: "down", ...event.point, button: event.button, ...click });
        send({ kind: "pointer", action: "up", ...event.point, button: event.button, ...click });
      }
    });
  }
  const [locked, setLocked] = useState<Modifier | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    if (wheelBufferRef.current.timer) clearTimeout(wheelBufferRef.current.timer);
    cancelRightClick();
    padRef.current?.reset();
  }, [layout]);

  // Native touch listeners on the trackpad: iOS Safari can drop React synthetic
  // pointer capture/pointerup during multi-touch, which made gestures unreliable.
  useEffect(() => {
    if (layout !== "portrait") return;
    const element = surfaceRef.current;
    const pad = padRef.current!;
    if (!element) return;
    const local = (touch: Touch) => {
      const rect = element.getBoundingClientRect();
      return { x: touch.clientX - rect.left, y: touch.clientY - rect.top, width: rect.width, height: rect.height };
    };
    const onStart = (event: TouchEvent) => {
      event.preventDefault();
      event.stopPropagation();
      for (const touch of Array.from(event.changedTouches)) {
        const { x, y, width, height } = local(touch);
        pad.down(touch.identifier, { x, y }, event.timeStamp, width, height);
      }
    };
    const onMove = (event: TouchEvent) => {
      event.preventDefault();
      event.stopPropagation();
      for (const touch of Array.from(event.changedTouches)) {
        const { x, y, width, height } = local(touch);
        pad.move(touch.identifier, { x, y }, event.timeStamp, width, height);
      }
    };
    const onEnd = (event: TouchEvent) => {
      event.preventDefault();
      event.stopPropagation();
      for (const touch of Array.from(event.changedTouches)) {
        const { width } = local(touch);
        pad.up(touch.identifier, event.timeStamp, width);
      }
    };
    const onCancel = (event: TouchEvent) => {
      event.preventDefault();
      event.stopPropagation();
      pad.reset();
    };
    element.addEventListener("touchstart", onStart, { passive: false });
    element.addEventListener("touchmove", onMove, { passive: false });
    element.addEventListener("touchend", onEnd, { passive: false });
    element.addEventListener("touchcancel", onCancel, { passive: false });
    return () => {
      element.removeEventListener("touchstart", onStart);
      element.removeEventListener("touchmove", onMove);
      element.removeEventListener("touchend", onEnd);
      element.removeEventListener("touchcancel", onCancel);
      pad.reset();
    };
  }, [layout]);

  const toggleModifier = (id: Modifier) => setLocked(current => (current === id ? null : id));
  const pressKey = (key: string, code: string) => sendKey(key, code, locked ? [locked] : []);

  if (layout === "portrait") {
    return (
      <div className="browser-live-touch-deck browser-live-touch-deck--portrait" aria-label="触控板">
        <div className="browser-live-trackpad__status">
          <span>妙控手势板</span>
          <small>双指左右切全屏 · 双击调度中心 · 上下滚动</small>
        </div>
        <div ref={surfaceRef} className="browser-live-trackpad__pad" role="application" aria-label="妙控手势板触控面">
          <div className="browser-live-trackpad__legend" aria-hidden="true">
            <span>双指左右 · 切全屏｜双击 · 调度中心｜上下 · 滚动｜捏合 · 缩放</span>
          </div>
          {feedback && <div className="browser-live-trackpad__toast" role="status">{feedback}</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="browser-live-touch-deck browser-live-touch-deck--landscape" aria-label="桌面快捷键">
      <div className="browser-live-touch-rail" role="group" aria-label="修饰键">
        {MODIFIERS.map(item => (
          <button
            key={item.id}
            type="button"
            className="browser-live-touch-key"
            aria-pressed={locked === item.id}
            onClick={() => toggleModifier(item.id)}
          >{item.label}</button>
        ))}
      </div>
      <div className="browser-live-touch-rail" role="group" aria-label="按键">
        {RAIL_KEYS.map(item => (
          <button
            key={item.code}
            type="button"
            className="browser-live-touch-key"
            onClick={() => pressKey(item.key, item.code)}
          >{item.label}</button>
        ))}
      </div>
    </div>
  );
}
