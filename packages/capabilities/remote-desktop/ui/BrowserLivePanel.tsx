import LiveViewSelect from "./LiveViewSelect";
import RemoteClipboardPasteButton from "./input/RemoteClipboardPasteButton";
import { BrowserLiveHeaderContext } from "./browser-live-header-context";
import "./browser-live-panel.css";
import { RemoteVideoStallPolicy, PRIMARY_DESKTOP_LIVE_ID } from "@agent/remote-desktop";
import { BrowserCompoundVideo } from "./video/remote-compound-video.js";
import { BrowserRemoteCursor } from "./input/remote-cursor.js";
import { BrowserRemoteDirectInput } from "./input/remote-direct-input.js";
import { BrowserRemoteVideoPlayout } from "./video/remote-video-playout.js";
import { BrowserRemoteVideoNegotiation } from "./video/remote-video-negotiation.js";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import {
  ExternalLink,
  Hand,
  Keyboard,
  LoaderCircle,
  Lock,
  LockOpen,
  Mic,
  MicOff,
  MonitorUp,
  Maximize,
  Minimize,
  MousePointer2,
  PhoneOff,
  Power,
  RotateCcw,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { BrowserLiveApi, BrowserLiveSession } from "@agent/shared/contracts/agent-api";
import { BrowserLiveTouch } from "./browser/browser-live-touch";
import { bindLivePictureZoom, blockBrowserPageZoom, nextLivePictureZoomFromGesture } from "./browser/browser-live-zoom";
import { DesktopTouchDeck } from "./input/DesktopTouchDeck";
import { trackpadLayoutMode, type TrackpadPoint } from "./input/desktop-trackpad";
import { trackBrowserLiveViewport } from "./browser/browser-live-viewport";
import {
  formatRemoteVideoStats,
  formatRemoteVideoDecoder,
  readReceiverH264Profiles,
  readRemoteVideoPlaybackFrames,
  readRemoteVideoStats,
  type RemoteVideoStatsCursor,
  type RemoteVideoStatsSample,
} from "./video/remote-video-stats";
import {
  STATE_LABELS,
  QUALITY_LABELS,
  backendLabel,
  selectBrowserLiveSessionId,
  shouldOfferVisualTakeover,
  remoteShortcutModifier,
} from "./browser/browser-session";
import { modifierNames } from "./input/keyboard";
import { encodePcm16Base64, decodePcm16Base64, prepareVoiceAudio } from "./browser/browser-audio";
import { type RemoteEditableField, isStaleControlReply, remoteFieldContains, touchScrollDelta } from "./input/remote-editing";
export { selectBrowserLiveSessionId, shouldOfferVisualTakeover, remoteShortcutModifier } from "./browser/browser-session";
export { encodePcm16Base64, decodePcm16Base64, prepareVoiceAudio } from "./browser/browser-audio";
export { type RemoteEditableField, isStaleControlReply, remoteFieldContains, touchScrollDelta } from "./input/remote-editing";

interface BrowserFrame {
  sessionId: string;
  sequence: number;
  data: string | ArrayBuffer;
  mime: "image/jpeg";
  viewport?: BrowserLiveSession["viewport"];
  title?: string;
  url?: string;
  timestamp: number;
}

interface BrowserLivePanelProps {
  open: boolean;
  /** Render inside a workspace pane instead of a page-wide modal. */
  embedded?: boolean;
  /** A hidden shell tab retains its viewer/control and local viewport state. */
  active?: boolean;
  showPlayoutExperiment?: boolean;
  desktopOnly?: boolean;
  remoteApi?: BrowserLiveApi;
  agentSessionId?: string | null;
  sessionDesktop?: { api?: BrowserLiveApi; expanded: boolean; status: string; onExpand: () => void };
  onClose: () => void;
  onFullscreenChange?: (fullscreen: boolean) => void;
}

export default function BrowserLivePanel({ open, active = true, embedded = false, showPlayoutExperiment = false, desktopOnly = false, remoteApi, agentSessionId, sessionDesktop, onClose, onFullscreenChange }: BrowserLivePanelProps) {
  const headerControl = useContext(BrowserLiveHeaderContext);
  const api = sessionDesktop?.api ?? remoteApi ?? (typeof window === "undefined" ? undefined : window.browserLiveApi);
  const projection = sessionDesktop !== undefined;
  const primaryDesktopOnly = projection || desktopOnly;
  const projectionExpanded = sessionDesktop?.expanded === true;
  const viewingProjection = projection && open && active;
  const [projectionLocked, setProjectionLocked] = useState<boolean | null>(null);
  useEffect(() => {
    const readLockState = api?.readDesktopLockState?.bind(api);
    if (!viewingProjection || !readLockState) {
      setProjectionLocked(null);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshLockState = async () => {
      const locked = await readLockState(controller.signal).catch(() => null);
      if (!controller.signal.aborted) {
        setProjectionLocked(locked);
        timer = setTimeout(refreshLockState, 2000);
      }
    };
    void refreshLockState();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, viewingProjection]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const backdropRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const returnToChatRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open && active && projectionExpanded) returnToChatRef.current?.focus({ preventScroll: true });
  }, [open, active, projectionExpanded]);
  useLayoutEffect(() => {
    if (!open || embedded || !backdropRef.current) return;
    return trackBrowserLiveViewport(backdropRef.current, window, document.body.dataset.remoteDesktop === "1");
  }, [open, embedded, projectionExpanded]);
  const [nativeFullscreen, setFullscreen] = useState(false);
  const fullscreen = projection ? projectionExpanded : nativeFullscreen;
  useEffect(() => {
    onFullscreenChange?.(fullscreen);
  }, [fullscreen, onFullscreenChange]);
  const toggleFullscreen = async () => {
    const panel = panelRef.current;
    if (!panel) return;
    if (fullscreen) {
      if (document.fullscreenElement === panel) await document.exitFullscreen().catch(() => undefined);
      setFullscreen(false);
      return;
    }
    // iPhone Safari and embedded webviews may only support in-page fullscreen.
    setFullscreen(true);
    if (panel.requestFullscreen) await panel.requestFullscreen().catch(() => undefined);
  };
  useEffect(() => {
    if (!open) { setFullscreen(false); return; }
    if (projection && !projectionExpanded) return;
    const panel = panelRef.current;
    const syncFullscreen = () => setFullscreen(document.fullscreenElement === panel);
    const escapeFullscreen = (event: KeyboardEvent) => {
      if (event.key === "Escape" && (document.fullscreenElement === panel || panel?.classList.contains("is-fullscreen"))) {
        event.preventDefault();
        event.stopPropagation();
        if (document.fullscreenElement === panel) void document.exitFullscreen().catch(() => undefined);
        if (projection) onCloseRef.current();
        else setFullscreen(false);
      }
    };
    document.addEventListener("fullscreenchange", syncFullscreen);
    document.addEventListener("keydown", escapeFullscreen, true);
    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreen);
      document.removeEventListener("keydown", escapeFullscreen, true);
      if (panel && document.fullscreenElement === panel) void document.exitFullscreen().catch(() => undefined);
    };
  }, [open, projection, projectionExpanded]);
  const [sessions, setSessions] = useState<BrowserLiveSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingDisplayId, setPendingDisplayId] = useState<string | null>(null);
  const [videoQuality, setVideoQuality] = useState("hd");
  const [motionMode, setMotionMode] = useState<"balanced" | "motion-30" | "motion-60">("balanced");
  const [motionSupported, setMotionSupported] = useState(false);
  const [lowLatencyPlayout, setLowLatencyPlayout] = useState(false);
  const lowLatencyPlayoutRef = useRef(false);
  // Holds the quality being switched to (the helper applies it over several
  // seconds); null once the quality-state confirmation lands.
  const [pendingQuality, setPendingQuality] = useState<string | null>(null);
  const [frame, setFrame] = useState<BrowserFrame | null>(null);
  const [loading, setLoading] = useState(false);
  // Bumped by refresh() to force the watch + WebRTC effects to tear down and
  // re-establish, so a frozen picture recovers without closing the panel.
  const [viewNonce, setViewNonce] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [controlPending, setControlPending] = useState(false);
  const [systemBusy, setSystemBusy] = useState<null | "lock" | "wake" | "unlock">(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockPending, setUnlockPending] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const adaptiveZoomRef = useRef(zoom);
  adaptiveZoomRef.current = zoom;
  const [panMode, setPanMode] = useState(false);
  const [surfaceSize, setSurfaceSize] = useState({ width: 0, height: 0 });
  const surfaceHostRef = useRef<HTMLDivElement>(null);
  const [surfaceHostSize, setSurfaceHostSize] = useState({ width: 0, height: 0 });
  const viewportRef = useRef<HTMLDivElement>(null);
  const panStart = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const pointerDown = useRef(false);
  const lastPointer = useRef<TrackpadPoint>();
  const pointerHalo = useRef<HTMLSpanElement>(null);
  const haloFade = useRef<Animation>();
  // A swipe keeps routing its wheel events to the window under where the
  // gesture BEGAN, even as the finger travels across other windows.
  const touchGesturePoint = useRef<{ x: number; y: number } | null>(null);
  const touch = useRef(new BrowserLiveTouch());
  const zoomRef = useRef(zoom);
  const zoomAnchor = useRef<{ x: number; y: number; clientX: number; clientY: number } | null>(null);
  useLayoutEffect(() => {
    zoomRef.current = zoom;
    const anchor = zoomAnchor.current;
    const element = viewportRef.current;
    const image = element?.querySelector<HTMLElement>(".browser-live-image-hit-area");
    if (!anchor || !element || !image) return;
    const rect = image.getBoundingClientRect();
    element.scrollLeft += rect.left + anchor.x * rect.width - anchor.clientX;
    element.scrollTop += rect.top + anchor.y * rect.height - anchor.clientY;
    zoomAnchor.current = null;
  }, [zoom]);
  useEffect(() => {
    const element = surfaceHostRef.current;
    if (!open || !element) return;
    // A trackpad pinch is a Ctrl/Cmd+wheel. React's wheel listener is passive,
    // so only this non-passive listener can stop the browser from scaling the page.
    return bindLivePictureZoom(element, () => zoomRef.current, (next, anchor) => {
      if (next === zoomRef.current) return;
      zoomAnchor.current = anchor;
      zoomRef.current = next;
      flushSync(() => setZoom(next));
    });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    // The remote-desktop page sets its flag in a parent effect, which runs
    // after this one. Attach now when it is already set, otherwise on the next frame.
    let release: (() => void) | undefined;
    const attach = () => {
      if (release || document.body.dataset.remoteDesktop !== "1") return;
      release = blockBrowserPageZoom(document);
    };
    attach();
    const frame = requestAnimationFrame(attach);
    return () => {
      cancelAnimationFrame(frame);
      release?.();
    };
  }, [open]);
  const textInputRef = useRef<HTMLInputElement>(null);
  const [imeOn, setImeOn] = useState(false);
  const imeOnRef = useRef(false);
  const imeRequestRef = useRef(0);
  // Last tap the desktop hit-test marked as a text field (logical screen coords).
  const editableField = useRef<RemoteEditableField | null>(null);
  useEffect(() => {
    if (open) return;
    setUnlockOpen(false);
    setUnlockPassword("");
    setUnlockError(null);
  }, [open]);
  const [fieldHint, setFieldHint] = useState(false);
  // Long-press (drag / right-click) and double-tap tracking for touch.
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const touchDownAtRef = useRef(0);
  const longPressRef = useRef<"none" | "armed" | "drag">("none");
  const longPressTimer = useRef<number | null>(null);
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const [pingMs, setPingMs] = useState<number | null>(null);
  const [quickKeysOpen, setQuickKeysOpen] = useState(false);
  const [rotateLandscape, setRotateLandscape] = useState(false);
  const rotatedFullscreenRef = useRef(false);
  const [coarsePointer, setCoarsePointer] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(pointer: coarse)");
    const update = () => setCoarsePointer(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const wakeLockRef = useRef<{ release(): Promise<void> } | null>(null);
  // Real-time WebRTC video (desktop source); JPEG frames remain the fallback.
  const [webrtcState, setWebrtcState] = useState<"off" | "connecting" | "live" | "failed">("off");
  const [remoteVideoStats, setRemoteVideoStats] = useState<RemoteVideoStatsSample | null>(null);
  const remoteVideoStatsCursorRef = useRef<RemoteVideoStatsCursor | null>(null);
  const webrtcPeerRef = useRef<RTCPeerConnection | null>(null);
  const [mediaPeer, setMediaPeer] = useState<RTCPeerConnection | null>(null);
  const [playingPeer, setPlayingPeer] = useState<RTCPeerConnection | null>(null);
  const webrtcNegotiationRef = useRef<BrowserRemoteVideoNegotiation | null>(null);
  const webrtcRetryRef = useRef(0);
  const webrtcVideoRef = useRef<HTMLVideoElement>(null);
  const compoundCanvasRef = useRef<HTMLCanvasElement>(null);
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null);
  const remoteCursorRef = useRef<BrowserRemoteCursor | null>(null);
  const remoteInputRef = useRef<BrowserRemoteDirectInput | null>(null);
  const remotePlayoutRef = useRef<BrowserRemoteVideoPlayout | null>(null);
  const compoundVideoRef = useRef<BrowserCompoundVideo | null>(null);
  // Watchdog for a connected transport that stops delivering frames; on stall
  // the flowing JPEG fallback is revealed instead of a black <video> surface.
  const videoStallRef = useRef(new RemoteVideoStallPolicy());
  const videoStalledRef = useRef(false);
  const [videoStallError, setVideoStallError] = useState<string | null>(null);
  const [audioState, setAudioState] = useState<"idle" | "starting" | "live" | "failed">("idle");
  const [microphoneMuted, setMicrophoneMuted] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const microphoneMutedRef = useRef(false);
  const speakerMutedRef = useRef(false);
  const microphoneStreamRef = useRef<MediaStream | null>(null);
  const microphoneContextRef = useRef<AudioContext | null>(null);
  const microphoneSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const microphoneProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const microphoneSinkRef = useRef<GainNode | null>(null);
  const remoteAudioContextRef = useRef<AudioContext | null>(null);
  const remoteAudioGainRef = useRef<GainNode | null>(null);
  const remoteAudioNextTimeRef = useRef(0);
  const microphoneSequenceRef = useRef(0);
  const microphoneInFlightRef = useRef(0);
  const voiceStartRef = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    imeOnRef.current = imeOn;
    if (imeOn) setFieldHint(false);
  }, [imeOn]);



  const selected = useMemo(
    () => sessions.find((session) => session.id === selectedId) ?? null,
    [selectedId, sessions],
  );
  const isDesktop = selected?.backend === "desktop";
  const surfaceLabel = projection ? "会话桌面" : remoteApi ? "远程桌面" : "浏览器直播";
  const computerLabel = remoteApi ? "所选电脑" : "本机";
  const isWindowsDesktop = isDesktop && selected?.platform === "win32";
  const desktopLocked = selected?.availability === "unavailable" && selected?.capabilityErrorCode === "desktop-locked";
  const hasControl = !projection && selected?.isController === true && selected.state === "user-controlled";
  const audioCapabilities = selected?.audioCapabilities;
  const supportsFullDuplexAudio = Boolean(audioCapabilities?.fullDuplex
    && audioCapabilities.systemAudio
    && audioCapabilities.microphonePlayback
    && audioCapabilities.selfPlaybackExclusion);
  const canAdjustCapture = Boolean(selected?.online && selected.availability === "ready" && !selected.controlledByAnotherViewer);
  const showTakeoverPrompt = !projection && shouldOfferVisualTakeover(selected);
  const takeoverPending = controlPending || selected?.state === "handoff-requested";
  // Rough network latency readout while a stream is open.
  useEffect(() => {
    if (!open || !api || !selectedId || projection) { setPingMs(null); return; }
    let alive = true;
    const tick = () => {
      const t0 = performance.now();
      void api.request("browser:ping", { t: t0 }).then(() => {
        if (alive) setPingMs(Math.round(performance.now() - t0));
      }).catch(() => { if (alive) setPingMs(null); });
    };
    tick();
    const timer = window.setInterval(tick, 3000);
    return () => { alive = false; window.clearInterval(timer); setPingMs(null); };
  }, [api, open, selectedId, projection]);

  // Keep the phone screen awake while controlling (ToDesk-style).
  useEffect(() => {
    const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } };
    if (!hasControl || !nav.wakeLock) return;
    let cancelled = false;
    let lock: { release(): Promise<void> } | null = null;
    void nav.wakeLock.request("screen").then((acquired) => {
      if (cancelled) { void acquired.release(); return; }
      lock = acquired;
      wakeLockRef.current = acquired;
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      void lock?.release().catch(() => undefined);
      wakeLockRef.current = null;
    };
  }, [hasControl]);
  const viewport = frame?.viewport ?? selected?.viewport;
  const displayId = selected?.displays?.find(item => item.selected)?.id;
  useEffect(() => { lastPointer.current = undefined; }, [selectedId, displayId, hasControl]);
  const fitScale = viewport && surfaceSize.width && surfaceSize.height
    ? Math.min(surfaceSize.width / viewport.width, surfaceSize.height / viewport.height)
    : null;

  useEffect(() => {
    setZoom(1);
    setPanMode(false);
    panStart.current = null;
    touch.current.reset();
    zoomAnchor.current = null;
    editableField.current = null;
    viewportRef.current?.scrollTo(0, 0);
  }, [open, selectedId]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!open || !element) return;
    const observer = new ResizeObserver(() => {
      setSurfaceSize({ width: element.clientWidth, height: element.clientHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, isDesktop, projectionExpanded]);

  useEffect(() => {
    const element = surfaceHostRef.current;
    if (!open || !element) return;
    const observer = new ResizeObserver(() => {
      setSurfaceHostSize({ width: element.clientWidth, height: element.clientHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, isDesktop, projectionExpanded]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!open || !element || !hasControl || panMode) return;
    // React wheel listeners are passive; cancel local scrolling while controlling remotely.
    const preventLocalScroll = (event: WheelEvent) => event.preventDefault();
    element.addEventListener("wheel", preventLocalScroll, { passive: false });
    return () => element.removeEventListener("wheel", preventLocalScroll);
  }, [open, hasControl, panMode]);

  // Both a touch tap and the toolbar can focus the IME in a user gesture.
  // Hiding the tab releases local typing focus without releasing remote control.
  const toggleIme = useCallback(() => {
    imeRequestRef.current += 1;
    const input = textInputRef.current;
    if (!input) return;
    if (imeOn) {
      input.blur();
      setImeOn(false);
    } else {
      // Pan mode's cleanup must not dismiss the keyboard as it opens.
      flushSync(() => setPanMode(false));
      input.focus({ preventScroll: true });
    }
  }, [imeOn]);
  useEffect(() => {
    if (!active || !hasControl || panMode) {
      imeRequestRef.current += 1;
      textInputRef.current?.blur();
      setImeOn(false);
    }
  }, [active, hasControl, panMode, imeOn]);

  const scrollRemoteFieldIntoView = useCallback((field: RemoteEditableField | null) => {
    const viewport = frame?.viewport ?? selected?.viewport;
    const element = viewportRef.current;
    const image = element?.querySelector<HTMLElement>(".browser-live-image-hit-area");
    if (!field || !viewport || !element || !image) return;
    const rect = image.getBoundingClientRect();
    const host = element.getBoundingClientRect();
    const top = rect.top + (field.y / viewport.height) * rect.height;
    const bottom = top + (field.h / viewport.height) * rect.height;
    const pad = 16;
    if (top >= host.top + pad && bottom <= host.bottom - pad) return;
    // Park the field in the top third so the phone keyboard (which overlays
    // the bottom of the shrunken viewport) cannot cover it.
    element.scrollTop += top - (host.top + Math.max(pad, host.height * 0.3));
  }, [frame?.viewport, selected?.viewport]);
  // The keyboard animates the visual viewport over several frames; re-anchor
  // the remembered field once it (and the panel resize it causes) settles.
  useEffect(() => {
    if (!imeOn || !editableField.current) return;
    const timer = window.setTimeout(() => scrollRemoteFieldIntoView(editableField.current), 420);
    return () => window.clearTimeout(timer);
  }, [imeOn, surfaceSize.width, surfaceSize.height, scrollRemoteFieldIntoView]);

  const applyHitTest = useCallback((result: Record<string, unknown> | null, requestIme = false) => {
    // The relay wraps the helper reply as { input: … }; unwrap when present.
    const payload = result && typeof result.input === "object" && result.input !== null
      ? result.input as Record<string, unknown>
      : result;
    if (typeof payload?.editable !== "boolean") return; // backend without hit-test: keep state
    // AX hit tests are advisory: loginwindow can expose a password field as
    // a control, and replies may describe the UI before the click activated it.
    if (!payload.editable && payload.kind === "control") {
      editableField.current = null;
      return;
    }
    if (payload.editable) {
      // Use confirmed field bounds to keep the field above the soft keyboard.
      const bounds = payload.bounds as Record<string, unknown> | undefined;
      const field: RemoteEditableField | null = bounds && ["x", "y", "w", "h"].every((key) => typeof bounds[key] === "number")
        ? { x: bounds.x as number, y: bounds.y as number, w: bounds.w as number, h: bounds.h as number }
        : null;
      if (field) {
        editableField.current = field;
      }
      if (requestIme && !imeOnRef.current && !window.matchMedia("(pointer: coarse)").matches) {
        // Focus only confirmed text fields; a background tap must not flash
        // the keyboard. Cached bounds also allow focus inside the next gesture.
        textInputRef.current?.focus({ preventScroll: true });
      }
      if (imeOnRef.current) scrollRemoteFieldIntoView(field ?? editableField.current);
      else setFieldHint(true);
    } else {
      // Loginwindow and inaccessible applications can report a blank hit for
      // a real password field. An uncertain reply must not dismiss the IME.
      editableField.current = null;
    }
  }, [scrollRemoteFieldIntoView]);

  const stopVoice = useCallback((notify = true) => {
    voiceStartRef.current?.abort();
    voiceStartRef.current = null;
    const stream = microphoneStreamRef.current;
    microphoneStreamRef.current = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
    microphoneSourceRef.current?.disconnect();
    microphoneProcessorRef.current?.disconnect();
    microphoneSinkRef.current?.disconnect();
    microphoneSourceRef.current = null;
    microphoneProcessorRef.current = null;
    microphoneSinkRef.current = null;
    const microphoneContext = microphoneContextRef.current;
    microphoneContextRef.current = null;
    if (microphoneContext) void microphoneContext.close().catch(() => undefined);
    const remoteContext = remoteAudioContextRef.current;
    remoteAudioContextRef.current = null;
    remoteAudioGainRef.current?.disconnect();
    remoteAudioGainRef.current = null;
    remoteAudioNextTimeRef.current = 0;
    microphoneInFlightRef.current = 0;
    if (remoteContext) void remoteContext.close().catch(() => undefined);
    microphoneMutedRef.current = false;
    speakerMutedRef.current = false;
    setMicrophoneMuted(false);
    setSpeakerMuted(false);
    setAudioState("idle");
    if (notify && api && selectedId) {
      void api.request("browser:webrtc", { sessionId: selectedId, data: { kind: "audio-stop" } }).catch(() => undefined);
    }
  }, [api, selectedId]);

  const playRemotePcm = useCallback((data: Record<string, unknown>) => {
    if (speakerMutedRef.current || typeof data.data !== "string") return;
    const context = remoteAudioContextRef.current;
    const sampleRate = Number(data.sampleRate);
    const channels = Number(data.channels);
    if (!context || !Number.isSafeInteger(sampleRate) || !Number.isSafeInteger(channels) || channels < 1 || channels > 2) return;
    const decoded = decodePcm16Base64(data.data, channels);
    if (!decoded[0]?.length) return;
    const buffer = context.createBuffer(channels, decoded[0].length, sampleRate);
    for (let channel = 0; channel < channels; channel += 1) buffer.copyToChannel(decoded[channel], channel);
    const source = context.createBufferSource();
    source.buffer = buffer;
    const gain = remoteAudioGainRef.current;
    if (!gain) return;
    source.connect(gain);
    const now = context.currentTime;
    const startAt = Math.max(now + 0.02, remoteAudioNextTimeRef.current);
    // Drop accumulated latency after a suspension or network stall.
    remoteAudioNextTimeRef.current = startAt - now > 0.35 ? now + 0.02 : startAt;
    source.start(remoteAudioNextTimeRef.current);
    remoteAudioNextTimeRef.current += buffer.duration;
  }, []);

  const startVoice = useCallback(async () => {
    if (!api || !selectedId || !hasControl || !supportsFullDuplexAudio || document.visibilityState !== "visible") return;
    const start = new AbortController();
    voiceStartRef.current?.abort();
    voiceStartRef.current = start;
    setError(null);
    setAudioState("starting");
    try {
      const resources = await prepareVoiceAudio(start.signal);
      if (!resources || start.signal.aborted || document.visibilityState !== "visible") {
        resources?.dispose();
        return;
      }
      const { stream, microphoneContext, remoteContext, remoteGain, source, processor, sink } = resources;
      microphoneStreamRef.current = stream;
      microphoneContextRef.current = microphoneContext;
      microphoneSourceRef.current = source;
      microphoneProcessorRef.current = processor;
      microphoneSinkRef.current = sink;
      remoteAudioContextRef.current = remoteContext;
      remoteAudioGainRef.current = remoteGain;
      microphoneSequenceRef.current = 0;
      processor.onaudioprocess = (event) => {
        if (start.signal.aborted || microphoneMutedRef.current || !microphoneStreamRef.current || !api || !selectedId || microphoneInFlightRef.current >= 4) return;
        const samples = new Float32Array(event.inputBuffer.getChannelData(0));
        microphoneInFlightRef.current += 1;
        void api.request("browser:webrtc", {
          sessionId: selectedId,
          data: {
            kind: "audio-microphone",
            sequence: ++microphoneSequenceRef.current,
            sampleRate: microphoneContext.sampleRate,
            channels: 1,
            data: encodePcm16Base64(samples),
          },
        }).catch(() => undefined).finally(() => { microphoneInFlightRef.current = Math.max(0, microphoneInFlightRef.current - 1); });
      };
      await api.request("browser:webrtc", { sessionId: selectedId, data: { kind: "audio-start" } });
    } catch (requestError) {
      if (start.signal.aborted) return;
      stopVoice(false);
      setAudioState("failed");
      setError(requestError instanceof Error ? requestError.message : "无法开始语音");
    }
  }, [api, hasControl, selectedId, stopVoice, supportsFullDuplexAudio]);

  useEffect(() => {
    if (open && active && hasControl && supportsFullDuplexAudio) return;
    if (audioState !== "idle") stopVoice(true);
  }, [active, audioState, hasControl, open, stopVoice, supportsFullDuplexAudio]);

  useEffect(() => {
    const stopWhenHidden = () => {
      if (document.visibilityState !== "visible" && audioState !== "idle") stopVoice(true);
    };
    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => document.removeEventListener("visibilitychange", stopWhenHidden);
  }, [audioState, stopVoice]);

  useEffect(() => () => stopVoice(true), [stopVoice]);
  const fallbackWebrtcIceServers: RTCIceServer[] = useMemo(() => [{ urls: "stun:stun.l.google.com:19302" }], []);

  const answerWebrtcOffer = useCallback(async (sessionId: string, sdp: RTCSessionDescriptionInit | undefined, iceServers?: RTCIceServer[], inputStream?: string, inputVersion?: number, attemptId?: string) => {
    if (!api || !sessionId || !sdp) return;
    let negotiation: BrowserRemoteVideoNegotiation | undefined;
    try {
      // A fallback offer is a new sender transport (new ICE credentials/SSRC).
      // Discard the old peer so late state callbacks cannot kill the retry.
      setWebrtcState("connecting");
      setPlayingPeer(null);
      if (webrtcVideoRef.current) webrtcVideoRef.current.srcObject = null;
      const previousPeer = webrtcPeerRef.current;
      webrtcPeerRef.current = null;
      webrtcNegotiationRef.current?.stop();
      webrtcNegotiationRef.current = null;
      remoteCursorRef.current?.stop();
      remoteInputRef.current?.stop(); remoteInputRef.current = null;
      remotePlayoutRef.current?.stop(); remotePlayoutRef.current = null;
      compoundVideoRef.current?.stop();
      previousPeer?.close();
      const peer = new RTCPeerConnection({ iceServers: iceServers?.length ? iceServers : fallbackWebrtcIceServers });
      negotiation = new BrowserRemoteVideoNegotiation(peer, attemptId);
      webrtcNegotiationRef.current = negotiation;
      const compound = new BrowserCompoundVideo({ getVideo: () => webrtcVideoRef.current, getCanvas: () => compoundCanvasRef.current });
      compound.attach(peer);
      const cursor = new BrowserRemoteCursor({ getVideo: () => webrtcVideoRef.current, getCanvas: () => cursorCanvasRef.current });
      cursor.attach(peer); remoteCursorRef.current?.stop(); remoteCursorRef.current = cursor;
      const directInput = new BrowserRemoteDirectInput(inputStream, inputVersion === 2 ? 2 : 1, error => setError(error.message));
      directInput.setVisible(document.visibilityState !== 'hidden');
      directInput.attach(peer); remoteInputRef.current = directInput;
      remotePlayoutRef.current = new BrowserRemoteVideoPlayout(peer);
      compoundVideoRef.current = compound;
      peer.onicecandidate = (event) => {
        if (!event.candidate || webrtcPeerRef.current !== peer) return;
        void api.request("browser:webrtc", { sessionId, data: { kind: "ice", candidate: event.candidate.toJSON(), ...(attemptId ? { attemptId } : {}) } }).catch(() => undefined);
      };
      peer.ontrack = (event) => {
        if (webrtcPeerRef.current !== peer) return;
        if (event.track.kind === "video" && lowLatencyPlayoutRef.current && document.visibilityState !== "hidden") {
          remotePlayoutRef.current?.setLowLatency(true);
        }
        const video = webrtcVideoRef.current;
        if (video && event.streams[0]) {
          video.srcObject = event.streams[0];
          void video.play().catch(() => undefined);
        }
      };
      peer.onconnectionstatechange = () => {
        if (webrtcPeerRef.current !== peer) return;
        const state = peer.connectionState;
        if (state === "connected") setWebrtcState("live");
        else if (state === "failed" || state === "disconnected" || state === "closed") setWebrtcState("failed");
      };
      webrtcPeerRef.current = peer;
      setMediaPeer(peer);
      const answer = await negotiation.answer(sdp);
      if (!answer || webrtcNegotiationRef.current !== negotiation) return;
      await api.request("browser:webrtc", { sessionId, data: { kind: "answer", sdp: answer.toJSON(), ...(attemptId ? { attemptId } : {}) } });
    } catch (error) {
      if (negotiation ? webrtcNegotiationRef.current !== negotiation : webrtcNegotiationRef.current !== null) return;
      void api.request("browser:webrtc", { sessionId, data: { kind: "viewer-trace", event: "negotiation-failed", attemptId,
        error: error instanceof Error ? error.message.slice(0, 300) : "WebRTC negotiation failed" } }).catch(() => undefined);
      setWebrtcState("failed");
    }
  }, [api, fallbackWebrtcIceServers]);

  const handleWebrtcSignal = useCallback((sessionId: string, data: Record<string, unknown> | undefined) => {
    if (!data) return;
    if (data.kind === "quality-state" && ["smooth", "hd", "original"].includes(String(data.quality))) {
      setVideoQuality(String(data.quality)); setPendingQuality(null);
      if (typeof data.error === "string") setError(data.error);
      return;
    }
    if (data.kind === "audio-system") {
      playRemotePcm(data);
      return;
    }
    if (data.kind === "audio-state") {
      const state = String(data.state);
      if (["idle", "starting", "live", "failed"].includes(state)) setAudioState(state as "idle" | "starting" | "live" | "failed");
      if (typeof data.error === "string") {
        setError(data.error);
        stopVoice(false);
        setAudioState("failed");
      }
      return;
    }
    if (data.kind === "offer") {
      if (typeof data.warning === "string") setError(data.warning);
      void answerWebrtcOffer(
        sessionId,
        data.sdp as RTCSessionDescriptionInit | undefined,
        Array.isArray(data.iceServers) ? data.iceServers as RTCIceServer[] : undefined,
        typeof data.inputStream === 'string' ? data.inputStream : undefined,
        typeof data.inputVersion === 'number' ? data.inputVersion : undefined,
        typeof data.attemptId === 'string' ? data.attemptId : undefined,
      );
      return;
    }
    if (data.kind === "ice") {
      const candidate = data.candidate as RTCIceCandidateInit | null | undefined;
      const negotiation = webrtcNegotiationRef.current;
      if (negotiation && candidate) void negotiation.addIceCandidate(candidate, data.attemptId).catch(() => undefined);
      return;
    }
    if (data.kind === "state") {
      if (data.attemptId !== undefined && webrtcNegotiationRef.current && !webrtcNegotiationRef.current.accepts(data.attemptId)) return;
      const state = String(data.state);
      if (state === "connected") {
        setWebrtcState("live");
        setMotionSupported(data.maxFrameRate === 60);
        if (data.maxFrameRate !== 60) setMotionMode("balanced");
      }
      else if (state === "failed" || state === "disconnected" || state === "closed") setWebrtcState("failed");
    }
  }, [answerWebrtcOffer, playRemotePcm, stopVoice]);

  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [previewSize, setPreviewSize] = useState("");
  useEffect(() => {
    if (!frame) { setFrameSrc(null); setPreviewSize(""); return; }
    const next = typeof frame.data === "string"
      ? `data:${frame.mime};base64,${frame.data}`
      : URL.createObjectURL(new Blob([frame.data], { type: frame.mime }));
    let cancelled = false;
    let committed = false;
    const image = new Image();
    image.src = next;
    // Keep the currently decoded frame visible until its replacement is ready.
    // Assigning each incoming blob immediately can expose the black background
    // while the browser asynchronously decodes it.
    void image.decode().then(() => {
      if (cancelled) return;
      committed = true;
      setFrameSrc(next);
      setPreviewSize(image.naturalWidth ? image.naturalWidth + "×" + image.naturalHeight : "");
    }).catch(() => { /* Keep the last good frame if a frame cannot decode. */ });
    return () => {
      cancelled = true;
      if (!committed && next.startsWith("blob:")) URL.revokeObjectURL(next);
    };
  }, [frame]);
  useEffect(() => () => {
    if (frameSrc?.startsWith("blob:")) URL.revokeObjectURL(frameSrc);
  }, [frameSrc]);

  const mergeSession = useCallback((session: BrowserLiveSession) => {
    if (primaryDesktopOnly && (session.id !== PRIMARY_DESKTOP_LIVE_ID || session.backend !== "desktop")) return;
    setSessions((current) => {
      const index = current.findIndex((item) => item.id === session.id);
      if (index >= 0 && isStaleControlReply(current[index], session)) return current;
      if (index < 0) return [session, ...current];
      const next = [...current];
      next[index] = session;
      return next.sort((left, right) => right.updatedAt - left.updatedAt);
    });
    setSelectedId((current) => projection ? session.id : selectBrowserLiveSessionId(current, [session], agentSessionId ?? undefined));
    setControlPending(false);
  }, [agentSessionId, primaryDesktopOnly, projection]);

  const refresh = useCallback(async () => {
    if (!api || !open) return;
    setLoading(true);
    setError(null);
    try {
      const result = await api.request<{ sessions: BrowserLiveSession[] }>("browser:list");
      const available = primaryDesktopOnly ? result.sessions.filter((session) => session.id === PRIMARY_DESKTOP_LIVE_ID && session.backend === "desktop") : result.sessions;
      setSessions(available);
      setSelectedId((current) => {
        const validCurrent = current && available.some((session) => session.id === current)
          ? current
          : null;
        return projection ? available[0]?.id ?? null : selectBrowserLiveSessionId(validCurrent, available, agentSessionId ?? undefined);
      });
      // Refresh means the PICTURE, not just the list: re-deliver the latest
      // JPEG frame (same-session watch keeps the controller role) and
      // renegotiate the real-time video stream.
      if (selectedId && !projection) {
        await api.request<{ session: BrowserLiveSession }>("browser:watch", { sessionId: selectedId })
          .then((watched) => mergeSession(watched.session))
          .catch(() => undefined);
      }
      setViewNonce((nonce) => nonce + 1);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "无法读取浏览器会话");
    } finally {
      setLoading(false);
    }
  }, [agentSessionId, api, mergeSession, open, selectedId, primaryDesktopOnly, projection]);

  useEffect(() => {
    if (!open || !api) return;
    void refresh();
    return api.onEvent((event) => {
      if (event.type === "browser:connection") {
        remoteCursorRef.current?.stop();
        remoteInputRef.current?.stop(); remoteInputRef.current = null;
        remotePlayoutRef.current?.stop(); remotePlayoutRef.current = null;
        compoundVideoRef.current?.stop();
        webrtcPeerRef.current?.close();
        webrtcPeerRef.current = null;
        webrtcNegotiationRef.current?.stop(); webrtcNegotiationRef.current = null;
        setWebrtcState("off");
        setMediaPeer(null);
        setPlayingPeer(null);
        setControlPending(false);
        setSessions([]);
        setFrame(null);
        if (event.connected === true) void refresh();
        else setError("远程连接已断开，正在重新连接");
        return;
      }
      if (event.type === "browser:frame") {
        if ((event.sessionDesktop === true) !== projection || (projection && !viewingProjection)) return;
        const nextFrame = event as unknown as BrowserFrame & { type: string };
        if (nextFrame.sessionId === selectedId) setFrame(nextFrame);
        return;
      }
      if (event.type === "browser:webrtc") {
        if (projection) return;
        const data = (event as unknown as { data?: Record<string, unknown> }).data;
        if (selectedId && event.sessionId === selectedId) handleWebrtcSignal(selectedId, data);
        return;
      }
      if (event.session && typeof event.session === "object") {
        mergeSession(event.session as BrowserLiveSession);
      }
      if (event.type === "browser:closed") {
        const closed = event.session as BrowserLiveSession | undefined;
        if (closed) {
          setSessions((current) => current.filter((session) => session.id !== closed.id));
          if (closed.id === selectedId) {
            setFrame(null);
            setSelectedId(null);
          }
        }
      }
    });
  }, [api, handleWebrtcSignal, mergeSession, open, refresh, selectedId, projection, viewingProjection]);

  useEffect(() => {
    if (!open || !api || !selectedId || projection) return;
    setFrame(null);
    setError(null);
    videoStalledRef.current = false;
    setVideoStallError(null);
    void api.request<{ session: BrowserLiveSession }>("browser:watch", { sessionId: selectedId })
      .then((result) => mergeSession(result.session))
      .catch((requestError) => setError(requestError instanceof Error ? requestError.message : "无法观看浏览器"));
    return () => { void api.request("browser:unwatch").catch(() => undefined); };
  }, [api, mergeSession, open, selectedId, projection]);

  useEffect(() => {
    if (!viewingProjection || !api || !selectedId) return;
    let current = true;
    void api.request<{ session: BrowserLiveSession }>("browser:desktop-watch", {
      sessionId: selectedId,
      expanded: projectionExpanded,
    }).then(({ session }) => {
      if (current) { mergeSession(session); setError(null); }
    }).catch((requestError) => {
      if (current) setError(requestError instanceof Error ? requestError.message : "无法观看桌面");
    });
    return () => { current = false; };
  }, [viewingProjection, api, selectedId, projectionExpanded, viewNonce, mergeSession]);

  useEffect(() => {
    if (!viewingProjection || !api || !selectedId) return;
    return () => { void api.request("browser:desktop-unwatch").catch(() => undefined); };
  }, [viewingProjection, api, selectedId]);

  useEffect(() => {
    if (projection && !viewingProjection) setFrame(null);
  }, [projection, viewingProjection]);

  // Real-time WebRTC video runs while this viewer controls the desktop source;
  // JPEG delivery resumes whenever video playback fails or control ends.
  useEffect(() => {
    if (!open || !api || !hasControl || !isDesktop || !selectedId) {
      videoStalledRef.current = false;
      setVideoStallError(null);
      webrtcRetryRef.current = 0;
      setMediaPeer(null);
      setPlayingPeer(null);
      remoteCursorRef.current?.stop();
      remoteInputRef.current?.stop(); remoteInputRef.current = null;
      remotePlayoutRef.current?.stop(); remotePlayoutRef.current = null;
      compoundVideoRef.current?.stop();
      webrtcPeerRef.current?.close();
      webrtcPeerRef.current = null;
      webrtcNegotiationRef.current?.stop(); webrtcNegotiationRef.current = null;
      if (webrtcVideoRef.current) webrtcVideoRef.current.srcObject = null;
      remoteVideoStatsCursorRef.current = null;
      setRemoteVideoStats(null);
      setWebrtcState("off");
      return;
    }
    remoteCursorRef.current?.stop();
    remoteInputRef.current?.stop(); remoteInputRef.current = null;
    remotePlayoutRef.current?.stop(); remotePlayoutRef.current = null;
    compoundVideoRef.current?.stop();
    webrtcPeerRef.current?.close();
    webrtcPeerRef.current = null;
    webrtcNegotiationRef.current?.stop(); webrtcNegotiationRef.current = null;
    remoteVideoStatsCursorRef.current = null;
    setRemoteVideoStats(null);
    setWebrtcState("connecting");
    setMotionSupported(false);
    videoStallRef.current.begin(performance.now());
    void api.request("browser:webrtc", {
      sessionId: selectedId,
      data: { kind: "start", inputVersion: 2, receiverProfiles: readReceiverH264Profiles(),
        ...(motionMode !== "balanced" ? { motionMode } : {}),
        ...(BrowserCompoundVideo.supported() ? { compoundVersion: 1 } : {}) },
    }).catch(() => setWebrtcState("failed"));
    return () => {
      remoteCursorRef.current?.stop();
      remoteInputRef.current?.stop(); remoteInputRef.current = null;
      remotePlayoutRef.current?.stop(); remotePlayoutRef.current = null;
      compoundVideoRef.current?.stop();
      webrtcPeerRef.current?.close();
      webrtcPeerRef.current = null;
      webrtcNegotiationRef.current?.stop(); webrtcNegotiationRef.current = null;
      if (webrtcVideoRef.current) webrtcVideoRef.current.srcObject = null;
      remoteVideoStatsCursorRef.current = null;
      setRemoteVideoStats(null);
      void api.request("browser:webrtc", { sessionId: selectedId, data: { kind: "stop" } }).catch(() => undefined);
    };
  }, [api, hasControl, isDesktop, open, selectedId, viewNonce, motionMode]);

  useEffect(() => {
    if (!open || !hasControl || !isDesktop || webrtcState !== "failed" || webrtcRetryRef.current >= 2) return;
    const timer = window.setTimeout(() => {
      webrtcRetryRef.current += 1;
      setViewNonce(value => value + 1);
    }, 2000 * (webrtcRetryRef.current + 1));
    return () => window.clearTimeout(timer);
  }, [open, hasControl, isDesktop, webrtcState]);

  useEffect(() => {
    if (!api || !selectedId || webrtcState !== "live" || !mediaPeer || mediaPeer !== webrtcPeerRef.current) {
      remoteVideoStatsCursorRef.current = null;
      setRemoteVideoStats(null);
      return;
    }
    let alive = true;
    const attemptId = webrtcNegotiationRef.current?.attemptId;
    let statsPending = false;
    const video = webrtcVideoRef.current;
    const usesFrameCallback = typeof video?.requestVideoFrameCallback === "function";
    let frameCallback: number | undefined;
    let latestSample: RemoteVideoStatsSample | null = null;
    let reportedPlayback = false;
    let lastPlaybackReportAt = 0;
    let presentationDelayMs: number | undefined;
    let presentationAt = -Infinity;
    let receiverSequence = 0;
    videoStallRef.current.begin(performance.now());
    const observePlayback = (frames: number | undefined) => {
      if (!alive || mediaPeer !== webrtcPeerRef.current || document.visibilityState === "hidden") return;
      const now = performance.now();
      const progressed = videoStallRef.current.observe(frames, now);
      // Reconfirm after capture reconfiguration, even when the receiver keeps
      // the same track and this effect does not restart.
      if (progressed && (!reportedPlayback || now - lastPlaybackReportAt >= 2000)) {
        if (!reportedPlayback) setPlayingPeer(mediaPeer);
        reportedPlayback = true;
        lastPlaybackReportAt = now;
        void api.request("browser:webrtc", {
          sessionId: selectedId, data: { kind: "viewer-trace", event: "playback-ready", attemptId },
        }).catch(() => undefined);
      }
      if (progressed && videoStalledRef.current) {
        videoStalledRef.current = false;
        setVideoStallError(null);
        void api.request("browser:webrtc", {
          sessionId: selectedId,
          data: { kind: "viewer-trace", event: "stall-recovered", attemptId, ...(latestSample ? { sample: latestSample } : {}) },
        }).catch(() => undefined);
      }
    };
    if (usesFrameCallback && video) {
      const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
        observePlayback(metadata.presentedFrames);
        if (document.visibilityState !== "hidden" && Number.isFinite(metadata.expectedDisplayTime)) {
          presentationDelayMs = Math.max(0, _now - metadata.expectedDisplayTime);
          presentationAt = performance.now();
        }
        if (alive) frameCallback = video.requestVideoFrameCallback(onFrame);
      };
      frameCallback = video.requestVideoFrameCallback(onFrame);
    }
    const onVisibilityChange = () => {
      // Background tabs may suspend decoding and timers. Start a fresh grace
      // window on return instead of treating the suspension as a media stall.
      remoteVideoStatsCursorRef.current = null;
      presentationDelayMs = undefined; presentationAt = -Infinity;
      remoteInputRef.current?.setVisible(document.visibilityState !== 'hidden');
      if (document.visibilityState === 'hidden') remotePlayoutRef.current?.stop();
      if (document.visibilityState !== "hidden") videoStallRef.current.resume(performance.now());
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    const tick = async () => {
      const peer = mediaPeer;
      if (peer !== webrtcPeerRef.current || statsPending) return;
      statsPending = true;
      try {
        const report = await peer.getStats().catch(() => null);
        if (!alive || peer !== webrtcPeerRef.current) return;
        const now = performance.now();
        const result = report && readRemoteVideoStats(
          report as unknown as Iterable<Record<string, unknown>>,
          remoteVideoStatsCursorRef.current, Date.now(), {
            visible: document.visibilityState !== "hidden",
            ...(now - presentationAt <= 2000 ? { presentationDelayMs } : {}),
            viewport: { width: viewportRef.current?.clientWidth ?? 0, height: viewportRef.current?.clientHeight ?? 0,
              pixelRatio: Math.min(4, Math.max(1, window.devicePixelRatio || 1)), zoom: Math.min(4, Math.max(1, adaptiveZoomRef.current)) },
          },
        );
        if (result) {
          if (result.sample.receiver) result.sample.receiver.sequence = ++receiverSequence;
          const control = remotePlayoutRef.current?.apply(result.sample, now);
          if (control && result.sample.receiver) Object.assign(result.sample.receiver, control);
          remoteVideoStatsCursorRef.current = result.cursor;
          latestSample = result.sample;
          setRemoteVideoStats(result.sample);
          void api.request("browser:webrtc", {
            sessionId: selectedId,
            data: { kind: "stats", ...result.sample, attemptId },
          }).catch(() => undefined);
        }
        const playbackFrames = readRemoteVideoPlaybackFrames(video, result?.cursor.framesDecoded);
        if (!usesFrameCallback && video && video.readyState >= 2 && video.videoWidth > 0) {
          observePlayback(playbackFrames ?? (video.currentTime > 0 ? video.currentTime : undefined));
        }
        // Missing counters are unknown, not proof of missing frames. A video
        // with no playable first frame still retains its first-frame deadline.
        const canWatchProgress = usesFrameCallback || playbackFrames !== undefined || !video?.videoWidth;
        if (document.visibilityState !== "hidden" && canWatchProgress && videoStallRef.current.evaluate(now).state === "stalled") {
          const stallDecision = videoStallRef.current.evaluate(now);
          videoStallRef.current.begin(now);
          setWebrtcState((prev) => (prev === "live" ? "failed" : prev));
          videoStalledRef.current = true;
          setVideoStallError("实时画面超时，已切换为 JPEG 兜底画面");
          // Feed the server-side remote-video timeline so a black-screen/
          // stutter incident can be correlated with producer and relay logs.
          void api.request("browser:webrtc", {
            sessionId: selectedId,
            data: {
              kind: "viewer-trace", event: "jpeg-fallback", attemptId,
              silentForMs: stallDecision.silentForMs,
              ...(latestSample ? { sample: latestSample } : {}),
            },
          }).catch(() => undefined);
        }
      } catch {
        // Browser stats are diagnostic feedback; playback remains usable without them.
      } finally {
        statsPending = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 1000);
    return () => {
      alive = false;
      if (reportedPlayback) void api.request("browser:webrtc", {
        sessionId: selectedId, data: { kind: "viewer-trace", event: "jpeg-fallback", attemptId },
      }).catch(() => undefined);
      window.clearInterval(timer);
      if (frameCallback !== undefined) video?.cancelVideoFrameCallback(frameCallback);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [api, selectedId, webrtcState, mediaPeer]);

  const requestControl = useCallback(async () => {
    if (!api || !selected || projection) return;
    setControlPending(true);
    setError(null);
    try {
      const result = await api.request<{ session: BrowserLiveSession }>("browser:takeover", { sessionId: selected.id });
      mergeSession(result.session);
    } catch (requestError) {
      setControlPending(false);
      setError(requestError instanceof Error ? requestError.message : "无法接管浏览器");
    }
  }, [api, mergeSession, selected, projection]);

  const returnControl = useCallback(async () => {
    if (!api || !selected) return;
    setControlPending(true);
    setError(null);
    try {
      const result = await api.request<{ session: BrowserLiveSession }>("browser:return", { sessionId: selected.id });
      mergeSession(result.session);
    } catch (requestError) {
      setControlPending(false);
      setError(requestError instanceof Error ? requestError.message : "无法归还浏览器");
    }
  }, [api, mergeSession, selected]);

  // Wake is available on macOS and Windows. Lock/direct unlock stay Windows-only;
  // the password only lives inside that round-trip and is never persisted.
  const sendSystem = useCallback(async (action: "lock" | "wake", password?: string) => {
    if (!api || !selectedId) return;
    setSystemBusy(action);
    setError(null);
    try {
      await api.request("browser:system", { sessionId: selectedId, action, ...(password ? { password } : {}) });
      // The producer republishes availability after a state change; re-watch
      // so the panel follows the locked/unlocked transition immediately.
      window.setTimeout(() => setViewNonce((nonce) => nonce + 1), 800);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "系统操作失败");
    } finally {
      setSystemBusy(null);
    }
  }, [api, selectedId]);

  const submitUnlock = useCallback(async () => {
    if (!api || !selectedId || !unlockPassword) return;
    setUnlockPending(true);
    setUnlockError(null);
    try {
      await api.request("browser:system", { sessionId: selectedId, action: "unlock", password: unlockPassword });
      setUnlockPassword("");
      setUnlockOpen(false);
      window.setTimeout(() => setViewNonce((nonce) => nonce + 1), 2500);
    } catch (requestError) {
      setUnlockError(requestError instanceof Error ? requestError.message : "解锁失败");
    } finally {
      setUnlockPassword("");
      setUnlockPending(false);
    }
  }, [api, selectedId, unlockPassword]);

  /** Sends input and resolves with the desktop hit-test reply (null otherwise). */
  const dispatchInputForResult = useCallback((input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    if (!api || pendingDisplayId || pendingQuality || !selected?.isController || selected.state !== "user-controlled") return Promise.resolve(null);
    const mobile = window.matchMedia("(pointer: coarse)").matches;
    if (input.kind === "pointer" && input.probe !== true && typeof input.x === "number" && typeof input.y === "number") {
      lastPointer.current = { x: input.x, y: input.y };
      remoteCursorRef.current?.localPoint(input, mobile && input.action === "move" ? viewport ?? undefined : undefined);
    }
    const normalized = { ...input, mobile };
    const fallback = (value: Record<string, unknown>) => api.request<(Record<string, unknown> & { input?: { error?: string } }) | null>("browser:input", { sessionId: selected.id, input: value });
    // Unstamped WebSocket delivery bypasses the WebRTC reliable ledger, so input
    // still reaches the Mac even when the direct input channel was invalidated.
    const viaWebSocket = () => {
      const { direct: _direct, ...wsInput } = normalized as Record<string, unknown> & { direct?: unknown };
      return fallback(wsInput);
    };
    return (remoteInputRef.current ? remoteInputRef.current.dispatch(normalized, fallback).catch(() => viaWebSocket()) : viaWebSocket())
      .then((result) => {
        if ((result?.input as { error?: string } | undefined)?.error) throw new Error((result!.input as { error: string }).error);
        return result;
      })
      .catch((requestError) => {
        const noisy = input.kind === "pointer" && (input.action === "move" || input.action === "wheel");
        if (!noisy && (requestError as { code?: string })?.code !== "ECANCELED") setError(requestError instanceof Error ? requestError.message : "浏览器输入失败");
        return null;
      });
  }, [api, selected, pendingDisplayId, pendingQuality, viewport]);

  const sendInput = useCallback((input: Record<string, unknown>) => {
    void dispatchInputForResult(input);
  }, [dispatchInputForResult]);

  /** Sends a bare key press to the remote (down+up). */
  const sendKey = useCallback((key: string, code: string, modifiers: string[] = []) => {
    sendInput({ kind: "key", action: "down", key, code, text: "", modifiers });
    sendInput({ kind: "key", action: "up", key, code, text: "", modifiers });
  }, [sendInput]);

  /** Common shortcuts follow the controlled desktop's OS, not the viewer's. */
  const sendCombo = useCallback((letter: string) => {
    sendKey(letter, `Key${letter.toUpperCase()}`, [remoteShortcutModifier(selected)]);
  }, [sendKey, selected]);

  const pasteText = useCallback(async (text: string) => {
    if (!api || !selected?.isController || selected.state !== "user-controlled" || pendingDisplayId || pendingQuality) {
      throw new Error("连接正在切换，请稍后重试");
    }
    const input = { kind: 'key', action: 'down', text, key: '', code: '', modifiers: [], mobile: window.matchMedia('(pointer: coarse)').matches };
    const fallback = (value: Record<string, unknown>) => api.request<{ input?: { error?: string } }>("browser:input", { sessionId: selected.id, input: value });
    const result = await (remoteInputRef.current?.dispatch(input, fallback) ?? fallback(input));
    const failure = (result?.input as { error?: string } | undefined)?.error;
    if (failure) throw new Error(failure);
  }, [api, selected, pendingDisplayId, pendingQuality]);

  const sendTapUp = useCallback((point: { x: number; y: number }, click?: number, requestIme = false) => {
    const request = ++imeRequestRef.current;
    void dispatchInputForResult({ kind: "pointer", action: "up", ...point, button: "left", ...(click && click > 1 ? { click } : {}) })
      .then((result) => {
        if (request !== imeRequestRef.current) return;
        applyHitTest(result, requestIme);
      });
  }, [applyHitTest, dispatchInputForResult]);

  const zoomAtCursor = (scale: number, point: TrackpadPoint) => {
    const next = nextLivePictureZoomFromGesture(zoomRef.current, scale);
    const rect = viewportRef.current?.querySelector(".browser-live-image-hit-area")?.getBoundingClientRect();
    if (!rect || next === zoomRef.current) return;
    zoomAnchor.current = { ...point, clientX: rect.left + point.x * rect.width, clientY: rect.top + point.y * rect.height };
    zoomRef.current = next;
    setZoom(next);
  };

  const sendTrackpadInput = (input: Record<string, unknown>) => {
    if (input.action === "wheel") return dispatchInputForResult(input);
    // A cursor baked into JPEG/video is tiny on a phone and arrives a round trip
    // later. Show the intended position immediately without drawing a second arrow.
    const halo = pointerHalo.current;
    if (halo && typeof input.x === "number" && typeof input.y === "number") {
      halo.style.left = input.x * 100 + "%";
      halo.style.top = input.y * 100 + "%";
      if (input.action === "down") halo.dataset.pressed = "true";
      if (input.action === "up") delete halo.dataset.pressed;
      const animation = haloFade.current;
      if (halo.dataset.pressed) animation?.cancel();
      else if (animation && (animation.effect as KeyframeEffect | null)?.target === halo) {
        animation.currentTime = 0;
        if (animation.playState !== "running") animation.play();
      } else {
        haloFade.current = halo.animate?.([{ opacity: 1 }, { opacity: 0 }], { delay: 260, duration: 230, fill: "backwards" });
      }
    }
    if (input.action === "up" && input.button === "left" && typeof input.x === "number" && typeof input.y === "number") {
      sendTapUp({ x: input.x, y: input.y }, typeof input.click === "number" ? input.click : undefined);
      return;
    }
    sendInput(input);
    if (input.action !== "move" || zoomRef.current <= 1 || !lastPointer.current) return;
    // Follow the cursor only at the edge of the zoomed viewport.
    const element = viewportRef.current;
    const rect = element?.querySelector(".browser-live-image-hit-area")?.getBoundingClientRect();
    if (!element || !rect) return;
    const host = element.getBoundingClientRect();
    const x = rect.left + lastPointer.current.x * rect.width;
    const y = rect.top + lastPointer.current.y * rect.height;
    const overflow = (n: number, min: number, max: number) => n - Math.max(min + 18, Math.min(max - 18, n));
    element.scrollBy(overflow(x, host.left, host.right), overflow(y, host.top, host.bottom));
  };

  // Soft-keyboard typing: the hidden input accumulates, so only the delta is
  // sent (delimited by the last sent value). IME composition (pinyin) emits
  // intermediate values — suppress those and send only the committed text on
  // compositionend, otherwise the remote receives every pinyin letter.
  const composingRef = useRef(false);
  const lastTypedRef = useRef("");
  const sendTypedText = useCallback((value: string) => {
    const last = lastTypedRef.current;
    if (value === last) return;
    if (value.startsWith(last)) {
      const added = value.slice(last.length);
      if (added) sendInput({ kind: "key", action: "down", text: added, key: "", code: "", modifiers: [] });
    }
    // A shrinking value means a deletion — already delivered as Backspace.
    lastTypedRef.current = value;
  }, [sendInput]);

  const liveDisplays = selected?.displays ?? null;
  const handleRemoteKeyDown = (event: React.KeyboardEvent) => {
    if (!hasControl || panMode) return;
    const proxy = textInputRef.current;
    const selectsAll = event.code === "KeyA" && !event.shiftKey && !event.altKey
      && (remoteShortcutModifier(selected) === "Meta" ? event.metaKey : event.ctrlKey);
    if (proxy && event.target === proxy && selectsAll) {
      // Selection belongs to the remote field. Its next replacement must not
      // be compared with the proxy's previously delivered text.
      event.preventDefault();
      proxy.value = "";
      lastTypedRef.current = "";
    }
    if (event.target === textInputRef.current && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    sendInput({ kind: "key", action: "down", key: event.key, code: event.code, text: event.key.length === 1 ? event.key : "", modifiers: modifierNames(event) });
    if (["Backspace", "Tab", "Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Escape"].includes(event.key)) event.preventDefault();
  };
  const handleRemoteKeyUp = (event: React.KeyboardEvent) => {
    if (!hasControl || panMode) return;
    if (event.target === textInputRef.current && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    sendInput({ kind: "key", action: "up", key: event.key, code: event.code, modifiers: modifierNames(event) });
  };

  useEffect(() => {
    if (!pendingQuality) return;
    const timer = window.setTimeout(() => { setPendingQuality(null); setError("画质切换未完成，请刷新画面后重试"); }, 14000);
    return () => window.clearTimeout(timer);
  }, [pendingQuality]);
  useEffect(() => { setPendingQuality(null); setVideoQuality("hd"); }, [open, selectedId]);
  const selectQuality = (quality: string) => {
    if (!api || !canAdjustCapture || pendingDisplayId || pendingQuality || !selectedId) return;
    setPendingQuality(quality);
    void api.request("browser:webrtc", { sessionId: selectedId, data: { kind: "quality", quality } }).catch(error => {
      setPendingQuality(null); setError(error instanceof Error ? error.message : "画质切换失败");
    });
  };
  useEffect(() => {
    if (!pendingDisplayId) return;
    if (liveDisplays?.some(display => display.id === pendingDisplayId && display.selected)) {
      setPendingDisplayId(null); return;
    }
    const timer = window.setTimeout(() => { setPendingDisplayId(null); setError("切换屏幕未完成，请刷新画面后重试"); }, 14000);
    return () => window.clearTimeout(timer);
  }, [liveDisplays, pendingDisplayId]);
  useEffect(() => { setPendingDisplayId(null); }, [open, selectedId]);
  const windowControlAtRef = useRef(0);
  const selectDisplay = useCallback((displayId: string) => {
    if (!api || pendingDisplayId || pendingQuality || !selectedId || !canAdjustCapture || !liveDisplays?.some(item => item.id === displayId && !item.selected)) return;
    setPendingDisplayId(displayId);
    void api.request("browser:set-display", { sessionId: selectedId, displayId }).catch((requestError) => {
      setPendingDisplayId(null);
      setError(requestError instanceof Error ? requestError.message : "切换屏幕失败");
    });
  }, [api, liveDisplays, selectedId, canAdjustCapture, pendingDisplayId, pendingQuality]);

  // Once the phone is physically rotated to landscape, native orientation already
  // matches — drop CSS rotation so it never double-rotates.
  useEffect(() => {
    if (!rotateLandscape) return;
    const check = () => {
      if (window.innerWidth > window.innerHeight * 1.2) setRotateLandscape(false);
    };
    window.addEventListener("resize", check);
    window.addEventListener("orientationchange", check);
    return () => {
      window.removeEventListener("resize", check);
      window.removeEventListener("orientationchange", check);
    };
  }, [rotateLandscape]);

  const toggleLandscapeOrientation = useCallback(async (enable: boolean) => {
    if (!enable) {
      setRotateLandscape(false);
      try { window.screen.orientation?.unlock?.(); } catch { /* unsupported */ }
      if (rotatedFullscreenRef.current && document.exitFullscreen) {
        rotatedFullscreenRef.current = false;
        await document.exitFullscreen().catch(() => undefined);
      }
      return;
    }
    // Native Screen Orientation API requires fullscreen on Android/iPadOS and is
    // unsupported on iPhone Safari — fall back to CSS 90° rotation when it throws.
    let nativeLocked = false;
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
        rotatedFullscreenRef.current = true;
      }
      const orientation = window.screen.orientation as ScreenOrientation & { lock?(mode: "landscape"): Promise<void> };
      if (orientation?.lock) {
        await orientation.lock("landscape");
        nativeLocked = true;
      }
    } catch { /* iOS iPhone or fullscreen denied: use CSS rotation */ }
    setRotateLandscape(!nativeLocked);
  }, []);

  const pointerCoordinates = useCallback((event: React.PointerEvent<HTMLElement> | React.WheelEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const viewport = frame?.viewport ?? selected?.viewport;
    if (!viewport) return null;
    // Under CSS rotate(90deg) on the backdrop, getBoundingClientRect is axis-aligned:
    // its screen width is the panel's layout height and vice versa.
    const layoutW = rotateLandscape ? rect.height : rect.width;
    const layoutH = rotateLandscape ? rect.width : rect.height;
    let localX = event.clientX - rect.left;
    let localY = event.clientY - rect.top;
    if (rotateLandscape) {
      const dx = event.clientX - (rect.left + rect.width / 2);
      const dy = event.clientY - (rect.top + rect.height / 2);
      localX = dy + layoutW / 2;
      localY = -dx + layoutH / 2;
    }
    const scale = Math.min(layoutW / viewport.width, layoutH / viewport.height);
    const contentWidth = viewport.width * scale;
    const contentHeight = viewport.height * scale;
    const offsetX = (layoutW - contentWidth) / 2;
    const offsetY = (layoutH - contentHeight) / 2;
    const x = (localX - offsetX) / contentWidth;
    const y = (localY - offsetY) / contentHeight;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }, [frame?.viewport, selected?.viewport, rotateLandscape]);

  // Use the unclipped surface dimensions: once the portrait deck shrinks the
  // viewport, using the viewport size would flip into "landscape" and collapse
  // the trackpad into side rails.
  const touchDeckLayout = active && !imeOn && !quickKeysOpen
    ? trackpadLayoutMode({ coarsePointer, isDesktop, hasControl, panMode, width: surfaceHostSize.width, height: surfaceHostSize.height })
    : null;
  // Portrait: the picture keeps its native aspect ratio at full width. The
  // trackpad used to take everything below it (floored at 28%); keep two thirds
  // of that so the picture gets the freed space. Computed from the unclipped
  // host size, so no layout feedback loop with the viewport above.
  const portraitDeckHeight = touchDeckLayout === "portrait" && surfaceHostSize.width && surfaceHostSize.height
    ? Math.round(Math.max(
        surfaceHostSize.height * 0.28,
        surfaceHostSize.height - 48 - surfaceHostSize.width
          * ((frame?.viewport ?? selected?.viewport)?.height ?? 900)
          / ((frame?.viewport ?? selected?.viewport)?.width ?? 1440),
      ) * (2 / 3))
    : 0;
  if (!open || typeof document === "undefined") return null;

  const controllable = selected?.online && !selected.controlledByAnotherViewer;
  const statusLabel = selected?.availability === "unavailable"
    ? (isDesktop ? "桌面直播不可用" : "浏览器直播不可用")
    : selected?.availability === "starting"
      ? (isDesktop ? "正在连接画面" : "正在连接画面")
      : isDesktop && selected?.state === "agent-controlled"
        ? "未被远程控制"
        : selected
          ? STATE_LABELS[selected.state]
          : isDesktop
            ? "等待桌面直播"
            : "等待浏览器";
  const emptyTitle = selected?.availability === "unavailable"
    ? (isDesktop ? "桌面直播不可用" : "浏览器直播不可用")
    : selected?.availability === "starting"
      ? "正在连接画面"
      : sessions.length
        ? "等待第一帧"
        : isDesktop || primaryDesktopOnly
          ? "暂无桌面直播"
          : "暂无浏览器直播";
  const emptyDetail = selected?.availability === "unavailable"
    ? selected.capabilityError || (isDesktop ? "请在电脑的「设置 → 通用 → 远程桌面」中检查桌面直播和屏幕录制权限" : "当前浏览器不支持实时画面传输")
    : sessions.length
      ? "画面开始后会自动显示"
      : isDesktop || primaryDesktopOnly
        ? "请在电脑的「设置 → 通用 → 远程桌面」中开启桌面直播"
        : "Agent 开始浏览网页后，会话会出现在这里";
  const remoteVideoStatsLabel = formatRemoteVideoStats(remoteVideoStats);
  const remoteVideoDecoderLabel = formatRemoteVideoDecoder(remoteVideoStats);
  const videoVisible = webrtcState === "live" && !!mediaPeer && playingPeer === mediaPeer;
  const previewLabel = previewSize ? "JPEG " + previewSize : "JPEG";
  const desktopStreamLabel = videoVisible
    ? remoteVideoStatsLabel || "WebRTC 实时流"
    : webrtcState === "connecting" || webrtcState === "live"
      ? (frameSrc ? previewLabel + " · " : "") + "正在连接 WebRTC"
      : frameSrc
        ? previewLabel + " 兜底"
        : null;

  const showFrame = frame && frameSrc && (!projection || selected?.availability === "ready");
  const lockNotice = viewingProjection && projectionLocked === true ? "电脑已锁屏，解锁后自动恢复桌面画面" : null;
  if (sessionDesktop && !projectionExpanded) {
    return <button type="button" className="session-desktop-preview" onClick={sessionDesktop.onExpand} aria-label="全屏查看桌面">
      {showFrame ? <img src={frameSrc} alt="实时桌面预览" draggable={false} /> : <span className="session-desktop-preview-empty">{lockNotice || error || selected?.capabilityError || (loading ? "正在连接桌面" : emptyTitle)}</span>}
      {showFrame && lockNotice && <span className="session-desktop-lock-notice">{lockNotice}</span>}
      <span className="session-desktop-preview-expand"><Maximize size={14} aria-hidden="true" />全屏</span>
    </button>;
  }

  const content = (
    <div ref={backdropRef} className={`browser-live-backdrop${embedded ? " browser-live-backdrop--embedded" : ""}${projection ? " browser-live-backdrop--session" : ""}${rotateLandscape ? " is-rotated-landscape" : ""}`} style={{ visibility: active ? undefined : "hidden", pointerEvents: active ? undefined : "none" }} aria-hidden={!active} data-tab-swipe-ignore role="presentation" onMouseDown={(event) => {
      if (!embedded && event.target === event.currentTarget) onClose();
    }}>
      <section ref={panelRef} className={`browser-live-panel ${fullscreen ? "is-fullscreen" : ""}${projection ? " browser-live-panel--session" : ""}`} role={embedded ? "region" : "dialog"} aria-modal={embedded ? undefined : true} aria-label={surfaceLabel}>
        <header className="browser-live-header">
          <div className="browser-live-heading">
            <MonitorUp size={17} aria-hidden="true" />
            <div>
              <strong>{projection ? "桌面" : surfaceLabel}</strong>
              <span>{sessionDesktop ? `${sessionDesktop.status} · 只读` : selected ? backendLabel(selected.backend) : "实时观看与接管"}</span>
            </div>
            {!projection && headerControl}
          </div>
          <div className="browser-live-header-actions">
            {!projection && <button type="button" className="ui-icon-button" onClick={() => void toggleFullscreen()} title={fullscreen ? "退出全屏" : "全屏"} aria-label={fullscreen ? "退出全屏" : "全屏"} aria-pressed={fullscreen}>
              {fullscreen ? <Minimize size={17} /> : <Maximize size={17} />}
            </button>}
            <button type="button" className="ui-icon-button" onClick={() => void refresh()} title="刷新画面与会话" aria-label="刷新直播画面与会话">
              <RotateCcw size={15} className={loading ? "spin" : undefined} aria-hidden="true" />
            </button>
            {projection ? (
              <button ref={returnToChatRef} type="button" className="ui-icon-button session-desktop-header-button" onClick={onClose} title="退出全屏并返回聊天">
                <Minimize size={17} aria-hidden="true" />返回聊天
              </button>
            ) : (
              <button type="button" className="ui-icon-button" onClick={onClose} title="关闭" aria-label={`关闭${surfaceLabel}`}>
                <X size={17} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>

        <div ref={surfaceHostRef} className={`browser-live-surface ${hasControl ? "is-controlling" : ""} has-zoom ${hasControl && !panMode && quickKeysOpen ? "has-quickkeys" : ""}${touchDeckLayout ? ` has-touch-deck has-touch-deck--${touchDeckLayout}` : ""}`}
          style={portraitDeckHeight ? { ["--touch-deck-height" as string]: `${portraitDeckHeight}px` } : undefined}>
          {lockNotice && <span className="session-desktop-lock-notice" role="status">{lockNotice}</span>}
          {(
            <div className="browser-live-zoom" role="group" aria-label="桌面画面缩放">
              {fullscreen && !projection && (
                <button type="button" aria-label="退出全屏" title="退出全屏" onClick={() => void toggleFullscreen()}>
                  <Minimize size={15} aria-hidden="true" />退出全屏
                </button>
              )}
              {motionSupported && isDesktop && (
                <LiveViewSelect label="视频帧率" title="切换视频帧率会重新连接画面" value={motionMode} busy={false} disabled={!hasControl || webrtcState !== "live"} compact onChange={value => {
                  if (value === "balanced" || value === "motion-30" || value === "motion-60") setMotionMode(value);
                }}>
                  <option value="balanced">30 帧 · 自适应</option>
                  <option value="motion-30">30 帧 · 帧率优先</option>
                  <option value="motion-60">60 帧 · 帧率优先</option>
                </LiveViewSelect>
              )}
              {showPlayoutExperiment && isDesktop && (
                <LiveViewSelect label="播放缓冲" title="远程桌面播放缓冲对照" value={lowLatencyPlayout ? "low" : "adaptive"} busy={false} disabled={webrtcState !== "live"} compact onChange={(mode) => {
                  const enabled = mode === "low";
                  lowLatencyPlayoutRef.current = enabled;
                  setLowLatencyPlayout(enabled);
                  remotePlayoutRef.current?.setLowLatency(enabled);
                }}>
                  <option value="adaptive">自适应</option>
                  <option value="low">20 ms</option>
                </LiveViewSelect>
              )}
              {sessions.length > 1 && (
                <div className="browser-live-session-tabs" role="tablist" aria-label="切换直播屏幕">
                  {sessions.map((session) => (
                    <button
                      key={session.id}
                      type="button"
                      role="tab"
                      aria-selected={session.id === selectedId}
                      className={session.id === selectedId ? "is-active" : ""}
                      title={`${backendLabel(session.backend)} · ${session.title || "浏览器"}`}
                      onClick={() => setSelectedId(session.id)}
                    >
                      {session.title || backendLabel(session.backend)}
                    </button>
                  ))}
                </div>
              )}
              {!projection && isDesktop && liveDisplays && liveDisplays.length > 1 && (
                <LiveViewSelect
                  label="选择直播屏幕"
                  title={canAdjustCapture ? "选择直播屏幕" : "其他设备控制中或画面暂不可用"}
                  value={(liveDisplays.find(item => item.selected) ?? liveDisplays[0]).id}
                  busy={!!pendingDisplayId}
                  disabled={!frame || !canAdjustCapture || !!pendingQuality || liveDisplays.length < 2}
                  onChange={selectDisplay}
                >
                  {liveDisplays.map((display, index) => <option key={display.id} value={display.id}>{`第 ${index + 1} 屏${display.primary ? "（主屏）" : ""}`}</option>)}
                </LiveViewSelect>
              )}
              {!projection && isDesktop && (
                <LiveViewSelect label="视频画质" title={canAdjustCapture ? "视频画质" : "其他设备控制中或画面暂不可用"} value={videoQuality} busy={pendingQuality !== null} disabled={!canAdjustCapture || !!pendingDisplayId} compact onChange={selectQuality}>
                  <option value="smooth">流畅</option><option value="hd">高清</option><option value="original">原画</option>
                </LiveViewSelect>
              )}
              {isDesktop && hasControl && supportsFullDuplexAudio && audioState !== "live" && (
                <button
                  type="button"
                  aria-label="开始语音"
                  title="开始双向语音"
                  disabled={audioState === "starting"}
                  onClick={() => void startVoice()}
                >
                  {audioState === "starting" ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
                  {audioState === "starting" ? "正在连接" : "开始语音"}
                </button>
              )}
              {isDesktop && hasControl && supportsFullDuplexAudio && audioState === "live" && (
                <>
                  <button
                    type="button"
                    aria-label={microphoneMuted ? "取消麦克风静音" : "麦克风静音"}
                    aria-pressed={microphoneMuted}
                    title={microphoneMuted ? "打开麦克风" : "关闭麦克风"}
                    onClick={() => {
                      const muted = !microphoneMutedRef.current;
                      microphoneMutedRef.current = muted;
                      for (const track of microphoneStreamRef.current?.getAudioTracks() ?? []) track.enabled = !muted;
                      setMicrophoneMuted(muted);
                    }}
                  >
                    {microphoneMuted ? <MicOff size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    aria-label={speakerMuted ? "取消扬声器静音" : "扬声器静音"}
                    aria-pressed={speakerMuted}
                    title={speakerMuted ? "打开电脑声音" : "关闭电脑声音"}
                    onClick={() => {
                      const muted = !speakerMutedRef.current;
                      speakerMutedRef.current = muted;
                      if (remoteAudioGainRef.current) remoteAudioGainRef.current.gain.value = muted ? 0 : 1;
                      setSpeakerMuted(muted);
                      if (muted) remoteAudioNextTimeRef.current = 0;
                    }}
                  >
                    {speakerMuted ? <VolumeX size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
                  </button>
                  <button type="button" aria-label="结束语音" title="结束双向语音" onClick={() => stopVoice(true)}>
                    <PhoneOff size={15} aria-hidden="true" />
                  </button>
                </>
              )}
              <button type="button" aria-label="缩小桌面画面" title="缩小" disabled={!frame || zoom <= 0.5} onClick={() => setZoom((value) => Math.max(0.5, value - 0.25))}><ZoomOut size={16} /></button>
              <output aria-label="桌面缩放比例">{Math.round(zoom * 100)}%</output>
              <button type="button" aria-label="放大桌面画面" title="放大" disabled={!frame || zoom >= 5} onClick={() => setZoom((value) => Math.min(5, value + 0.25))}><ZoomIn size={16} /></button>
              <button type="button" disabled={!frame} onClick={() => { setZoom(1); setPanMode(false); viewportRef.current?.scrollTo(0, 0); }}>适应窗口</button>
              <button type="button" aria-label="移动桌面画面" aria-pressed={panMode} title="拖动或滚动画面，不发送远程输入" disabled={!frame} onClick={() => setPanMode((value) => !value)}><Hand size={15} />移动画面</button>
              {!projection && <><span className={`browser-live-keyboard ${imeOn ? "is-typing" : ""}`}>
                <button type="button" aria-label="唤起键盘" aria-pressed={imeOn} title="唤起/收起键盘（无法识别输入框时可手动唤起）" className={fieldHint && !imeOn ? "is-hint" : undefined} disabled={!frame || !hasControl} onPointerDown={(event) => event.preventDefault()} onClick={() => { setFieldHint(false); toggleIme(); }}><Keyboard size={15} />键盘</button>
                <input
                  ref={textInputRef}
                  className="browser-live-mobile-input"
                  aria-label="浏览器键盘输入"
                  tabIndex={-1}
                  disabled={!frame || !hasControl}
                  defaultValue=""
                  inputMode="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  onFocus={() => { setPanMode(false); imeOnRef.current = true; setImeOn(true); setFieldHint(false); }}
                  onKeyDown={handleRemoteKeyDown}
                  onKeyUp={handleRemoteKeyUp}
                  onCompositionStart={() => { composingRef.current = true; }}
                  onCompositionEnd={(event) => {
                    composingRef.current = false;
                    if (!panMode) sendTypedText((event.target as HTMLInputElement).value);
                  }}
                  onBlur={(event) => {
                    imeOnRef.current = false;
                    composingRef.current = false;
                    lastTypedRef.current = "";
                    event.target.value = "";
                    setImeOn(false);
                  }}
                  onChange={(event) => {
                    if (!panMode && !composingRef.current) sendTypedText(event.target.value);
                  }}
                />
              </span>
              <button type="button" aria-label="快捷键条" aria-pressed={quickKeysOpen} title="展开/收起快捷键（Esc/Tab/复制/粘贴/方向键）" disabled={!frame || !hasControl} onClick={() => setQuickKeysOpen((open) => !open)}><Keyboard size={15} />{quickKeysOpen ? "收起" : "快捷键"}</button>
              {coarsePointer && <button type="button" aria-label="切换横屏方向" aria-pressed={rotateLandscape} title="旋转成横屏显示（横握手机观看）" onClick={() => { void toggleLandscapeOrientation(!rotateLandscape); }}>{rotateLandscape ? "竖屏" : "横屏"}</button>}
              <button type="button" aria-label="窗口控制" title="全屏看不到左上角按钮时用：第 1 次点=退出全屏（ESC + Ctrl+Cmd+F），第 2 次点=关闭窗口（Cmd+W）" disabled={!frame || !hasControl} onClick={() => {
                const now = Date.now();
                if (now - windowControlAtRef.current < 2500) {
                  // Second tap within 2.5s closes the (now un-fullscreened) window.
                  sendKey("w", "KeyW", ["Meta"]);
                  windowControlAtRef.current = 0;
                  return;
                }
                windowControlAtRef.current = now;
                // Exit fullscreen: Escape covers Chromium-style, Ctrl+Cmd+F
                // covers native macOS fullscreen (either may apply, both are safe).
                sendKey("Escape", "Escape");
                window.setTimeout(() => {
                  sendKey("f", "KeyF", ["Control", "Meta"]);
                }, 150);
              }}><Keyboard size={15} />窗口</button></>}
              {!projection && isWindowsDesktop && (
                <>
                  <button type="button" aria-label="锁屏" title="锁屏（锁屏后仍可从空态区唤醒或远程解锁）" disabled={!frame || !!systemBusy} onClick={() => void sendSystem("lock")}>
                    {systemBusy === "lock" ? <LoaderCircle size={15} className="spin" /> : <Lock size={15} />}锁屏
                  </button>
                  <button type="button" aria-label="唤醒屏幕" title="唤醒显示器或锁屏界面" disabled={!!systemBusy} onClick={() => void sendSystem("wake")}>
                    {systemBusy === "wake" ? <LoaderCircle size={15} className="spin" /> : <Power size={15} />}唤醒
                  </button>
                </>
              )}

            </div>
          )}
          {hasControl && !panMode && quickKeysOpen && (
            <div className="browser-live-quickkeys" role="group" aria-label="快捷键">
              <button type="button" disabled={!frame} onClick={() => sendKey("Escape", "Escape")}>Esc</button>
              <button type="button" disabled={!frame} onClick={() => sendKey("Tab", "Tab")}>Tab</button>
              <button type="button" disabled={!frame} onClick={() => sendCombo("c")}>复制</button>
              <RemoteClipboardPasteButton key={selectedId} disabled={!frame || !!pendingDisplayId || !!pendingQuality} onPaste={pasteText} onError={setError} />
              <button type="button" disabled={!frame} onClick={() => sendCombo("a")}>全选</button>
              <button type="button" disabled={!frame} onClick={() => sendCombo("z")}>撤销</button>
              <button type="button" disabled={!frame} onClick={() => sendCombo("s")}>保存</button>
              <button type="button" disabled={!frame} onClick={() => sendCombo("f")}>查找</button>
              <button type="button" disabled={!frame} title="退出当前前台应用（Cmd+Q）" onClick={() => sendKey("q", "KeyQ", ["Meta"])}>⌘Q</button>
              <button type="button" disabled={!frame} onClick={() => sendKey("ArrowLeft", "ArrowLeft")}>←</button>
              <button type="button" disabled={!frame} onClick={() => sendKey("ArrowUp", "ArrowUp")}>↑</button>
              <button type="button" disabled={!frame} onClick={() => sendKey("ArrowDown", "ArrowDown")}>↓</button>
              <button type="button" disabled={!frame} onClick={() => sendKey("ArrowRight", "ArrowRight")}>→</button>
            </div>
          )}
          {!(hasControl && !panMode && quickKeysOpen) && (
            <div className="browser-live-touch-hint">
              {projection ? "拖动画面 · 双指缩放" : showTakeoverPrompt
                ? "画面当前为只读 · 点击画面开始控制"
                : "滑动滚动 · 轻点点击 · 双击打开 · 长按拖动 · 按住1秒右键 · 双指缩放"}
            </div>
          )}
          {touchDeckLayout && (
            <DesktopTouchDeck
              key={[selectedId, displayId, touchDeckLayout, Boolean(pendingDisplayId || pendingQuality)].join("/")}
              layout={touchDeckLayout} viewport={viewport ?? undefined}
              readCursor={() => remoteCursorRef.current?.currentPoint() ?? lastPointer.current}
              zoomAtCursor={zoomAtCursor} sendInput={sendTrackpadInput} sendKey={sendKey}
            />
          )}
          <div ref={viewportRef} className="browser-live-viewport" onMouseDown={(event) => {
            // A keyboard resize can move the picture before compatibility
            // mouse events arrive. Protect the surrounding viewport as well.
            if (imeOnRef.current) event.preventDefault();
          }}>
            {showFrame ? (
              <div
                className="browser-live-image-hit-area"
                data-desktop-platform={isDesktop ? selected?.platform : undefined}
                style={fitScale && viewport ? {
                  width: viewport.width * fitScale * zoom,
                  height: viewport.height * fitScale * zoom,
                  cursor: panMode ? "grab" : undefined,
                } : undefined}
                tabIndex={hasControl && !panMode ? 0 : -1}
                onContextMenu={(event) => event.preventDefault()}
                onPointerDown={(event) => {
                  if (event.pointerType === "touch") {
                    event.preventDefault();
                    touch.current.down(event.pointerId, { x: event.clientX, y: event.clientY }, event.isPrimary);
                    touchGesturePoint.current = hasControl && !panMode ? pointerCoordinates(event) : null;
                    const probePoint = touchGesturePoint.current;
                    if (probePoint && isDesktop && selected?.platform === "darwin") {
                      // Resolve AX while the finger is down so iOS can focus
                      // the confirmed field synchronously on touch release.
                      void dispatchInputForResult({ kind: "pointer", action: "move", ...probePoint, probe: true })
                        .then((result) => {
                          if (touchGesturePoint.current === probePoint) applyHitTest(result);
                        });
                    }
                    event.currentTarget.setPointerCapture(event.pointerId);
                    // Arm long-press (drag / right-click) while controlling.
                    if (longPressTimer.current) window.clearTimeout(longPressTimer.current);
                    longPressRef.current = "none";
                    touchStartRef.current = hasControl && !panMode ? { x: event.clientX, y: event.clientY } : null;
                    touchDownAtRef.current = event.timeStamp;
                    if (touchStartRef.current) {
                      longPressTimer.current = window.setTimeout(() => { longPressRef.current = "armed"; }, 550);
                    }
                    return;
                  }
                  if (panMode && viewportRef.current) {
                    const element = viewportRef.current;
                    panStart.current = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
                    event.currentTarget.setPointerCapture(event.pointerId);
                    return;
                  }
                  if (!hasControl) return;
                  const point = pointerCoordinates(event);
                  if (!point) return;
                  pointerDown.current = true;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  sendInput({ kind: "pointer", action: "down", ...point, button: "left" });
                }}
                onPointerMove={(event) => {
                  if (event.pointerType === "touch") {
                    event.preventDefault();
                    const movement = touch.current.move(event.pointerId, { x: event.clientX, y: event.clientY });
                    const element = viewportRef.current;
                    if (!movement || !element) return;
                    // A real pinch moves the finger distance ≥5% from where the
                    // gesture began; parallel translation with sub-percent
                    // jitter must fall through to scrolling/panning instead.
                    const isPinch = movement.pointers === 2 && Math.abs(movement.distanceRatio - 1) > 0.05
                      && !event.currentTarget.closest("[data-live-gesture-zoom]");
                    const nextZoom = Math.max(0.5, Math.min(5, zoomRef.current * movement.scale));
                    if (isPinch && nextZoom !== zoomRef.current) {
                      const rect = event.currentTarget.getBoundingClientRect();
                      zoomAnchor.current = {
                        x: (movement.from.x - rect.left) / rect.width,
                        y: (movement.from.y - rect.top) / rect.height,
                        clientX: movement.to.x, clientY: movement.to.y,
                      };
                      zoomRef.current = nextZoom;
                      // Commit geometry before the next finger move reads its anchor.
                      flushSync(() => setZoom(nextZoom));
                      return;
                    }
                    // A swipe cancels the pending long-press.
                    if (longPressTimer.current) {
                      window.clearTimeout(longPressTimer.current);
                      longPressTimer.current = null;
                    }
                    // Armed long-press + movement = remote drag.
                    if (longPressRef.current === "armed" && touchStartRef.current && touchGesturePoint.current) {
                      longPressRef.current = "drag";
                      sendInput({ kind: "pointer", action: "down", ...touchGesturePoint.current, button: "left" });
                    }
                    if (longPressRef.current === "drag") {
                      const dragPoint = pointerCoordinates(event);
                      if (dragPoint) sendInput({ kind: "pointer", action: "move", ...dragPoint, button: "left" });
                      return;
                    }
                    // While controlling, finger drags scroll the remote content —
                    // one or two fingers at fit zoom (a fit canvas has nothing to
                    // pan, so "pan" would silently do nothing), two fingers when
                    // zoomed in. One finger only pans the local canvas when
                    // zoomed or in explicit pan mode.
                    const atFitZoom = zoomRef.current <= 1.001;
                    if (hasControl && !panMode && (movement.pointers >= 2 || atFitZoom)) {
                      const delta = touchScrollDelta(movement.from, movement.to);
                      if (delta) {
                        const point = touchGesturePoint.current ?? pointerCoordinates(event);
                        if (point) sendInput({ kind: "pointer", action: "wheel", ...point, ...delta });
                      }
                      return;
                    }
                    element.scrollLeft += movement.from.x - movement.to.x;
                    element.scrollTop += movement.from.y - movement.to.y;
                    return;
                  }
                  if (panMode && panStart.current && viewportRef.current) {
                    const start = panStart.current;
                    viewportRef.current.scrollTo(start.left + start.x - event.clientX, start.top + start.y - event.clientY);
                    return;
                  }
                  if (!hasControl) return;
                  // A physical mouse should drive the remote cursor while hovering.
                  // Direct input sends these moves on the low-latency lossy channel;
                  // touch still returns above so its gestures keep scrolling/panning.
                  if (!pointerDown.current) {
                    const point = pointerCoordinates(event);
                    if (point) sendInput({ kind: "pointer", action: "move", ...point, button: "left" });
                    return;
                  }
                  const point = pointerCoordinates(event);
                  if (point) sendInput({ kind: "pointer", action: "move", ...point, button: "left" });
                }}
                onPointerUp={(event) => {
                  if (event.pointerType === "touch") {
                    event.preventDefault();
                    if (longPressTimer.current) { window.clearTimeout(longPressTimer.current); longPressTimer.current = null; }
                    const point = pointerCoordinates(event);
                    touchGesturePoint.current = null;
                    const tap = touch.current.up(event.pointerId, { x: event.clientX, y: event.clientY });
                    // Stationary long-press release: a deliberate ≥800ms hold
                    // is a right-click; shorter "slow taps" stay a left click —
                    // otherwise every careful tap would pop a context menu.
                    if (longPressRef.current === "armed") {
                      longPressRef.current = "none";
                      // Event timestamps measure the actual hold even when
                      // rendering delays delivery of the release callback.
                      const holdMs = event.timeStamp - touchDownAtRef.current;
                      if (tap && holdMs >= 800 && point && hasControl && !panMode) {
                        touch.current.reset();
                        sendInput({ kind: "pointer", action: "down", ...point, button: "right" });
                        sendInput({ kind: "pointer", action: "up", ...point, button: "right" });
                        return;
                      }
                      // Fall through: handle as a normal left tap below.
                    }
                    // Long-press drag release = left button up.
                    if (longPressRef.current === "drag") {
                      longPressRef.current = "none";
                      touch.current.reset();
                      if (point && hasControl) sendInput({ kind: "pointer", action: "up", ...point, button: "left" });
                      return;
                    }
                    if (tap && point && hasControl && !panMode) {
                      // WebKit needs focus in a gesture. Only a known text
                      // region may focus before the asynchronous hit-test.
                      const vp = frame?.viewport ?? selected?.viewport;
                      if (remoteFieldContains(editableField.current, vp, point.x, point.y)) {
                        const input = textInputRef.current;
                        // Never blur to renew focus: WebKit can process the
                        // keyboard dismissal after the following focus call.
                        // Keep an existing typing session intact on repeated taps.
                        if (input && document.activeElement !== input) input.focus({ preventScroll: true });
                        setFieldHint(false);
                      }
                      const last = lastTapRef.current;
                      const isDouble = last !== null && Date.now() - last.at < 400 && vp != null
                        && Math.hypot((point.x - last.x) * vp.width, (point.y - last.y) * vp.height) < vp.width * 0.03;
                      if (isDouble) {
                        // Second tap of a double: replay as a real double-click.
                        sendInput({ kind: "pointer", action: "down", ...point, button: "left", click: 2 });
                        sendTapUp(point, 2, true);
                        lastTapRef.current = null;
                      } else {
                        sendInput({ kind: "pointer", action: "down", ...point, button: "left" });
                        sendTapUp(point, undefined, true);
                        lastTapRef.current = { at: Date.now(), x: point.x, y: point.y };
                      }
                    }
                    return;
                  }
                  if (panMode) { panStart.current = null; return; }
                  if (!hasControl) return;
                  const point = pointerCoordinates(event);
                  pointerDown.current = false;
                  if (point) sendTapUp(point);
                }}
                onPointerCancel={(event) => {
                  touch.current.up(event.pointerId, { x: event.clientX, y: event.clientY }, true);
                  panStart.current = null; pointerDown.current = false; touchGesturePoint.current = null;
                  if (longPressTimer.current) { window.clearTimeout(longPressTimer.current); longPressTimer.current = null; }
                  longPressRef.current = "none";
                  touchStartRef.current = null;
                  touchDownAtRef.current = 0;
                }}
                onLostPointerCapture={(event) => {
                  touch.current.up(event.pointerId, { x: event.clientX, y: event.clientY }, true);
                  if (longPressTimer.current) { window.clearTimeout(longPressTimer.current); longPressTimer.current = null; }
                  longPressRef.current = "none";
                  touchStartRef.current = null;
                  touchDownAtRef.current = 0;
                }}
                onWheel={(event) => {
                  // Pinch / Cmd+wheel is local picture zoom, not a remote scroll.
                  if (event.ctrlKey || event.metaKey || !hasControl || panMode) return;
                  const point = pointerCoordinates(event);
                  if (point) sendInput({ kind: "pointer", action: "wheel", ...point, deltaX: event.deltaX, deltaY: event.deltaY });
                }}
                onKeyDown={handleRemoteKeyDown}
                onKeyUp={handleRemoteKeyUp}
              >
                <img src={frameSrc} alt={selected?.title || "浏览器实时画面"} draggable={false} decoding="async" />
                <video
                  ref={webrtcVideoRef}
                  className={`browser-live-video ${videoVisible ? "is-live" : ""}`}
                  aria-label={isDesktop ? "桌面实时视频流" : "浏览器实时视频流"}
                  autoPlay
                  playsInline
                  muted
                />
                <canvas ref={compoundCanvasRef} className="browser-live-compound" aria-hidden="true"
                  style={{ display: videoVisible ? "block" : "none", visibility: "hidden" }} />
                {touchDeckLayout === "portrait" && <span ref={pointerHalo} className="browser-live-trackpad__halo" aria-hidden="true" />}
                <canvas ref={cursorCanvasRef} className="browser-live-compound browser-live-cursor" aria-hidden="true" style={{ display: videoVisible ? "block" : "none", visibility: "hidden" }} />
                {pendingQuality && (
                  <div className="browser-live-quality-pending" role="status">
                    <LoaderCircle size={13} className="spin" aria-hidden="true" />
                    正在切换至{QUALITY_LABELS[pendingQuality] ?? pendingQuality}画质…
                  </div>
                )}
              </div>
            ) : (
              <div className="browser-live-empty">
                {(loading || selected?.availability === "starting") ? <LoaderCircle size={22} className="spin" aria-hidden="true" /> : <MonitorUp size={24} aria-hidden="true" />}
                <strong>{loading ? (projection ? "正在连接桌面" : "正在连接浏览器") : emptyTitle}</strong>
                <span>{emptyDetail}</span>
                {!projection && desktopLocked && (
                  <div role="group" aria-label="锁屏远程操作" style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <button type="button" className="browser-live-control-button" disabled={!!systemBusy} onClick={() => void sendSystem("wake")}>
                      {systemBusy === "wake" ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Power size={14} aria-hidden="true" />}唤醒屏幕
                    </button>
                    {isWindowsDesktop && (
                      <button type="button" className="browser-live-control-button" disabled={unlockPending} onClick={() => { setUnlockError(null); setUnlockOpen(true); }}>
                        <LockOpen size={14} aria-hidden="true" />远程解锁
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {showTakeoverPrompt && (
              <button
                type="button"
                className="browser-live-takeover-prompt"
                aria-label={takeoverPending ? "正在开始控制远程桌面" : "点击画面开始控制远程桌面"}
                disabled={takeoverPending || !controllable || selected?.state !== "agent-controlled"}
                onClick={() => void requestControl()}
              >
                <span className="browser-live-takeover-card" aria-live="polite">
                  <span className="browser-live-takeover-icon" aria-hidden="true">
                    {takeoverPending ? <LoaderCircle size={20} className="spin" /> : <MousePointer2 size={20} />}
                  </span>
                  <span>
                    <strong>{takeoverPending ? "正在开始控制" : "点击画面开始控制"}</strong>
                    <small>
                      {takeoverPending
                        ? "正在把鼠标和键盘切换到你的设备"
                        : `当前画面只读，点击不会发送到${isDesktop ? " Mac" : "浏览器"}`}
                    </small>
                    {isDesktop && !takeoverPending && previewSize && !videoVisible && <small>只读预览 · {previewLabel}</small>}
                  </span>
                </span>
              </button>
            )}
          </div>
          {fullscreen && !projection && (
            <button type="button" className="browser-live-exit-fullscreen" onClick={() => void toggleFullscreen()}>
              <Minimize size={14} aria-hidden="true" />退出全屏
            </button>
          )}
          {hasControl && !panMode && (
            <div className="browser-live-control-cue">
              <MousePointer2 size={13} aria-hidden="true" />
              <span>{`当前输入会发送到${isDesktop ? computerLabel : "浏览器"}`}{isDesktop && desktopStreamLabel ? ` · ${desktopStreamLabel}` : ""}{isDesktop && remoteVideoDecoderLabel ? ` · ${remoteVideoDecoderLabel}` : ""}{pingMs != null ? ` · 控制 ${pingMs}ms` : ""}</span>
            </div>
          )}
        </div>

        {!fullscreen && <footer className="browser-live-footer">
          <div className="browser-live-location">
            <span className={`browser-live-status-dot is-${selected?.state ?? "idle"}`} aria-hidden="true" />
            <div>
              <strong>{statusLabel}</strong>
              <span title={selected?.url}>{selected?.capabilityError || (isDesktop
                ? showTakeoverPrompt
                  ? `点击画面开始控制后，单击和拖拽才会发送到${computerLabel}`
                  : `${computerLabel}屏幕`
                : selected?.url) || error || "等待可观看的直播会话"}</span>
            </div>
            {selected?.url && !isDesktop && <ExternalLink size={13} aria-hidden="true" />}
          </div>
          {selected && (hasControl ? (
            <button type="button" className="browser-live-control-button is-return" onClick={() => void returnControl()} disabled={controlPending}>
              {controlPending && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
              {isDesktop ? "结束控制" : "归还给 Agent"}
            </button>
          ) : (
            <button type="button" className="browser-live-control-button" onClick={() => void requestControl()} disabled={!controllable || controlPending || selected.state !== "agent-controlled" || selected.availability !== "ready"}>
              {controlPending && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
              {selected.controlledByAnotherViewer ? "其他设备操作中" : isDesktop ? "开始控制" : "接管浏览器"}
            </button>
          ))}
        </footer>}
        {(error ?? videoStallError) && <div className="browser-live-error" role="alert">{error ?? videoStallError}</div>}
      </section>
      {unlockOpen && (
        <div className="browser-live-unlock-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !unlockPending) {
            setUnlockOpen(false);
            setUnlockPassword("");
            setUnlockError(null);
          }
        }}>
          <form className="browser-live-unlock-dialog" role="dialog" aria-modal="true" aria-labelledby="browser-live-unlock-title" onSubmit={(event) => {
            event.preventDefault();
            void submitUnlock();
          }}>
            <div className="browser-live-unlock-heading">
              <LockOpen size={18} aria-hidden="true" />
              <strong id="browser-live-unlock-title">远程解锁 Windows</strong>
            </div>
            <label htmlFor="browser-live-unlock-password">Windows 密码或 PIN</label>
            <input
              id="browser-live-unlock-password"
              type="password"
              autoComplete="off"
              autoFocus
              maxLength={256}
              value={unlockPassword}
              disabled={unlockPending}
              onChange={(event) => setUnlockPassword(event.target.value)}
            />
            {unlockError && <p role="alert">{unlockError}</p>}
            <div className="browser-live-unlock-actions">
              <button type="button" className="browser-live-control-button is-return" disabled={unlockPending} onClick={() => {
                setUnlockOpen(false);
                setUnlockPassword("");
                setUnlockError(null);
              }}>取消</button>
              <button type="submit" className="browser-live-control-button" disabled={unlockPending || !unlockPassword}>
                {unlockPending && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
                解锁
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
  return embedded ? content : createPortal(content, document.body);
}
