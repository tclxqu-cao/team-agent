import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export const useBrowserLayoutEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

export type Surface = "menu" | "sheet" | "dialog" | "preview" | "toast" | "collapse";
export const exitMs = { menu: 130, sheet: 180, dialog: 140, preview: 180, toast: 120, collapse: 190 } as const;

export function reducedMotion() {
  return typeof window === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** Keep only the visual surface for its exit. Listeners and focus still follow logical open. */
export function useMotionPresence(open: boolean, surface: Surface = "menu") {
  const [retained, setRetained] = useState(open);
  useEffect(() => {
    if (open) {
      setRetained(true);
    } else if (retained) {
      if (reducedMotion()) { setRetained(false); return; }
      const timer = window.setTimeout(() => setRetained(false), exitMs[surface]);
      return () => window.clearTimeout(timer);
    }
  }, [open, retained, surface]);

  const layerProps: Record<string, string | undefined> = {
    "data-leaving": !open ? "" : undefined,
    // React 18 forwards the empty string as the HTML boolean attribute.
    inert: !open ? "" : undefined,
  };
  return {
    mounted: open || retained,
    layerProps,
    props: { ...layerProps, "data-motion": surface },
  };
}

/** Only view dismissal is deferred. Confirmations and submitted actions run immediately. */
export function useDialogDismiss(ref: RefObject<HTMLDialogElement>, onClose: () => void) {
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return () => {
    const dialog = ref.current;
    if (!dialog || dialog.hasAttribute("data-leaving")) return;
    const finish = () => {
      if (dialog.open) dialog.close?.();
      onClose();
    };
    if (reducedMotion()) return finish();
    dialog.dataset.leaving = "";
    dialog.inert = true;
    timer.current = window.setTimeout(finish, exitMs.dialog);
  };
}
