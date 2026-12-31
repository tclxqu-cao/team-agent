import { useMotionPresence } from "../../../motion/presence";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";

export default function HeaderActionMenu({ children, onClose, aboveWorkspace, label = "更多功能", icon, focusOnOpen = false, panelClassName = "",
  onPrimaryAction, panelLabel }: {
  children: ReactNode;
  onClose?: () => void;
  aboveWorkspace?: boolean;
  label?: string;
  icon?: ReactNode;
  focusOnOpen?: boolean;
  panelClassName?: string;
  onPrimaryAction?: () => void;
  panelLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const popup = useMotionPresence(open);
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight?: number }>({ top: 0, left: 0 });
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const close = useCallback(() => {
    setOpen(false);
    onClose?.();
  }, [onClose]);

  useEffect(() => { setPortal(document.body); }, []);
  useEffect(() => {
    if (!open || !popup.mounted || !focusOnOpen) return;
    panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [open, popup.mounted, focusOnOpen]);
  useLayoutEffect(() => {
    if (!open) return;
    const reposition = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor) return;
      const width = panel.current?.offsetWidth ?? 344;
      const height = panel.current?.scrollHeight ?? 0;
      const below = Math.max(0, window.innerHeight - anchor.bottom - 14);
      const above = Math.max(0, anchor.top - 14);
      const opensBelow = height <= below || below >= above;
      if (panel.current) panel.current.dataset.side = opensBelow ? "down" : "up";
      setPosition({
        top: opensBelow ? anchor.bottom + 6 : anchor.top - Math.min(height, above) - 6,
        left: Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8)),
        maxHeight: opensBelow ? below : above,
      });
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    if (panel.current) observer.observe(panel.current);
    if (trigger.current?.parentElement) observer.observe(trigger.current.parentElement);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, portal]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) close();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", keydown);
    };
  }, [open, close]);

  // Keep controls mounted: pairing and other actions own portalled dialogs.
  const content = <div {...popup.props} ref={panel} id={panelId} className={`header-action-menu-panel ${panelClassName}`.trim()} data-motion-highlight="item" data-above-workspace={aboveWorkspace ? "" : undefined} role="dialog" aria-label={panelLabel ?? label} hidden={!popup.mounted} style={{ position: "fixed", ...position }}
    onClick={event => {
      if (event.target instanceof Element && event.currentTarget.contains(event.target)
        && event.target.closest(".desktop-header-menu__item button")) close();
    }}>
    {children}
  </div>;
  return <>
    <button ref={trigger} type="button" className="ui-icon-button header-action-menu-trigger" title={onPrimaryAction && panelLabel ? `${label}（右键打开${panelLabel}）` : label}
      aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={panelId}
      onClick={() => {
        if (onPrimaryAction) { if (open) close(); onPrimaryAction(); }
        else if (open) close();
        else setOpen(true);
      }}
      onContextMenu={onPrimaryAction ? event => { event.preventDefault(); setOpen(true); } : undefined}
      onKeyDown={event => {
        if (event.key !== "ArrowDown") return;
        event.preventDefault();
        setOpen(true);
        requestAnimationFrame(() => Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []).find(button => button.getClientRects().length > 0)?.focus());
      }}>
      {icon ?? <MoreHorizontal size={20} aria-hidden="true" />}
    </button>
    {portal ? createPortal(content, portal) : content}
  </>;
}
