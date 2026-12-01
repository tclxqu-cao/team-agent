import { useEffect } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export type AppActionNoticeType = "success" | "info" | "error";
export type AppActionNoticeValue = { message: string; type: AppActionNoticeType; durationMs?: number };

export default function AppActionNotice({
  notice,
  onDismiss,
}: {
  notice: AppActionNoticeValue | null;
  onDismiss: (value: null) => void;
}) {
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => onDismiss(null), notice.durationMs ?? (notice.type === "error" ? 4000 : 2500));
    return () => window.clearTimeout(timer);
  }, [notice, onDismiss]);

  if (!notice) return null;
  const { message, type } = notice;
  return createPortal(
    <div className={`app-action-notice is-${type}`}>
      <span className="app-action-notice-mark" aria-hidden="true">
        {type === "success" ? "✓" : type === "info" ? "i" : "!"}
      </span>
      <span role={type === "error" ? "alert" : "status"}>{message}</span>
      <button className="ui-icon-button app-action-notice-close" type="button" aria-label="关闭提示"
        onClick={() => onDismiss(null)}><X size={14} aria-hidden="true" /></button>
    </div>,
    document.body,
  );
}
