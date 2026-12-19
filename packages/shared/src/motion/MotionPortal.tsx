import { cloneElement, useRef, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useBrowserLayoutEffect, useMotionPresence, type Surface } from "./presence";

/** Keep the last committed element when closing also clears the data it displayed. */
export function MotionPortal({ children, container, surface }: {
  children: ReactElement | false | null | undefined;
  container?: Element | null;
  surface: Surface;
}) {
  const { mounted, layerProps } = useMotionPresence(Boolean(children), surface);
  const previous = useRef<ReactElement | null>(null);
  useBrowserLayoutEffect(() => {
    if (children) previous.current = children;
    else if (!mounted) previous.current = null;
  }, [children, mounted]);
  const content = children || (mounted && previous.current);
  if (!content) return null;
  return createPortal(children || cloneElement(content, layerProps), container ?? document.body);
}
