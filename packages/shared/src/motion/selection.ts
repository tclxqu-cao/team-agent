import { useRef, type RefObject } from "react";
import { reducedMotion, useBrowserLayoutEffect } from "./presence";

/** Animate each conversation once after its history is ready, without remounting
 * the composer, scrolling the history, or animating incoming streaming tokens. */
export function useConversationMotion(root: RefObject<HTMLElement>, session: string, ready: boolean) {
  const shown = useRef<string | null>(null);
  useBrowserLayoutEffect(() => {
    if (!ready || !root.current || shown.current === session) return;
    shown.current = session;
    if (reducedMotion() || !root.current.animate) return;
    const animation = root.current.animate([
      { opacity: .25, translate: "0 6px" },
      { opacity: 1, translate: "0 0" },
    ], { duration: 190, easing: "cubic-bezier(.215,.61,.355,1)" });
    return () => animation.cancel();
  }, [root, session, ready]);
}
