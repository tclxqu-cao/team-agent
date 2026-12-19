import { useRef, type RefObject } from "react";
import { reducedMotion, useBrowserLayoutEffect } from "./presence";

/** Only measure small, keyed lists when their order changes. Scrolling does not change offsets. */
export function useListMotion(root: RefObject<HTMLElement>, order: string, selector: string) {
  const previous = useRef(new Map<HTMLElement, { x: number; y: number }>());
  useBrowserLayoutEffect(() => {
    const next = new Map<HTMLElement, { x: number; y: number }>();
    const animations: Animation[] = [];
    if (!reducedMotion()) {
      root.current?.querySelectorAll<HTMLElement>(selector).forEach(row => {
        if (!row.offsetWidth) return;
        const x = row.offsetLeft;
        const y = row.offsetTop;
        next.set(row, { x, y });
        const old = previous.current.get(row);
        if (!old || !row.animate || (old.x === x && old.y === y)) return;
        animations.push(row.animate([
          { translate: `${old.x - x}px ${old.y - y}px` }, { translate: "0px 0px" },
        ], { duration: 230, easing: "cubic-bezier(.215,.61,.355,1)" }));
      });
    }
    previous.current = next;
    return () => animations.forEach(animation => animation.cancel());
  }, [root, order, selector]);
}

export function useTabMotion(root: RefObject<HTMLElement>, selected: string | null) {
  const last = useRef<HTMLElement | null>(null);
  useBrowserLayoutEffect(() => {
    const tab = root.current?.querySelector<HTMLElement>('.terminal-tab.active, [role="tab"][aria-selected=true]');
    const from = last.current;
    last.current = tab ?? null;
    if (!tab || !from?.isConnected || from === tab || !from.offsetWidth || !tab.offsetWidth || reducedMotion()) return;
    tab.style.setProperty("--tab-x", (from.offsetLeft - tab.offsetLeft) + "px");
    tab.style.setProperty("--tab-y", (from.offsetTop - tab.offsetTop) + "px");
    tab.style.setProperty("--tab-scale", String(from.offsetWidth / tab.offsetWidth));
    tab.dataset.tabSlide = "";
    return () => { delete tab.dataset.tabSlide; };
  }, [root, selected]);
}
