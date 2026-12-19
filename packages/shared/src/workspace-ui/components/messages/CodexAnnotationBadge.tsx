import { useRef } from "react";
import { MessageSquareText, X } from "lucide-react";
import type { CodexAnnotation } from "../../lib/messages/codex-annotations";

export default function CodexAnnotationBadge({ index, id, item }: {
  index: number; id?: string; item?: CodexAnnotation;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = `注释 ${index}`;
  return <>
    <button type="button" className="codex-annotation" aria-haspopup="dialog"
      onClick={() => dialog.current?.showModal()}>
      <MessageSquareText size={12} aria-hidden="true" />{label}
    </button>
    <dialog ref={dialog} aria-label={label} className="codex-annotation-detail" data-tab-swipe-ignore
      onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      <div>
        <header><strong>{label}</strong>
          <button type="button" className="ui-icon-button" aria-label="关闭注释" onClick={() => dialog.current?.close()}>
            <X size={16} />
          </button>
        </header>
        {item ? <>
          <blockquote>{item.text}</blockquote>
          {item.annotation && <div>{item.annotation}</div>}
        </> : <>
          <div>已加载的会话记录中没有这条注释的原文。</div>
          {id && <small>ID　{id}</small>}
        </>}
      </div>
    </dialog>
  </>;
}
