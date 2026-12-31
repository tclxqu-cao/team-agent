import { useEffect, useRef, useState } from "react";
import type { GestureAction, TrackpadPoint } from "./desktop-trackpad";
import { bindDesktopTrackpad } from "./trackpad-touch";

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
  "mission-control": { label: "调度中心", key: "MissionControl", code: "GestureMissionControl", modifiers: [] },
  "app-expose": { label: "当前应用的窗口", key: "ArrowDown", code: "ArrowDown", modifiers: ["Control"] },
  "space-next": { label: "下一个空间 →", key: "SpaceNext", code: "GestureSpaceNext", modifiers: [] },
  "space-prev": { label: "← 上一个空间", key: "SpacePrev", code: "GestureSpacePrev", modifiers: [] },
  "show-desktop": { label: "显示桌面", key: "F3", code: "F3", modifiers: ["Meta"] },
  launchpad: { label: "启动台", key: "F4", code: "F4", modifiers: [] },
  "nav-back": { label: "后退", key: "[", code: "BracketLeft", modifiers: ["Meta"] },
  "nav-forward": { label: "前进", key: "]", code: "BracketRight", modifiers: ["Meta"] },
};

interface Props {
  layout: TouchDeckLayout;
  readCursor: () => TrackpadPoint | undefined;
  viewport?: { width: number; height: number };
  zoomAtCursor: (scale: number, point: TrackpadPoint) => void;
  sendInput: (input: Record<string, unknown>) => void | Promise<unknown>;
  sendKey: (key: string, code: string, modifiers?: string[]) => void;
}

/** Touch-only controls shown while controlling a desktop (portrait trackpad / landscape key rails). */
export function DesktopTouchDeck(props: Props) {
  const { layout, sendKey } = props;
  const latest = useRef(props);
  latest.current = props;
  const [feedback, setFeedback] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [locked, setLocked] = useState<Modifier | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = surfaceRef.current;
    if (layout !== "portrait" || !element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unbind = bindDesktopTrackpad(element, {
      get viewport() { return latest.current.viewport; },
      readCursor: () => latest.current.readCursor(),
      sendInput: input => latest.current.sendInput(input),
      zoomAtCursor: (scale, point) => latest.current.zoomAtCursor(scale, point),
      dragging: setDragging,
      gesture(action) {
        const shortcut = TRACKPAD_GESTURE_SHORTCUTS[action];
        latest.current.sendKey(shortcut.key, shortcut.code, shortcut.modifiers);
        setFeedback(shortcut.label);
        clearTimeout(timer);
        timer = setTimeout(() => setFeedback(null), 900);
      },
    });
    return () => { clearTimeout(timer); unbind(); };
  }, [layout]);

  const toggleModifier = (id: Modifier) => setLocked(current => (current === id ? null : id));
  const pressKey = (key: string, code: string) => sendKey(key, code, locked ? [locked] : []);

  if (layout === "portrait") {
    return (
      <div className="browser-live-touch-deck browser-live-touch-deck--portrait" aria-label="触控板">
        <div className="browser-live-trackpad__status">
          <span>妙控手势板</span>
          <small role="status">{dragging ? "正在拖动 · 抬手松开" : feedback ?? "单指移动 · 轻点选择 · 长按拖动"}</small>
        </div>
        <div ref={surfaceRef} className="browser-live-trackpad__pad" data-dragging={dragging || undefined}
          role="application" aria-label="妙控手势板触控面"
          aria-description="单指移动，轻点选择，双击打开，点两下按住拖动。双指轻点右键，双指双击调度中心，上下滚动，左右切换空间，捏合缩放画面。三指从左右边缘内滑可后退或前进。">
          <div className="browser-live-trackpad__legend" aria-hidden="true">
            <span>双指轻点右键 · 双指双击调度中心</span>
            <span>上下滚动 · 左右切空间 · 捏合缩放画面</span>
          </div>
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
