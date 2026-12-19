import { useDialogDismiss } from "../../../motion/presence";
import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { createPortal } from "react-dom";
import DesktopLiveSettings from "./DesktopLiveSettings";

export default function DesktopLiveDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const dismiss = useDialogDismiss(dialogRef, onClose);

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-label="桌面直播与远程控制"
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onClick={(event) => { if (event.target === event.currentTarget) dismiss(); }}
      className="desktop-permission-dialog"
    >
      <div className="desktop-permission-body">
        <button type="button" onClick={dismiss} aria-label="关闭桌面直播设置" className="ui-icon-button ui-icon-button--close desktop-permission-close">
          <X size={16} aria-hidden="true" />
        </button>
        <DesktopLiveSettings footerAction={<button type="button" className="ui-quiet-button" onClick={dismiss}>关闭</button>} />
      </div>
    </dialog>,
    document.body,
  );
}
