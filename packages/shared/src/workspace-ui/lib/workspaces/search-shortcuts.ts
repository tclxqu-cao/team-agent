export type SearchArea = "sessions" | "messages";
export const DEFAULT_SEARCH_SHORTCUT = "Ctrl+F";
export const MESSAGE_FIND_EVENT = "agentroam:message-find";

type ShortcutKey = Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "key">;

export function searchChord(event: ShortcutKey): string | null {
  if (event.ctrlKey === event.metaKey || event.altKey || !/^[a-z0-9]$/i.test(event.key)) return null;
  return (event.ctrlKey ? "Ctrl+" : "⌘+") + (event.shiftKey ? "Shift+" : "") + event.key.toUpperCase();
}

export function matchesSearchShortcut(event: ShortcutKey, shortcut: string): boolean {
  const chord = searchChord(event);
  return chord === shortcut || (shortcut === DEFAULT_SEARCH_SHORTCUT && chord === "⌘+F");
}
