import { useRef, type PointerEvent } from "react";

export function sheetDismissDistance(height: number) {
  return Math.max(48, Math.min(96, height * .28));
}

/** Touch capture is limited to the grip, leaving the grid free for sorting and scrolling. */
export function SheetGrip({ onDismiss }: { onDismiss: () => void }) {
  const drag = useRef<{ sheet: HTMLElement; id: number; start: number } | null>(null);
  function release(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    drag.current = null;
    const { sheet, start } = current;
    delete sheet.dataset.dragging;
    sheet.style.removeProperty("translate");
    if (event.type === "pointerup" && event.clientY - start >= sheetDismissDistance(sheet.offsetHeight)) {
      onDismiss();
    }
  }
  return <div className="motion-sheet-grip" aria-hidden="true"
    onPointerDown={event => {
      const sheet = event.currentTarget.parentElement;
      if (!sheet || drag.current || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      sheet.dataset.dragging = "";
      drag.current = { sheet, id: event.pointerId, start: event.clientY };
    }}
    onPointerMove={event => {
      const current = drag.current;
      if (!current || current.id !== event.pointerId) return;
      current.sheet.style.translate = `0 ${Math.max(0, event.clientY - current.start)}px`;
    }}
    onPointerCancel={release} onPointerUp={release} onLostPointerCapture={release} />;
}
