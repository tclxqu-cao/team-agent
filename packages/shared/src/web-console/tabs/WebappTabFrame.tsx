"use client";

import { useEffect, useState, type RefObject } from "react";
import { readWebappReadyMessage } from "../shell/webappReady";
import WorkspaceTabLoading from "../../console/WorkspaceTabLoading";

/** Keep the shell responsive while a first-party iframe downloads and mounts. */
export default function WebappTabFrame({ frameRef, src, title, tab, onLoad, onSettled, pending = false, blocked = false, showLoading = true }: {
  tab: "webapp" | "bots" | "calendar";
  frameRef: RefObject<HTMLIFrameElement>;
  src: string;
  title: string;
  onLoad: () => void;
  onSettled?: () => void;
  pending?: boolean;
  blocked?: boolean;
  showLoading?: boolean;
}) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ready = (event: MessageEvent) => {
      const source = frameRef.current?.contentWindow;
      if (source && readWebappReadyMessage(event, location.origin, source)) setStatus("ready");
    };
    window.addEventListener("message", ready);
    return () => window.removeEventListener("message", ready);
  }, [frameRef]);

  useEffect(() => {
    if (status !== "loading") return;
    const timeout = window.setTimeout(() => setStatus(current => current === "loading" ? "error" : current), 30_000);
    return () => window.clearTimeout(timeout);
  }, [status, attempt]);

  useEffect(() => {
    if (status === "error" || (!pending && (blocked || status === "ready"))) onSettled?.();
  }, [blocked, onSettled, pending, status]);

  const loading = status === "loading" || (pending && status === "ready");
  return <div className="console-tab-frame" style={{ visibility: blocked ? "hidden" : undefined }} aria-busy={loading}>
    <iframe key={attempt} ref={frameRef} src={src} title={title} className="webapp-frame"
      style={{ visibility: status === "ready" && !pending && !blocked ? "visible" : "hidden" }}
      onLoad={() => {
        if (frameRef.current?.contentDocument?.documentElement.hasAttribute("data-webapp-ready")) setStatus("ready");
        onLoad();
      }}
      onError={() => setStatus("error")} />
    {showLoading && !blocked && loading && <WorkspaceTabLoading tab={tab} overlay />}
    {!blocked && status === "error" && <div className="console-tab-load-error" role="alert">
      <span>暂时无法打开{title}</span>
      <button type="button" onClick={() => { setAttempt(value => value + 1); setStatus("loading"); }}>重新加载</button>
    </div>}
  </div>;
}
