import { createContext, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { PRIMARY_DESKTOP_LIVE_ID } from "../../../core/src/domain/live-view/desktop-control";
import type { WebBrowserMethod } from "../../../core/src/domain/web-console/WebBrowserBridge";
import { LIVE_FRAME_PACKET_TYPE, readLiveFramePacket } from "../../../core/src/infrastructure/live-view/frame-packet";
import { useGateway } from "../../../shared/src/console/useGateway";
import type { BrowserLiveApi } from "../../../shared/src/contracts/agent-api";
import { openDesktopGatewaySocket, type DesktopGatewayTransport } from "../lib/desktop-gateway-socket";

export const DesktopSessionPreviewContext = createContext<BrowserLiveApi | undefined>(undefined);
type PreviewListener = Parameters<BrowserLiveApi["onEvent"]>[0];

const previewMethods = new Set(["browser:list", "browser:desktop-watch", "browser:desktop-unwatch"]);

export default function DesktopSessionPreviewBridge({ transport, children }: {
  transport: DesktopGatewayTransport;
  children: ReactNode;
}) {
  const listeners = useRef(new Set<PreviewListener>());
  const emit = useCallback<PreviewListener>(event => listeners.current.forEach(handle => handle(event)), []);
  const { rpc, onEvent, state, epoch } = useGateway(data => {
    const frame = readLiveFramePacket(data);
    if (!frame || frame.type !== LIVE_FRAME_PACKET_TYPE.watcherFrame) return;
    void rpc("browser:frame-ack", { channelId: frame.channelId, sequence: frame.sequence }).catch(() => {});
    emit({ type: "browser:frame", sessionId: PRIMARY_DESKTOP_LIVE_ID, sessionDesktop: true,
      sequence: frame.sequence, data: frame.payload.slice().buffer, mime: "image/jpeg", timestamp: Date.now() });
  }, async () => "", () => {}, () => openDesktopGatewaySocket(transport, "desktop-preview"));
  useEffect(() => {
    const unsubscribers = ["browser:session", "browser:state", "browser:closed", "browser:desktop-activity"]
      .map(type => onEvent(type, emit));
    return () => unsubscribers.forEach(off => off());
  }, [onEvent, emit]);
  useEffect(() => { emit({ type: "browser:connection", connected: state.connected, epoch }); }, [emit, state.connected, epoch]);
  const api = useMemo<BrowserLiveApi>(() => ({
    request<T>(method: WebBrowserMethod, payload?: Record<string, unknown>) {
      if (!previewMethods.has(method)) return Promise.reject(new Error("会话桌面仅支持观看"));
      return rpc<T>(method, method === "browser:desktop-watch" ? { ...payload, frameAck: true } : payload);
    },
    onEvent(listener) {
      listeners.current.add(listener);
      return () => { listeners.current.delete(listener); };
    },
  }), [rpc]);

  return <DesktopSessionPreviewContext.Provider value={api}>{children}</DesktopSessionPreviewContext.Provider>;
}
