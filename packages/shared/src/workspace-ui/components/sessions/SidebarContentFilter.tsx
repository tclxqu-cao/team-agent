import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ListFilter } from "lucide-react";
import { useMotionPresence } from "../../../motion/presence";
import { CONTENT_FILTER_LABELS, type SidebarContentFilter } from "../../lib/sessions/unified-sidebar-groups";

interface Props {
  value: SidebarContentFilter;
  counts: Record<SidebarContentFilter, number>;
  onChange(value: SidebarContentFilter): void;
}

const OPTIONS: SidebarContentFilter[] = ["all", "bot", "group", "session"];
const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export default function SidebarContentFilter({ value, counts, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const popup = useMotionPresence(open);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useBrowserLayoutEffect(() => {
    if (!open) return;
    const reposition = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor || !panel.current) return;
      const { offsetWidth: width, offsetHeight: height } = panel.current;
      setPosition({
        top: Math.max(8, Math.min(anchor.bottom + 6, window.innerHeight - height - 8)),
        left: Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)),
      });
    };
    reposition();
    panel.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    const buttons = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? (index + 1) % buttons.length
      : event.key === "ArrowUp" ? (index + buttons.length - 1) % buttons.length : null;
    if (next === null) return;
    event.preventDefault();
    buttons[next]?.focus();
  };

  return <>
    <button ref={trigger} type="button" className={`sidebar-content-filter-trigger${value !== "all" ? " is-active" : ""}`}
      aria-label="筛选内容类型" title={`内容筛选 · 当前：${CONTENT_FILTER_LABELS[value]}`}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(current => !current)}>
      <ListFilter size={14} aria-hidden="true" />
      <span className="sidebar-content-filter-label">{CONTENT_FILTER_LABELS[value]}</span>
      <ChevronDown size={11} aria-hidden="true" />
    </button>
    {popup.mounted && createPortal(<div {...popup.props} ref={panel} id={menuId} role="menu" aria-label="筛选内容类型"
      className="sidebar-layout-menu sidebar-content-filter-menu" style={{ position: "fixed", ...position }} onKeyDown={handleKeyDown}
      onBlur={event => {
        const next = event.relatedTarget;
        if (next && !event.currentTarget.contains(next) && !trigger.current?.contains(next)) setOpen(false);
      }}>
      <div className="sidebar-layout-menu-title" aria-hidden="true">内容类型</div>
      {OPTIONS.map(option => <button key={option} type="button" role="menuitemradio"
        aria-checked={value === option} aria-label={CONTENT_FILTER_LABELS[option]}
        className="sidebar-content-filter-option" onClick={() => {
          setOpen(false);
          onChange(option);
          requestAnimationFrame(() => trigger.current?.focus());
        }}>
        <span className="sidebar-content-filter-option-label">{CONTENT_FILTER_LABELS[option]}</span>
        <small>{counts[option]}</small>
        {value === option ? <Check size={14} aria-hidden="true" /> : null}
      </button>)}
    </div>, document.body)}
  </>;
}
