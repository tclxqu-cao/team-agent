import type { MobilePairingInvitation } from "../../main/pairing/mobile-pairing";
import type { RuntimeBootstrapStatus } from "../../main/runtime/runtime-bootstrap";
import type { DesktopLiveCliStatus } from "../../main/live-view/desktop-live-cli-proxy";
import type { PairingRoute, TunnelStatus } from "@agent/shared/contracts/tunnel-status";
import type { UpdateNoticeApi } from "@agent/shared/workspace-ui/components/updates/UpdateNotice";

export interface LiteApi extends UpdateNoticeApi {
  refresh(route?: string): Promise<MobilePairingInvitation>;
  pairingRoutes(): Promise<PairingRoute[]>;
  progress(): Promise<RuntimeBootstrapStatus>;
  tunnelStatus(): Promise<TunnelStatus>;
  connectTunnel(): Promise<TunnelStatus>;
  authorization(action: "status" | "enable" | "recheck" | "restart" | "authorize", permission?: "screen" | "accessibility"): Promise<DesktopLiveCliStatus>;
}
declare global { interface Window { liteApi: LiteApi } }
