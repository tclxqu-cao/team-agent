import { useRef, useState } from "react";
import { SquareTerminal, X } from "lucide-react";
import WorkspaceTerminal from "./WorkspaceTerminal";
import "./session-terminal-dock.css";

export default function SessionTerminalDock({ id, sessionId, cwd, focused, onClose }: {
  id: string;
  sessionId: string;
  cwd: string;
  focused: boolean;
  onClose: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; y: number; height: number } | null>(null);
  const [height, setHeight] = useState(248);
  const [currentCwd, setCurrentCwd] = useState<string | null>(null);
  const [exited, setExited] = useState(false);
  const resize = (requested: number) => {
    const available = panel.current?.parentElement?.clientHeight ?? 0;
    const maximum = Math.floor(available * 0.6);
    setHeight(Math.min(maximum, Math.max(Math.min(maximum, 100), requested)));
  };

  return <section ref={panel} id={id} className="session-terminal-dock" aria-label="会话终端" style={{ height }}>
    <div className="session-terminal-resize" role="separator" tabIndex={0} aria-orientation="horizontal" aria-label="调整终端高度"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || !panel.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, y: event.clientY, height: panel.current.offsetHeight };
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (start?.pointerId === event.pointerId) resize(start.height + start.y - event.clientY);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        resize((panel.current?.offsetHeight ?? height) + (event.key === "ArrowUp" ? 20 : -20));
      }} />
    <div className="session-terminal-toolbar">
      <SquareTerminal size={15} aria-hidden="true" />
      <span>终端</span>
      <span className="session-terminal-directory" title={currentCwd ?? cwd}>{currentCwd ?? cwd}</span>
      <button type="button" className="ui-icon-button" title="收起终端" aria-label="收起终端" onClick={onClose}>
        <X size={15} aria-hidden="true" />
      </button>
    </div>
    <div className="session-terminal-body">
      {exited ? <div className="workspace-terminal-connection" role="status">
        <span>终端已退出</span>
        <button type="button" onClick={() => { setCurrentCwd(null); setExited(false); }}>重新打开</button>
      </div> : <WorkspaceTerminal terminalId={`t-session-${sessionId}`} title="会话终端" cwd={cwd}
        active focused={focused} showKeybar={false} onCwdChange={setCurrentCwd} onExit={() => setExited(true)} />}
    </div>
  </section>;
}
