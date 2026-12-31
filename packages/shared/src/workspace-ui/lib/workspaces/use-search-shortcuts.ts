import { useEffect, useRef } from "react";
import { useUIStore } from "../../stores/uiStore";
import { matchesSearchShortcut, MESSAGE_FIND_EVENT } from "./search-shortcuts";

const sessionInputs = '.all-sessions-search input, input[aria-label="搜索所有会话"]';

function searchScope(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  if (target.matches(sessionInputs)) return target;
  if (target.closest('dialog, [aria-modal="true"], .xterm, .monaco-editor, .cm-editor')) return null;
  if (target.closest("input, textarea, [contenteditable=true]") &&
      !target.closest(".composer-text-input, .message-find")) return null;
  return target.closest("#workspace-sidebar, .chat-messages-frame, .composer-text-input")?.closest(
    "#workspace-sidebar, .chat-view",
  ) ?? null;
}

export function useSearchShortcuts(openSessions: () => void) {
  const open = useRef(openSessions);
  open.current = openSessions;
  useEffect(() => {
    // Clicking plain message text usually leaves the next key event targeted at body.
    let scope: Element | null = null;
    const remember = (event: Event) => { scope = searchScope(event.target); };
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
      const root = scope?.isConnected ? scope : searchScope(event.target) ??
        (event.target === document.body ? searchScope(document.querySelector("#workspace-sidebar:hover, .chat-messages-frame:hover")) : null);
      if (!root || root.closest('[inert], [aria-hidden="true"]') || !root.getClientRects().length ||
          document.querySelector("dialog[open], [aria-modal=true]")) return;
      const chat = root.matches(".chat-view");
      const shortcut = useUIStore.getState().searchShortcuts[chat ? "messages" : "sessions"];
      if (!matchesSearchShortcut(event, shortcut)) return;
      event.preventDefault();
      if (event.repeat) return;
      document.dispatchEvent(new CustomEvent(MESSAGE_FIND_EVENT, { detail: chat ? root : null }));
      if (!chat) {
        const input = document.querySelector<HTMLInputElement>(sessionInputs);
        if (input) { input.focus(); input.select(); }
        else open.current();
      }
    };
    document.addEventListener("pointerdown", remember, true);
    document.addEventListener("focusin", remember, true);
    document.addEventListener("keydown", find);
    return () => {
      document.removeEventListener("pointerdown", remember, true);
      document.removeEventListener("focusin", remember, true);
      document.removeEventListener("keydown", find);
    };
  }, []);
}
