import { useLayoutEffect, type RefObject } from "react";
import { resolveVisualViewport } from "../../../../console/mobileViewport";
import { useNarrowViewport } from "../../../web/webLayout";

const desktopMinWidth = 691;

/** Keep focused fields and the header actions visible while a phone keyboard is open. */
export function useSettingsViewport(dialog: RefObject<HTMLDialogElement>, enabled = true) {
  const mobile = useNarrowViewport(desktopMinWidth, enabled);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element || !enabled) return;
    const viewport = window.visualViewport;
    let revealFrame = 0;
    const syncViewport = () => {
      const { height, top } = resolveVisualViewport(viewport, { height: window.innerHeight, width: window.innerWidth });
      element.style.setProperty("--settings-viewport-height", `${height}px`);
      element.style.setProperty("--settings-viewport-top", `${top}px`);
      cancelAnimationFrame(revealFrame);
      if (window.innerWidth < desktopMinWidth) {
        revealFrame = requestAnimationFrame(() => {
          element.querySelector(".app-settings__content :is(input, textarea, select):focus")
            ?.scrollIntoView({ block: "nearest", inline: "nearest" });
        });
      }
    };
    syncViewport();
    viewport?.addEventListener("resize", syncViewport);
    viewport?.addEventListener("scroll", syncViewport);
    window.addEventListener("resize", syncViewport);
    return () => {
      cancelAnimationFrame(revealFrame);
      viewport?.removeEventListener("resize", syncViewport);
      viewport?.removeEventListener("scroll", syncViewport);
      window.removeEventListener("resize", syncViewport);
    };
  }, [dialog, enabled]);
  return mobile;
}
