import type { GatewaySocket } from "../../../console/useGateway";
import type { ServiceSocketMode } from "../../../contracts/desktop-connection";
import type { SharedServiceApi } from "./shared-service";

export type DesktopGatewayTransport = NonNullable<SharedServiceApi["terminalSocket"]>;

export function openDesktopGatewaySocket(transport: DesktopGatewayTransport, mode?: ServiceSocketMode, onOpenError?: (error: unknown) => void): GatewaySocket {
  const id = crypto.randomUUID();
  let readyState: number = WebSocket.CONNECTING;
  const finish = (code: number) => {
    if (readyState === WebSocket.CLOSED) return;
    readyState = WebSocket.CLOSED;
    unsubscribe();
    void transport.close(id).catch(() => {});
    socket.onclose?.(new CloseEvent("close", { code }));
  };
  const socket: GatewaySocket = {
    get readyState() { return readyState; },
    binaryType: "arraybuffer",
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send: data => { if (readyState === WebSocket.OPEN) void transport.send(id, data).catch(() => {}); },
    close: () => finish(1000),
  };
  const unsubscribe = transport.onFrame(frame => {
    if (frame.id !== id) return;
    if (frame.type === "open") {
      readyState = WebSocket.OPEN;
      socket.onopen?.(new Event("open"));
    } else if (frame.type === "close") {
      finish(frame.code);
    } else if (readyState === WebSocket.OPEN) {
      const data = typeof frame.data === "string" ? frame.data : new Uint8Array(frame.data).buffer;
      socket.onmessage?.(new MessageEvent("message", { data }));
    }
  });
  void transport.open(id, mode).catch(error => {
    if (readyState === WebSocket.CLOSED) return;
    onOpenError?.(error);
    finish(4001);
  });
  return socket;
}
