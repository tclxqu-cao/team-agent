import { Quote } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import "./message-quote.css";

export function MessageQuoteButton({ onQuote }: { onQuote: () => void }) {
  return <button type="button" className="ui-icon-button ui-icon-button--small msg-action-button"
    title="引用整条消息" aria-label="引用整条消息" onClick={onQuote}>
    <Quote size={13} strokeWidth={1.8} aria-hidden="true" />
  </button>;
}

function selectedQuote(root: HTMLElement) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  if (!root.contains(node)) return null;
  const element = node instanceof Element ? node : node.parentElement;
  if (!element?.closest("[data-quote-text]") || element.closest("button, input, textarea, [contenteditable=true]")) return null;
  const text = selection.toString();
  if (!text.trim()) return null;

  const viewport = root.getBoundingClientRect();
  const top = Math.max(0, viewport.top);
  const bottom = Math.min(window.innerHeight, viewport.bottom);
  const rects = Array.from(range.getClientRects()).filter(r => r.width && r.height && r.bottom > top && r.top < bottom);
  if (!rects.length) return null;
  const first = rects[0], last = rects[rects.length - 1];
  // Leave room for native selection handles and the system copy menu on touch screens.
  const below = (window.matchMedia("(pointer: coarse)").matches || first.top < top + 44) && last.bottom + 52 <= bottom;
  const anchor = below ? last : first;
  let x = Math.min(window.innerWidth - 48, Math.max(48, anchor.left + anchor.width / 2));
  let y = below ? last.bottom + 16 : Math.max(top + 4, first.top - 40);
  // On the last line the floating action can land directly on the whole-message actions.
  const actions = element.closest(".chat-message-content")
    ?.querySelector(".msg-completion-actions, .msg-actions")?.getBoundingClientRect();
  if (actions && y < actions.bottom && y + 36 > actions.top && x + 44 > actions.left && x - 44 < actions.right) {
    if (actions.right + 92 <= window.innerWidth) x = actions.right + 44;
    else if (actions.left >= 92) x = actions.left - 44;
    else y = Math.max(top + 4, first.top - 44);
  }
  return { text, x, y };
}

// One listener per visible history, independent of how many messages are mounted.
export function SelectionQuote({ history, onQuote }: {
  history: RefObject<HTMLElement>;
  onQuote: (text: string) => void;
}) {
  const [quote, setQuote] = useState<ReturnType<typeof selectedQuote>>(null);
  useEffect(() => {
    const root = history.current;
    if (!root) return;
    let frame = 0;
    const dismiss = () => {
      cancelAnimationFrame(frame);
      setQuote(null);
    };
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setQuote(selectedQuote(root)));
    };
    const reposition = () => {
      if (!document.getSelection()?.isCollapsed) update();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("keydown", onKey);
    root.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("keydown", onKey);
      root.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [history]);

  if (!quote) return null;
  return createPortal(<button type="button" className="message-selection-quote" aria-label="引用选中文字"
    style={{ left: quote.x, top: quote.y }}
    onPointerDown={event => event.preventDefault()}
    onClick={() => {
      setQuote(null);
      document.getSelection()?.removeAllRanges();
      onQuote(quote.text);
    }}>
    <Quote size={14} aria-hidden="true" />引用
  </button>, document.body);
}
