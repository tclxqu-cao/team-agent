export type * from "../contracts/agent-api";

declare global {
  interface Window {
    clientLogApi?: { report: (payload: unknown) => Promise<{ ok: boolean }> };
  }
}
