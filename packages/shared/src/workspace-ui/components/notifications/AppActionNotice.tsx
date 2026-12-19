import { useMotionPresence } from "../../../motion/presence";
import { useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export type AppActionNoticeType = "success" | "info" | "error";
export type AppActionNoticeValue = { message: string; type: AppActionNoticeType; durationMs?: number };

export default function AppActionNotice({
  notice,
  onDismiss,
  portalTarget,
  inline = false,
}: {
  notice: AppActionNoticeValue | null;
  onDismiss: (value: null) => void;
  portalTarget?: Element | null;
  inline?: boolean;
}) {
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => onDismiss(null), notice.durationMs ?? (notice.type === "error" ? 4000 : 2500));
    return () => window.clearTimeout(timer);
  }, [notice, onDismiss]);

  const popup = useMotionPresence(Boolean(notice), "toast");
  const previous = useRef(notice);
  useEffect(() => { if (notice || !popup.mounted) previous.current = notice; }, [notice, popup.mounted]);
  const current = notice ?? previous.current;
  if (!popup.mounted || !current) return null;
  const { message, type } = current;
  const body = (
    <div {...popup.props} className={`app-action-notice is-${type}`} data-inline={inline || undefined}>
      <span className="app-action-notice-mark" aria-hidden="true">
        {type === "success" ? "✓" : type === "info" ? "i" : "!"}
      </span>
      <span role={type === "error" ? "alert" : "status"}>{message}</span>
      <button className="ui-icon-button app-action-notice-close" type="button" aria-label="关闭提示"
        onClick={() => onDismiss(null)}><X size={14} aria-hidden="true" /></button>
    </div>
  );
  return inline ? body : createPortal(body, portalTarget ?? document.body);
}
