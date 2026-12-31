import { useDialogDismiss } from "../../../../motion/presence";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import DesktopLiveSettings from "./DesktopLiveSettings";

/** First-run desktop permission guidance, independent of remote-view navigation. */
export default function DesktopPermissionDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const dismiss = useDialogDismiss(dialog, onClose);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    dialog.current?.focus();
    let active = true;
    const update = (status: import("../../../../contracts/agent-api").DesktopLiveStatus) => {
      if (active) setReady(status.enabled && status.permissionScreen === "granted" && status.sessionOnline);
    };
    void window.agentApi.desktopLiveGetStatus().then(update).catch(() => undefined);
    const unsubscribe = window.agentApi.onDesktopLiveStatus(update);
    return () => { active = false; unsubscribe(); };
  }, []);
  return createPortal(
    <dialog ref={dialog} aria-label="桌面端权限引导" onCancel={event => { event.preventDefault(); dismiss(); }}
      className="desktop-permission-dialog">
      <div className="desktop-permission-body">
        <DesktopLiveSettings onboarding footerAction={
          <button type="button" className="ui-quiet-button" onClick={dismiss}>{ready ? "完成" : "稍后设置"}</button>
        } />
      </div>
    </dialog>, document.body,
  );
}
