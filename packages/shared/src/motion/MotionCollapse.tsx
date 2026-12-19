import type { ReactNode } from "react";
import { useMotionPresence } from "./presence";
import "./collapse.css";

/** Retain cached directory children until the closing transition completes. */
export function MotionCollapse({ open, children }: { open: boolean; children: ReactNode }) {
  const popup = useMotionPresence(open, "collapse");
  if (!popup.mounted) return null;
  return <div {...popup.props} className="motion-collapse">
    <div className="motion-collapse-content">{children}</div>
  </div>;
}
