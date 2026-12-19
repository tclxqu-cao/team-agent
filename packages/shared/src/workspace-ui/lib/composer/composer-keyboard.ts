interface ComposerKeyEvent {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  nativeEvent: { isComposing?: boolean; keyCode?: number };
}

/** IME candidate keys belong to the input method, including Safari's 229 fallback. */
export function composerKeyAction(
  event: ComposerKeyEvent | KeyboardEvent,
  state: { pickerOpen: boolean; pickerOptions?: number; predictionVisible?: boolean; running: boolean },
): "dismiss-picker" | "accept-option" | "next-option" | "previous-option" | "dismiss-prediction" | "accept-prediction" | "abort" | "send" | null {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  if (event.defaultPrevented || native.isComposing || native.keyCode === 229) return null;
  if (event.key === "Escape") {
    if (event.repeat) return null;
    if (state.pickerOpen) return "dismiss-picker";
    if (state.predictionVisible) return "dismiss-prediction";
    return state.running ? "abort" : null;
  }
  if (!event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    if (state.pickerOptions) {
      if (event.key === "Tab" || event.key === "Enter") return "accept-option";
      if (event.key === "ArrowDown") return "next-option";
      if (event.key === "ArrowUp") return "previous-option";
    }
    if (event.key === "Tab" && !event.repeat && state.predictionVisible) return "accept-prediction";
  }
  return event.key === "Enter" && !event.shiftKey ? "send" : null;
}

/** Leave Tab navigation to other controls and to the textarea's own picker handler. */
export function canAcceptPagePrediction(textarea: HTMLTextAreaElement): boolean {
  const doc = textarea.ownerDocument;
  const focused = doc.activeElement;
  if (focused && focused !== doc.body && focused !== doc.documentElement
    && !focused.matches('.sidebar-session-button[aria-pressed="true"]')
    && !(textarea.closest(".chat-view")?.contains(focused)
      && focused.matches(".chat-messages, .web-native-send-button, .composer-prediction-actions button"))) return false;
  if (textarea.disabled || textarea.value || !textarea.getClientRects().length
    || textarea.closest('[inert], [aria-hidden="true"], .task-pane:not(.is-active)')
    || getComputedStyle(textarea).visibility !== "visible") return false;
  const overlays = doc.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="menu"]');
  return !Array.from(overlays).some(element => element.getClientRects().length > 0);
}
