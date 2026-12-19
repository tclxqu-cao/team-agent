import { WEB_SHELL_NEW_TERMINAL_HASH } from "@agent/core/browser";

export const PHONE_VIEWPORT = "(pointer: coarse) and (max-width: 768px), (pointer: coarse) and (max-height: 768px)";

/** A fresh notification/link selects its session. Only a top-level phone reload resets it. */
export function mobileSessionListUrl(host: Window, nativeApp: boolean): URL | null {
  if (nativeApp || host.parent !== host || !host.matchMedia(PHONE_VIEWPORT).matches) return null;
  const navigation = host.performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (navigation ? navigation.type !== "reload" : host.performance.navigation?.type !== 1) return null;

  const url = new URL(host.location.href);
  const query = url.searchParams;
  const view = query.get("view");
  if (view && view !== "agents" && view !== "bots") return null;
  if (url.hash === WEB_SHELL_NEW_TERMINAL_HASH || query.get("newSessionWindow") === "1") return null;
  url.pathname = "/web";
  query.delete("session");
  query.delete("agent");
  query.delete("newSession");
  query.set("view", "agents");
  return url;
}
