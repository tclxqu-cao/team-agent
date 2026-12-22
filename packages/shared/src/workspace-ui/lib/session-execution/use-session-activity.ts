import { useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { DesktopServiceOrigin } from "../../../web-console/computers/ComputerManagementAction";
import type { SessionActivitySnapshot } from "@agent/core/browser";
import { collaborationRequest } from "../../components/collaboration/client";
import { usePageActive } from "../connection/page-activity";
import { createSessionActivityStore } from "./session-activity";
import { useSessionViewSync } from "../sessions/use-session-view-sync";

const store = createSessionActivityStore(
  () => collaborationRequest<SessionActivitySnapshot>({ action: "sessionActivity" }, { signal: AbortSignal.timeout?.(8_000) }),
  listener => typeof window !== "undefined" && window.agentApi?.onEvent ? window.agentApi.onEvent(listener) : () => {},
);

// SessionCompletionTracker already owns the Web poll. A badge must never start another one.
const observeConnection = (notify: () => void) => store.subscribe(notify, false);
const offline = () => false;

export function useServiceConnected(): boolean {
  const desktopOrigin = useContext(DesktopServiceOrigin);
  const [shellConnected, setShellConnected] = useState<boolean>();
  useEffect(() => {
    if (window.parent === window) return;
    return window.browserLiveApi?.onEvent(event => {
      if (event.type === "browser:connection") setShellConnected(event.connected === true);
    });
  }, []);
  const webConnected = useSyncExternalStore(observeConnection, store.getConnected, offline);
  return typeof window !== "undefined" && window.sharedServiceApi ? Boolean(desktopOrigin) : shellConnected ?? webConnected;
}

export function useSessionActivity(): SessionActivitySnapshot | null {
  const active = usePageActive();
  useSessionViewSync(active);
  const subscribe = useCallback((notify: () => void) => store.subscribe(notify, active), [active]);
  return useSyncExternalStore(subscribe, store.getSnapshot, () => null);
}
