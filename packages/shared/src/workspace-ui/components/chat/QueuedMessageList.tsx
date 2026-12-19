import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { useListMotion } from "../../../motion/layout";
import { GripVertical } from "lucide-react";
import type { ChatMessage } from "../../stores/agentStore";

interface Props {
  messages: ChatMessage[];
  disabled: boolean;
  onReorder: (sourceId: string, targetId: string) => Promise<void>;
  children: (message: ChatMessage) => ReactNode;
}

type Drag = { sourceId: string; pointerId: number; startY: number; targetId?: string };
const dropMargin = 20;

export function queueDropTarget(
  rows: readonly { id: string; top: number; bottom: number }[],
  y: number,
): string | undefined {
  // Allow a small overshoot when dropping at either end of a short queue.
  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last || y < first.top - dropMargin || y > last.bottom + dropMargin) return;
  return (rows.find(row => y < row.bottom) ?? last).id;
}

export default function QueuedMessageList({ messages, disabled, onReorder, children }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  useListMotion(listRef, messages.map(message => message.id).join(","), ".queued-message-row");
  const pointer = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Drag | null>(null);
  const [saving, setSaving] = useState(false);
  const canMove = !disabled && !saving && messages.length > 1;

  const move = async (sourceId: string, targetId: string) => {
    if (!canMove || sourceId === targetId) return;
    setSaving(true);
    try { await onReorder(sourceId, targetId); }
    finally { setSaving(false); }
  };

  const cancel = (event: PointerEvent<HTMLDivElement>) => {
    if (pointer.current?.pointerId !== event.pointerId) return;
    pointer.current = null;
    setPreview(null);
  };

  const targetAt = (event: PointerEvent<HTMLDivElement>, drag: Drag) => {
    if (!canMove || Math.abs(event.clientY - drag.startY) < 4) return;
    const list = event.currentTarget;
    const { left, right } = list.getBoundingClientRect();
    if (event.clientX < left - dropMargin || event.clientX > right + dropMargin) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-queued-message-id]"), row => {
      const { top, bottom } = row.getBoundingClientRect();
      return { id: row.dataset.queuedMessageId!, top, bottom };
    });
    if (rows.some(row => row.id === drag.sourceId)) return queueDropTarget(rows, event.clientY);
  };

  const from = messages.findIndex(message => message.id === preview?.sourceId);
  return <div ref={listRef} className="queued-message-list" data-tab-swipe-ignore data-sortable={canMove}
    onPointerDown={event => {
      if (!canMove || !event.isPrimary || event.button !== 0 || pointer.current) return;
      const target = event.target as Element;
      if (target.closest("button:not(.queued-message-grip), input, a")) return;
      const sourceId = target.closest<HTMLElement>("[data-queued-message-id]")?.dataset.queuedMessageId;
      if (!sourceId) return;
      event.preventDefault();
      // A running turn can consume a row mid-drag. Keep capture on the stable list.
      event.currentTarget.setPointerCapture(event.pointerId);
      pointer.current = { sourceId, pointerId: event.pointerId, startY: event.clientY };
    }}
    onPointerMove={event => {
      const drag = pointer.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const targetId = targetAt(event, drag);
      if (targetId !== drag.targetId) {
        drag.targetId = targetId;
        setPreview(targetId ? { ...drag } : null);
      }
    }}
    onPointerUp={event => {
      const drag = pointer.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const targetId = targetAt(event, drag);
      cancel(event);
      if (targetId) void move(drag.sourceId, targetId);
    }}
    onPointerCancel={cancel} onLostPointerCapture={cancel}>
    {messages.map((message, index) => (
      <div key={message.id} className={`queued-message-row${index === from ? " is-dragging" : ""}`}
        data-queued-message-id={message.id}
        data-drop-edge={from >= 0 && message.id === preview?.targetId && index !== from ? (index < from ? "top" : "bottom") : undefined}>
        <button type="button" className="queued-message-grip" aria-label="拖动调整排队顺序"
          title="拖动排序，或按上下方向键" aria-disabled={!canMove}
          onKeyDown={event => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            const target = messages[index + (event.key === "ArrowUp" ? -1 : 1)];
            if (target) void move(message.id, target.id);
          }}>
          <GripVertical size={15} strokeWidth={1.8} aria-hidden="true" />
        </button>
        {children(message)}
      </div>
    ))}
  </div>;
}
