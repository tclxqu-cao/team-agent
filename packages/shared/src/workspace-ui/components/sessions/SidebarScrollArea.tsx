import { forwardRef, useEffect, useRef, type ComponentPropsWithoutRef } from "react";

const SCROLLBAR_HIDE_DELAY_MS = 700;

const SidebarScrollArea = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<"div">>(function SidebarScrollArea(
  { className, onScroll, ...props }, ref,
) {
  const hideTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  return <div {...props} ref={ref} className={className ? `app-sidebar-scroll ${className}` : "app-sidebar-scroll"}
    onScroll={event => {
      const area = event.currentTarget;
      area.dataset.scrolling = "";
      window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => { delete area.dataset.scrolling; }, SCROLLBAR_HIDE_DELAY_MS);
      onScroll?.(event);
    }} />;
});

export default SidebarScrollArea;
