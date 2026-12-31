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
export type DesktopLiveSocketMode = "local-remote-desktop" | "remote-desktop";
export type ServiceSocketMode = "terminal" | "desktop-preview" | DesktopLiveSocketMode;
export type CloudDesktopCredentials =
  | { operation?: "login" | "register-password"; username: string; password: string }
  | { operation: "login-phone" | "register-phone"; phone: string; code: string };

export interface CloudDesktopPhoneCodeRequest {
  phone: string;
  purpose: "login" | "register";
}
