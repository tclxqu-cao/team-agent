export interface MobilePairingInvitation {
  svg: string;
  origin: string;
  pairingUrl: string;
  viaMesh?: boolean;
  expiresAt: number;
}

export type TerminalSocketFrame =
  | { type: "open" }
  | { type: "data"; data: string | Uint8Array }
  | { type: "close"; code: number };
export type ServiceSocketMode = "terminal" | "desktop-preview";
