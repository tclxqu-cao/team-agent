"use client";

import { useEffect, useState, type RefObject } from "react";
import { readWebappReadyMessage } from "../shell/webappReady";

export function TabLoading({ title }: { title: string }) {
  return <div className="console-tab-loading" role="status">
    <span className="terminal-boot-spinner" aria-hidden="true" />
    <span>正在打开{title}</span>
  </div>;
}

/** Keep the shell responsive while a first-party iframe downloads and mounts. */
export default function WebappTabFrame({ frameRef, src, title, onLoad, pending = false, blocked = false }: {
  frameRef: RefObject<HTMLIFrameElement>;
  src: string;
  title: string;
  onLoad: () => void;
  pending?: boolean;
  blocked?: boolean;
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

  const loading = status === "loading" || (pending && status === "ready");
  return <div className="console-tab-frame" style={{ visibility: blocked ? "hidden" : undefined }} aria-busy={loading}>
    <iframe key={attempt} ref={frameRef} src={src} title={title} className="webapp-frame"
      style={{ visibility: status === "ready" && !pending && !blocked ? "visible" : "hidden" }}
      onLoad={() => {
        if (frameRef.current?.contentDocument?.documentElement.hasAttribute("data-webapp-ready")) setStatus("ready");
        onLoad();
      }}
      onError={() => setStatus("error")} />
    {!blocked && loading && <TabLoading title={title} />}
    {!blocked && status === "error" && <div className="console-tab-load-error" role="alert">
      <span>暂时无法打开{title}</span>
      <button type="button" onClick={() => { setAttempt(value => value + 1); setStatus("loading"); }}>重新加载</button>
    </div>}
  </div>;
}
