import { useState } from "react";
import TerminalPane from "../../../../shared/src/console/TerminalPane";
import { resolveWebTheme } from "../../../../shared/src/console/themes";
import { useGateway } from "../../../../shared/src/console/useGateway";
import { useUIStore } from "../../stores/uiStore";
import { openDesktopGatewaySocket, type DesktopGatewayTransport } from "../../lib/desktop-gateway-socket";

async function webTerminalNonce(): Promise<string> {
  const response = await fetch("/api/web-console/bootstrap", { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new Error("终端连接验证失败");
  const { wsNonce } = await response.json() as { wsNonce?: string };
  if (!wsNonce) throw new Error("终端连接验证失败");
  return wsNonce;
}

interface PaneProps { paneId: string; active: boolean; focused: boolean }

function ConnectedTerminal({ paneId, active, focused, transport }: PaneProps & { transport?: DesktopGatewayTransport }) {
  const skin = useUIStore(state => state.skin);
  const [keyOrder, setKeyOrder] = useState<string[]>([]);
  const [keybarHidden, setKeybarHidden] = useState(true);
  const [authError, setAuthError] = useState(false);
  const gateway = useGateway(() => {}, webTerminalNonce, () => setAuthError(true),
    transport ? () => openDesktopGatewaySocket(transport) : undefined);

  return <div className="task-pane-terminal">
    <TerminalPane terminalId={`t-split-${paneId}`} title="分屏终端" visible={active} autoFocus={focused}
      state={gateway.state} rpc={gateway.rpc} onEvent={gateway.onEvent}
      onTerminalData={gateway.onTerminalData} onTerminalReset={gateway.onTerminalReset} sendTerminalInput={gateway.sendTerminalInput}
      keyOrder={keyOrder} keybarHidden={keybarHidden} onKeyOrderChange={setKeyOrder} onKeybarHiddenChange={setKeybarHidden}
      terminalTheme={resolveWebTheme(skin)} />
    {!gateway.state.connected && <div className="task-pane-terminal-connection" role={authError || gateway.state.error ? "alert" : "status"}>
      {authError || gateway.state.error ? <>
        <span>无法连接本机终端</span>
        <button type="button" onClick={() => { setAuthError(false); void gateway.reconnect(); }}>重试</button>
      </> : "正在连接本机终端"}
    </div>}
  </div>;
}

export default function TaskPaneTerminal(props: PaneProps) {
  const service = typeof window === "undefined" ? undefined : window.sharedServiceApi;
  if (service && !service.terminalSocket) return <div className="task-pane-terminal-connection" role="status">请更新桌面端以连接本机终端</div>;
  return <ConnectedTerminal {...props} transport={service?.terminalSocket} />;
}
