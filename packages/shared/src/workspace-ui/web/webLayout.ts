import { useEffect, useState, useSyncExternalStore } from "react";
import { isWideWebWorkspace } from "../../browser/workspace-window";
import { PHONE_VIEWPORT } from "./mobileSessionReload";

/**
 * Shared responsive-layout helpers for the desktop renderer presentation.
 *
 * Only active when the renderer is mounted by the web shell
 * (packages/webapp sets `document.body.dataset.webShell` before importing
 * App). The Electron desktop app never sets the flag, so every consumer
 * of these helpers is a no-op there.
 */
export function isWebShell(): boolean {
  return isWideWebWorkspace() || typeof document !== "undefined" && document.body.dataset.webShell === "1";
}

export function hasDesktopWorkspaceLayout(): boolean {
  return !isWebShell() || isWideWebWorkspace();
}

/**
 * True for any normal browser, including standalone renderer previews that
 * were not mounted by packages/webapp. Electron keeps the desktop controls.
 */
export function isBrowserRuntime(): boolean {
  if (typeof navigator === "undefined") return false;
  return isWebShell() || !/Electron\//i.test(navigator.userAgent);
}

function observePhoneViewport(update: () => void): () => void {
  const viewport = window.matchMedia(PHONE_VIEWPORT);
  viewport.addEventListener("change", update);
  return () => viewport.removeEventListener("change", update);
}

export function usePhoneViewport(): boolean {
  return useSyncExternalStore(observePhoneViewport,
    () => document.body.dataset.nativeApp === "1" || window.matchMedia(PHONE_VIEWPORT).matches,
    () => false);
}

/** Track a narrow (phone-width) viewport. */
export function useNarrowViewport(breakpoint = 900, enabled = true): boolean {
  const [narrow, setNarrow] = useState(
    () => enabled && typeof window !== "undefined" && window.innerWidth < breakpoint,
  );
  useEffect(() => {
    if (!enabled) return;
    const query = window.matchMedia(`(max-width: ${breakpoint - 1}px)`);
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    setNarrow(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [breakpoint, enabled]);
  return enabled && narrow;
}
