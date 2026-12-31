/**
 * DOM event fired on window when the web shell's tab-bar "远程桌面" button asks
 * the embedded renderer to open the browser-live panel. The web shell bridge
 * (packages/webapp presentation/web-shell-live.ts) translates its postMessage
 * into this event; see ChatView for the listener.
 *
 * Kept in a dependency-free module so the webapp can import the constant
 * without pulling React types into its typecheck program.
 */
export const OPEN_BROWSER_LIVE_EVENT = "agentroam:open-browser-live";

/** Open the shared settings dialog from the browser shell's permanent menu. */
export const OPEN_SETTINGS_EVENT = "agentroam:open-settings";
export const CLOSE_SETTINGS_EVENT = "agentroam:close-settings";

/** Open the current computer in the same tab strip as the conversation. */
export const OPEN_REMOTE_DESKTOP_TAB_EVENT = "agentroam:open-remote-desktop-tab";

/** Open the browser shell's file manager from the embedded conversation. */
export const OPEN_FILE_MANAGER_EVENT = "agentroam:open-file-manager";

export const WEB_SETTINGS_PANE_EVENT = "agentroam:web-settings-pane";
export const embeddedWebSettings = ["computers", "codex-check", "install", "update"] as const;
export type EmbeddedWebSetting = typeof embeddedWebSettings[number];

export function isEmbeddedWebSetting(value: unknown): value is EmbeddedWebSetting {
  return typeof value === "string" && embeddedWebSettings.some(key => key === value);
}

export const WEB_SETTINGS_ACTION_EVENT = "agentroam:web-settings-action";

/** Ask the outer web shell to hide its tab bar while a phone settings dialog fills an embedded frame. */
export const SETTINGS_FULLSCREEN_EVENT = "agentroam:settings-fullscreen";

export function readSettingsFullscreen(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  origin: string,
): { fullscreen: boolean; source: MessageEventSource } | null {
  if (event.origin !== origin || !event.source) return null;
  const data = event.data as { type?: unknown; fullscreen?: unknown } | null | undefined;
  if (data?.type !== SETTINGS_FULLSCREEN_EVENT || typeof data.fullscreen !== "boolean") return null;
  return { fullscreen: data.fullscreen, source: event.source };
}
