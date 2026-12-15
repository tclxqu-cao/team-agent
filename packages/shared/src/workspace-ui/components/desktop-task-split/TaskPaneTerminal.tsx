import WorkspaceTerminal from "../terminal/WorkspaceTerminal";

export default function TaskPaneTerminal({ paneId, active, focused }: { paneId: string; active: boolean; focused: boolean }) {
  return <WorkspaceTerminal terminalId={`t-split-${paneId}`} title="分屏终端" active={active} focused={focused} />;
}
