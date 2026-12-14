"use client";

import { useEffect, useRef, useState } from "react";
import { readWebappReadyMessage } from "./webappReady";
import { WORKSPACE_SESSION_ROUTE } from "../../../shared/src/browser/workspace-window";

export default function WideWorkspaceFrame({ onReady }: { onReady: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [source] = useState(() => {
    const url = new URL("/app/", location.origin);
    url.search = location.search;
    url.searchParams.set("workspace", "wide");
    url.hash = location.hash;
    return `${url.pathname}${url.search}${url.hash}`;
  });

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const workspace = frame.current?.contentWindow ?? null;
      if (!workspace || event.source !== workspace || event.origin !== location.origin) return;
      if (readWebappReadyMessage(event, location.origin, workspace)) onReady();
      if (event.data?.type !== WORKSPACE_SESSION_ROUTE) return;
      const { session } = event.data as { session?: unknown };
      if (session !== null && (typeof session !== "string" || !session || session.length > 400)) return;
      const url = new URL(location.href);
      if (session) {
        url.searchParams.set("session", session);
        url.searchParams.delete("view");
      } else url.searchParams.delete("session");
      if (url.href !== location.href) history.replaceState(history.state, "", url);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [onReady]);

  return <iframe ref={frame} src={source} title="AgentRoam"
    style={{ width: "100%", height: "100dvh", display: "block", border: 0 }} />;
}
