import { useCallback, useEffect, useRef, useState } from "react";
import { startWakeListener, isASRSupported, type WakeListenerHandle } from "./speech";

export function useWakeListener(wakeEnabled: boolean, wakeWord: string) {
  const [wakeTrigger, setWakeTrigger] = useState(0);
  const [wakeHeard, setWakeHeard] = useState<string | undefined>(undefined);
  const wakeHandleRef = useRef<WakeListenerHandle | null>(null);
  const wakeNativeActive = useRef(false);

  const beginWakeListening = useCallback(() => {
    if (!window.agentApi || !wakeEnabled) return;
    if (wakeNativeActive.current || wakeHandleRef.current) return;
    const startWebFallback = () => {
      if (isASRSupported() && !wakeHandleRef.current) {
        wakeHandleRef.current = startWakeListener({
          wakeWord,
          onWake: (heard) => {
            setWakeHeard(heard);
            setWakeTrigger((t) => t + 1);
            void window.agentApi?.showWindow();
          },
          onError: (msg) => console.warn("[wake]", msg),
        });
      }
    };
    // Prefer the native macOS Speech listener — it does not depend on
    // Google's speech services, which are unreachable from CN networks.
    if (typeof window.agentApi.wakeStart === "function") {
      wakeNativeActive.current = true;
      void window.agentApi
        .wakeStart(wakeWord)
        .then((res) => {
          if (!res.ok) {
            wakeNativeActive.current = false;
            startWebFallback();
          }
        })
        .catch(() => {
          wakeNativeActive.current = false;
          startWebFallback();
        });
    } else {
      startWebFallback();
    }
  }, [wakeEnabled, wakeWord]);

  // Native wake fires from the main process (main shows the window itself);
  // here we only play the wake animation.
  useEffect(() => {
    if (!window.agentApi?.onWake) return;
    return window.agentApi.onWake((heard) => {
      wakeNativeActive.current = false;
      setWakeHeard(heard);
      setWakeTrigger((t) => t + 1);
    });
  }, []);
  // Start wake listening as soon as the app loads (not only when hidden):
  // SFSpeechRecognizer needs a long warm-up before it reports anything, so
  // keeping it running while the window is visible makes the later wake
  // reliable. Matches are ignored by the main process while visible.
  useEffect(() => {
    if (!window.agentApi) return;
    beginWakeListening();
  }, [beginWakeListening]);

  // Stop only the web fallback when the window regains focus; the native
  // helper must stay alive to keep the recognizer warm.
  useEffect(() => {
    const onFocus = () => {
      wakeHandleRef.current?.stop();
      wakeHandleRef.current = null;
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Toggle off → stop listening entirely (both native and web fallback)
  useEffect(() => {
    if (wakeEnabled) return;
    wakeHandleRef.current?.stop();
    wakeHandleRef.current = null;
    wakeNativeActive.current = false;
    void window.agentApi?.wakeStop();
  }, [wakeEnabled]);

  // Wake-word edit → push the new word to the already-running native
  // listener (wake:start refreshes the match variants in the main process)
  useEffect(() => {
    if (!wakeEnabled || !window.agentApi) return;
    if (wakeNativeActive.current) void window.agentApi.wakeStart(wakeWord);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wakeWord]);

  useEffect(() => () => {
    wakeHandleRef.current?.stop();
  }, []);

  return { wakeTrigger, wakeHeard };
}
