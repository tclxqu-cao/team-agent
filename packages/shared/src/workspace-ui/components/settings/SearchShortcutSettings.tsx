import { Keyboard, List, MessagesSquare, RotateCcw } from "lucide-react";
import { useState } from "react";
import { DEFAULT_SEARCH_SHORTCUT, searchChord, type SearchArea } from "../../lib/workspaces/search-shortcuts";
import { useUIStore } from "../../stores/uiStore";

const actions = [
  { area: "sessions", label: "搜索会话", scope: "左侧会话列表", Icon: List },
  { area: "messages", label: "搜索消息内容", scope: "当前会话", Icon: MessagesSquare },
] as const;

export default function SearchShortcutSettings() {
  const shortcuts = useUIStore(state => state.searchShortcuts);
  const setShortcut = useUIStore(state => state.setSearchShortcut);
  const [recording, setRecording] = useState<SearchArea | null>(null);
  return <section className="settings-group">
    <h3><Keyboard size={18} aria-hidden="true" />搜索快捷键</h3>
    {actions.map(({ area, label, scope, Icon }) =>
      <div key={area} className="settings-row">
        <Icon size={18} aria-hidden="true" /><span>{label}</span><small>{scope}</small>
        <button type="button" className="settings-button" aria-label={"修改" + label + "快捷键"}
          aria-pressed={recording === area}
          onClick={() => setRecording(area)}
          onBlur={() => setRecording(null)}
          onKeyDown={event => {
            if (area !== recording || event.key === "Tab") return;
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Escape") { setRecording(null); return; }
            const chord = searchChord(event);
            if (!chord) return;
            setShortcut(area, chord);
            setRecording(null);
          }}>
          {recording === area ? "请按组合键" : shortcuts[area]}
        </button>
        <button type="button" className="settings-button settings-icon-action"
          aria-label={"恢复" + label + "默认快捷键"} title="恢复默认快捷键"
          disabled={shortcuts[area] === DEFAULT_SEARCH_SHORTCUT}
          onClick={() => setShortcut(area, DEFAULT_SEARCH_SHORTCUT)}>
          <RotateCcw size={14} />
        </button>
      </div>,
    )}
    <small style={{ color: "var(--text-secondary)" }}>
      {recording ? "按 Ctrl 或 ⌘ 加字母或数字，可同时按 Shift。按 Esc 取消。" : "默认也支持 ⌘F。修改后自动保存在本机。"}
    </small>
  </section>;
}
