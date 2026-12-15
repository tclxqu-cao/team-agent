export interface SharingReport {
  state: "shared" | "independent" | "failed" | "stopped" | "not-installed" | "unsupported";
  configured: boolean;
  autoStart: boolean;
  daemonReachable: boolean;
  message: string;
  backendEndpoint?: string;
  confirmationRequired?: boolean;
}
export interface SharingView extends SharingReport { runtimeMode: string | null }
