import { mobileSessionListUrl } from "@agent/shared/workspace-ui/web/mobileSessionReload";

function sameOriginShell(): Window {
  if (window.parent !== window) {
    try {
      if (window.parent.location.origin === window.location.origin) return window.parent;
    } catch { /* Native shells can keep their parent in another origin. */ }
  }
  return window;
}

/** Refresh the shell together with its iframe so navigation protocols stay in sync. */
export function reloadDeployedBuild(): void {
  sameOriginShell().location.reload();
}

/** Push links open /app/ directly. Older /web shells also need the main frame to handle reloads. */
export function redirectMobileSessionReload(nativeApp: boolean): boolean {
  if (nativeApp) return false;
  const shell = sameOriginShell();
  if (shell !== window) {
    const query = new URLSearchParams(window.location.search);
    if (shell.location.pathname !== "/web" || query.has("view") || query.has("workspace")) return false;
  }
  const listUrl = mobileSessionListUrl(shell, nativeApp);
  if (!listUrl || listUrl.href === shell.location.href) return false;
  shell.location.replace(listUrl.href);
  return true;
}
