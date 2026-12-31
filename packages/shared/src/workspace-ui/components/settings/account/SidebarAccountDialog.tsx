import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export default function SidebarAccountDialog({ title, children, onClose }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const previous = document.activeElement as HTMLElement | null;
    element.showModal();
    return () => {
      if (element.open) element.close();
      previous?.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(<dialog ref={ref} className="cloud-account-dialog sidebar-account-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header>
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="ui-icon-button" aria-label={`关闭${title}`} onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    {children}
  </dialog>, document.body);
}
