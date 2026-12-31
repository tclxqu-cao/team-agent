import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LIVE_FRAME_PACKET_TYPE, PRIMARY_DESKTOP_LIVE_ID, readLiveFramePacket, type WebBrowserMethod } from "@agent/core/browser";
import { useGateway } from "../../../console/useGateway";
import WorkspaceTabLoading from "../../../console/WorkspaceTabLoading";
import type { BrowserLiveApi } from "../../../contracts/agent-api";
import type { DesktopLiveSocketMode } from "../../../contracts/desktop-connection";
import { openDesktopGatewaySocket, type DesktopGatewayTransport } from "../../lib/connection/desktop-gateway-socket";
import BrowserLivePanel from "@agent/remote-desktop/ui/BrowserLivePanel";

type Listener = Parameters<BrowserLiveApi["onEvent"]>[0];

export interface DesktopLiveConnection {
  transport: DesktopGatewayTransport;
  mode: DesktopLiveSocketMode;
}

function RemoteDesktopConnection({ transport, mode, active, onRetry, onClose }: DesktopLiveConnection & {
  active: boolean;
  onRetry(): void;
  onClose(): void;
}) {
  const [failure, setFailure] = useState("");
  const listeners = useRef(new Set<Listener>());
  const emit = useCallback<Listener>(event => listeners.current.forEach(listener => listener(event)), []);
  const { rpc, onEvent, state, epoch } = useGateway(bytes => {
    const frame = readLiveFramePacket(bytes);
    if (!frame || frame.type !== LIVE_FRAME_PACKET_TYPE.watcherFrame) return;
    void rpc("browser:frame-ack", { channelId: frame.channelId, sequence: frame.sequence,
      viewportEdge: Math.ceil(Math.max(window.innerWidth, window.innerHeight) * (window.devicePixelRatio || 1)),
    }).catch(() => undefined);
    emit({ type: "browser:frame", sessionId: PRIMARY_DESKTOP_LIVE_ID, sequence: frame.sequence,
      data: frame.payload.slice().buffer, mime: "image/jpeg", timestamp: Date.now() });
  }, async () => "", () => setFailure(current => current || "无法建立远程桌面连接，请重试"),
  () => openDesktopGatewaySocket(transport, mode, error => {
    setFailure(error instanceof Error ? error.message : "无法连接远程桌面");
  }));

  useEffect(() => {
    const unsubscribe = ["browser:session", "browser:state", "browser:closed", "browser:webrtc", "browser:desktop-activity"]
      .map(type => onEvent(type, emit));
    return () => unsubscribe.forEach(off => off());
  }, [onEvent, emit]);
  useEffect(() => { emit({ type: "browser:connection", connected: state.connected, epoch }); }, [state.connected, epoch, emit]);

  const api = useMemo<BrowserLiveApi>(() => ({
    request<T>(method: WebBrowserMethod, payload?: Record<string, unknown>) {
      return rpc<T>(method, method === "browser:watch" ? { ...payload, frameAck: true } : payload);
    },
    onEvent(listener) {
      listeners.current.add(listener);
      return () => { listeners.current.delete(listener); };
    },
  }), [rpc]);

  if (failure) return <div className="workspace-remote-desktop-error">
    <p role="alert">{failure}</p>
    <button type="button" className="settings-button" onClick={onRetry}>重试连接</button>
  </div>;
  if (!epoch) return <WorkspaceTabLoading tab="remote-desktop" />;
  return <BrowserLivePanel remoteApi={api} open active={active} embedded desktopOnly onClose={onClose} />;
}

export default function DesktopRemoteDesktopTab({ transport, mode, active, onClose }: DesktopLiveConnection & {
  active: boolean;
  onClose(): void;
}) {
  const [attempt, setAttempt] = useState(0);
  return <RemoteDesktopConnection key={attempt} transport={transport} mode={mode} active={active} onClose={onClose}
    onRetry={() => setAttempt(current => current + 1)} />;
}
