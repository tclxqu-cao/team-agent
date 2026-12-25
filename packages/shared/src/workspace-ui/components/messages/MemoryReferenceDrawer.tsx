import { useId, useLayoutEffect, useRef } from "react";
import { Link2, X } from "lucide-react";
import { SETTINGS_FULLSCREEN_EVENT } from "../../web/shellEvents";
import { useNarrowViewport } from "../../web/webLayout";
import "./memory-reference-drawer.css";

export default function MemoryReferenceDrawer({ reference, close }: { reference: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const mobile = useNarrowViewport(691);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);

  // Inside /web the dialog lives in the tab iframe; ask the shell to hide its tab bar on phones.
  useLayoutEffect(() => {
    const host = window.parent;
    if (!mobile || host === window) return;
    const send = (fullscreen: boolean) => {
      try {
        host.postMessage({ type: SETTINGS_FULLSCREEN_EVENT, fullscreen }, window.location.origin);
      } catch { /* Cross-origin parent: stay within this frame. */ }
    };
    const release = () => send(false);
    send(true);
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [mobile]);

  return <dialog ref={dialog} className="memory-reference-drawer" aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => {
      if (event.currentTarget !== event.target) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) close();
    }}>
    <header tabIndex={mobile ? -1 : undefined}>
      <h2 id={heading}><Link2 size={18} aria-hidden="true" />召回引用</h2>
      <button type="button" className="ui-icon-button" aria-label="关闭召回引用" onClick={close}>
        <X size={19} aria-hidden="true" />
      </button>
    </header>
    <pre>{reference}</pre>
  </dialog>;
}
