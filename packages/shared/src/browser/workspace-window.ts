export const WORKSPACE_SESSION_ROUTE = "agentroam:workspace-session-route";
export const OPEN_WORKSPACE_DEVICES = "agentroam:open-workspace-devices";

export function openWebWorkspaceDevices(accountOrigin?: string): void {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: OPEN_WORKSPACE_DEVICES }, location.origin);
    return;
  }
  navigateWebConsole(new URL("/web?view=devices", accountOrigin ?? location.origin).href);
}

export function isWideWebWorkspace(): boolean {
  return typeof document !== "undefined" && document.body.dataset.webWorkspace === "wide";
}

/** The wide workspace and its gateway controller share a document. */
export function webWorkspaceHostWindow(): Window | null {
  if (isWideWebWorkspace()) return window;
  return window.parent === window ? null : window.parent;
}

export function navigateWebConsole(url: string): void {
  const target = isWideWebWorkspace() ? window.top ?? window : window;
  target.location.assign(url);
}
