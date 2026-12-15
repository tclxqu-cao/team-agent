import { useEffect, useRef, useState, type PointerEvent } from "react";

function measure(workspace: HTMLElement, layout: HTMLElement, widthPrefix: string) {
  const style = getComputedStyle(layout);
  const maximum = Math.floor(layout.clientWidth * Number(style.getPropertyValue(`${widthPrefix}-max-share`)));
  return {
    minimum: Math.min(maximum, Number.parseFloat(style.getPropertyValue(`${widthPrefix}-min-width`))),
    maximum,
    width: Math.round(workspace.getBoundingClientRect().width),
  };
}

export default function FileWorkspaceResizeHandle({ preview }: { preview: boolean }) {
  const widthPrefix = preview ? "--file-preview" : "--file-drawer";
  const handleRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [size, setSize] = useState<ReturnType<typeof measure>>();
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const handle = handleRef.current;
    const workspace = handle?.parentElement;
    const layout = workspace?.parentElement;
    if (!workspace || !layout) return;
    const updateSize = () => setSize(measure(workspace, layout, widthPrefix));
    const observer = new ResizeObserver(updateSize);
    observer.observe(workspace);
    observer.observe(layout);
    return () => observer.disconnect();
  }, [widthPrefix]);

  const resize = (handle: HTMLDivElement, requestedWidth: number) => {
    const workspace = handle.parentElement;
    const layout = workspace?.parentElement;
    if (!workspace || !layout) return;
    const { minimum, maximum } = measure(workspace, layout, widthPrefix);
    const width = Math.round(Math.min(maximum, Math.max(minimum, requestedWidth)));
    layout.style.setProperty(`${widthPrefix}-width`, `${width}px`);
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current?.pointerId === event.pointerId) {
      resize(event.currentTarget, current.startWidth + current.startX - event.clientX);
    }
  };

  const finish = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  return <div ref={handleRef} className={`desktop-file-workspace-resizer${dragging ? " is-dragging" : ""}`}
    role="separator" tabIndex={0} aria-orientation="vertical" aria-label={preview ? "调整文件预览宽度" : "调整文件面板宽度"}
    aria-valuemin={size?.minimum} aria-valuemax={size?.maximum} aria-valuenow={size?.width}
    onPointerDown={event => {
      const workspace = event.currentTarget.parentElement;
      if (event.button !== 0 || !event.isPrimary || !workspace) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: workspace.getBoundingClientRect().width };
      setDragging(true);
    }}
    onPointerMove={move}
    onPointerUp={event => { move(event); finish(event); }}
    onPointerCancel={finish}
    onLostPointerCapture={finish}
    onKeyDown={event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const workspace = event.currentTarget.parentElement;
      if (!workspace) return;
      event.preventDefault();
      resize(event.currentTarget, workspace.getBoundingClientRect().width + (event.key === "ArrowLeft" ? 20 : -20));
    }} />;
}
