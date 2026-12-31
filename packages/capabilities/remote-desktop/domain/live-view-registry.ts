import type {
  LiveViewAvailability,
  LiveViewDisplayOption,
  LiveViewInput,
  LiveViewPeer,
  LiveViewSessionView,
  LiveViewOwnershipState,
  LiveViewSource,
  LiveViewTransport,
  LiveViewViewport,
} from "./entities.js";
import type { RemoteAudioCapabilities } from "./remote-audio.js";
import { RemoteDirectInputPolicy, type RemoteDirectPointer, type RemoteInputContext } from './input/remote-direct-input.js';
import { RemoteReliableInputLedger } from './input/remote-reliable-input.js';

const OWNERSHIP_STATES = new Set<LiveViewOwnershipState>([
  "agent-controlled", "handoff-requested", "user-controlled", "return-requested", "resyncing",
]);
const SOURCES = new Set<LiveViewSource>(["ego-browser", "codex-browser", "desktop"]);
const AVAILABILITY_STATES = new Set<LiveViewAvailability>(["starting", "ready", "unavailable"]);
const MAX_FRAME_BYTES = 640 * 1024;

interface LiveFrame {
  [key: string]: unknown;
  type: "browser:frame";
  sessionId: string;
  sequence: number;
  data: Uint8Array;
  mime: "image/jpeg";
  viewport: LiveViewViewport | null;
  title: string;
  url: string;
  timestamp: number;
}

interface LiveSession {
  id: string;
  userId: string;
  producerId: string;
  producer: LiveViewPeer;
  watchers: Set<LiveViewPeer>;
  controllerId: string | null;
  controller: LiveViewPeer | null;
  controlEpoch: number;
  directInput?: { controllerId: string; epoch: number; version: number; policy: RemoteDirectInputPolicy };
  reliableInputs?: Map<string, { context: RemoteInputContext; ledger: RemoteReliableInputLedger<LiveViewInput & { mobile?: boolean }, Record<string, unknown> | null> }>;
  latestFrame: LiveFrame | null;
  frameSequence: number;
  createdAt: number;
  backend: LiveViewSource;
  browserSessionId?: string;
  agentSessionId?: string;
  title: string;
  url: string;
  viewport: LiveViewViewport | null;
  transport: LiveViewTransport;
  availability: LiveViewAvailability;
  capabilityError?: string;
  capabilityErrorCode?: string;
  state: LiveViewOwnershipState;
  online: boolean;
  updatedAt: number;
  displays: LiveViewDisplayOption[] | null;
  platform?: string;
  audioCapabilities?: RemoteAudioCapabilities;
  qualityState?: Record<string, unknown>;
}

export interface PublishLiveSession {
  sessionId: unknown;
  backend: unknown;
  browserSessionId?: unknown;
  agentSessionId?: unknown;
  title?: unknown;
  url?: unknown;
  viewport?: unknown;
  transport?: unknown;
  state?: unknown;
  availability?: unknown;
  capabilityError?: unknown;
  capabilityErrorCode?: unknown;
  displays?: unknown;
  platform?: unknown;
  audioCapabilities?: unknown;
}

export interface UpdateLiveSessionAvailability {
  availability: LiveViewAvailability;
  capabilityError?: string;
  capabilityErrorCode?: string;
  clearFrame?: boolean;
}

function domainError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function requiredString(value: unknown, name: string, maxLength = 160): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized.length > maxLength) throw domainError(`invalid ${name}`, "EINVAL");
  return normalized;
}

function optionalString(value: unknown, maxLength = 160): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}

function defaultTitle(source: LiveViewSource): string {
  return source === "desktop" ? "桌面屏幕" : "浏览器";
}

function view(session: LiveSession, peer?: LiveViewPeer): LiveViewSessionView {
  return {
    id: session.id,
    backend: session.backend,
    browserSessionId: session.browserSessionId,
    agentSessionId: session.agentSessionId,
    title: session.title,
    url: session.url,
    viewport: session.viewport,
    transport: session.transport,
    availability: session.availability,
    capabilityError: session.capabilityError,
    capabilityErrorCode: session.capabilityErrorCode,
    state: session.state,
    online: session.online,
    frameSequence: session.frameSequence,
    updatedAt: session.updatedAt,
    viewerCount: session.watchers.size,
    isController: session.controllerId === peer?.id,
    controlledByAnotherViewer: Boolean(session.controllerId && session.controllerId !== peer?.id),
    displays: session.displays,
    platform: session.platform,
    audioCapabilities: session.audioCapabilities,
  };
}

export class LiveViewRegistry {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly peers = new Set<LiveViewPeer>();
  private inputTokenSequence = 0;
  private readonly pendingInputResults = new Map<number, { sessionId: string; resolve: (value: Record<string, unknown> | null) => void }>();

  constructor(private readonly now: () => number = () => Date.now(), private readonly inputResultTimeoutMs = 400) {}

  connect(peer: LiveViewPeer): void {
    this.peers.add(peer);
  }

  list(peer: LiveViewPeer): LiveViewSessionView[] {
    return [...this.sessions.values()]
      .filter((session) => session.userId === peer.userId)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map((session) => view(session, peer));
  }

  publish(peer: LiveViewPeer, input: PublishLiveSession): LiveViewSessionView {
    const id = requiredString(input.sessionId, "sessionId", 120);
    const backend = requiredString(input.backend, "backend", 40) as LiveViewSource;
    if (!SOURCES.has(backend)) throw domainError("unsupported live source", "EBACKEND");
    const existing = this.sessions.get(id);
    if (existing && existing.producerId !== peer.id) throw domainError("browser session already has a producer", "ESESSIONOWNED");
    const timestamp = this.now();
    const session: LiveSession = existing ?? {
      id,
      userId: peer.userId,
      producerId: peer.id,
      producer: peer,
      watchers: new Set(),
      controllerId: null,
      controller: null,
      controlEpoch: 0,
      latestFrame: null,
      frameSequence: 0,
      createdAt: timestamp,
      backend,
      title: defaultTitle(backend),
      url: "",
      viewport: null,
      transport: "cdp-jpeg-ws",
      availability: "starting",
      state: "agent-controlled",
      online: true,
      updatedAt: timestamp,
      displays: null,
    };
    session.backend = backend;
    session.browserSessionId = optionalString(input.browserSessionId, 160);
    session.agentSessionId = optionalString(input.agentSessionId, 240);
    session.title = optionalString(input.title, 300) ?? session.title;
    session.url = optionalString(input.url, 2_048) ?? session.url;
    session.viewport = normalizeViewport(input.viewport) ?? session.viewport;
    session.transport = input.transport === "webrtc" ? "webrtc" : "cdp-jpeg-ws";
    session.displays = normalizeDisplays(input.displays);
    session.platform = optionalString(input.platform, 20) ?? session.platform;
    session.audioCapabilities = normalizeAudioCapabilities(input.audioCapabilities);
    session.availability = AVAILABILITY_STATES.has(input.availability as LiveViewAvailability)
      ? input.availability as LiveViewAvailability
      : session.availability;
    session.capabilityError = optionalString(input.capabilityError, 500);
    session.capabilityErrorCode = optionalString(input.capabilityErrorCode, 80);
    if (session.availability !== "unavailable") {
      session.capabilityError = undefined;
      session.capabilityErrorCode = undefined;
    }
    session.state = OWNERSHIP_STATES.has(input.state as LiveViewOwnershipState)
      ? input.state as LiveViewOwnershipState
      : session.state;
    if (session.state !== 'user-controlled' || session.availability !== 'ready') this.invalidateDirectInput(session);
    session.online = true;
    session.producer = peer;
    session.producerId = peer.id;
    session.updatedAt = timestamp;
    this.sessions.set(id, session);
    peer.producerSessionIds.add(id);
    this.announce(session, "browser:session");
    return view(session, peer);
  }

  updateFrame(peer: LiveViewPeer, input: Record<string, unknown>): { accepted: true; sequence: number } {
    const session = this.requireProducer(peer, input.sessionId);
    const data = input.data;
    if (!(data instanceof Uint8Array) || data.byteLength < 16 || data.byteLength > MAX_FRAME_BYTES) {
      throw domainError("browser frame is outside the allowed size", "EFRAME");
    }
    const sequence = Number.isSafeInteger(input.sequence) && Number(input.sequence) > session.frameSequence
      ? Number(input.sequence)
      : session.frameSequence + 1;
    session.frameSequence = sequence;
    session.title = optionalString(input.title, 300) ?? session.title;
    session.url = optionalString(input.url, 2_048) ?? session.url;
    session.viewport = normalizeViewport(input.viewport) ?? session.viewport;
    session.updatedAt = this.now();
    session.latestFrame = { type: "browser:frame", sessionId: session.id, sequence, data, mime: "image/jpeg", viewport: session.viewport, title: session.title, url: session.url, timestamp: session.updatedAt };
    const becameReady = session.availability !== "ready";
    session.availability = "ready";
    session.capabilityError = undefined;
    session.capabilityErrorCode = undefined;
    if (becameReady) this.announce(session, "browser:state");
    for (const watcher of session.watchers) watcher.send(session.latestFrame);
    return { accepted: true, sequence };
  }

  updateAvailability(
    peer: LiveViewPeer,
    sessionId: unknown,
    input: UpdateLiveSessionAvailability,
  ): LiveViewSessionView {
    const session = this.requireProducer(peer, sessionId);
    if (!AVAILABILITY_STATES.has(input.availability)) throw domainError("invalid live availability", "EINVAL");
    session.availability = input.availability;
    if (session.availability !== 'ready') this.invalidateDirectInput(session);
    session.capabilityError = optionalString(input.capabilityError, 500);
    session.capabilityErrorCode = optionalString(input.capabilityErrorCode, 80);
    if (input.availability !== "unavailable") {
      session.capabilityError = undefined;
      session.capabilityErrorCode = undefined;
    }
    if (input.clearFrame) session.latestFrame = null;
    session.updatedAt = this.now();
    this.announce(session, "browser:state");
    return view(session, peer);
  }

  watch(peer: LiveViewPeer, sessionId: unknown): LiveViewSessionView {
    const session = this.requireVisible(peer, sessionId);
    // Re-watching the session this peer already watches (e.g. a viewer's
    // refresh button) just re-delivers the latest frame; the full unwatch path
    // would surrender the controller role mid-session.
    if (peer.watchedSessionId === session.id && session.watchers.has(peer)) {
      if (session.latestFrame) queueMicrotask(() => peer.send(session.latestFrame!));
      if (session.qualityState) peer.send({ type: "browser:webrtc", sessionId: session.id, data: session.qualityState });
      return view(session, peer);
    }
    this.unwatch(peer);
    session.watchers.add(peer);
    peer.watchedSessionId = session.id;
    session.updatedAt = this.now();
    if (session.latestFrame) queueMicrotask(() => peer.send(session.latestFrame!));
    this.announce(session, "browser:state");
    if (session.qualityState) peer.send({ type: "browser:webrtc", sessionId: session.id, data: session.qualityState });
    return view(session, peer);
  }

  unwatch(peer: LiveViewPeer): { unwatched: boolean } {
    const id = peer.watchedSessionId;
    if (!id) return { unwatched: false };
    const session = this.sessions.get(id);
    if (session) {
      session.watchers.delete(peer);
      if (session.controllerId === peer.id) this.releaseController(session, "controller-disconnected");
      this.announce(session, "browser:state");
    }
    peer.watchedSessionId = null;
    return { unwatched: true };
  }

  takeOver(peer: LiveViewPeer, sessionId: unknown): LiveViewSessionView {
    const session = this.requireVisible(peer, sessionId);
    if (!session.online) throw domainError("browser producer is offline", "EOFFLINE");
    if (session.availability !== "ready") throw domainError(session.capabilityError || "browser live stream is not ready", "ECAPABILITY");
    if (session.controllerId && session.controllerId !== peer.id) throw domainError("browser is controlled by another viewer", "EWRITELOCK");
    if (session.controllerId === peer.id && session.state !== "agent-controlled") return view(session, peer);
    session.watchers.add(peer);
    peer.watchedSessionId = session.id;
    session.controllerId = peer.id;
    session.controlEpoch += 1; this.invalidateDirectInput(session);
    session.controller = peer;
    session.state = "handoff-requested";
    session.updatedAt = this.now();
    session.producer.send({ type: "browser:takeover-requested", sessionId: session.id });
    this.announce(session, "browser:state");
    return view(session, peer);
  }

  returnControl(peer: LiveViewPeer, sessionId: unknown): LiveViewSessionView {
    const session = this.requireVisible(peer, sessionId);
    if (session.controllerId !== peer.id) throw domainError("only the active controller can return control", "EWRITELOCK");
    if (session.state === "return-requested" || session.state === "resyncing") return view(session, peer);
    session.state = "return-requested";
    session.controlEpoch += 1; this.invalidateDirectInput(session);
    session.updatedAt = this.now();
    session.producer.send({ type: "browser:return-requested", sessionId: session.id });
    this.announce(session, "browser:state");
    return view(session, peer);
  }

  /** Pointer releases return hit tests; committed text waits for dispatch so
   *  a paste failure can be retried without losing the local text. */
  input(peer: LiveViewPeer, sessionId: unknown, rawInput: unknown): Promise<Record<string, unknown> | null> {
    const session = this.requireVisible(peer, sessionId);
    if (session.controllerId !== peer.id || session.state !== "user-controlled") throw domainError("browser is read-only", "EWRITELOCK");
    const input = { ...normalizeInput(rawInput),
      ...((rawInput as Record<string, unknown>).mobile === true ? { mobile: true } : {}) };
    const stamp = (rawInput as Record<string, unknown>).direct as { stream?: string; sequence?: number; index?: number } | undefined;
    if (stamp?.index !== undefined) {
      const lease = session.reliableInputs?.get(String(stamp.stream));
      if (!lease || lease.context.controllerId !== peer.id || lease.context.epoch !== session.controlEpoch)
        return Promise.reject(domainError('输入会话已过期', 'ESTALE'));
      return lease.ledger.offer(stamp.index, stamp.sequence!, JSON.stringify(input), input);
    }
    // Hover sent before the viewer receives its input stream can arrive after
    // negotiation. The new stream owns movement now; do not let an unstamped
    // position revoke its reliable ledger or cross a click/drag barrier.
    if (session.directInput?.version === 2 && !stamp
      && input.kind === "pointer" && input.action === "move" && !input.probe) return Promise.resolve(null);
    if (session.directInput && !session.directInput.policy.acceptReliable(stamp)) {
      // Legacy or stale reliable traffic invalidates the lossy stream; it never bypasses the reliable action.
      this.invalidateDirectInput(session);
    }
    return this.dispatchInput(session, input);
  }

  private dispatchInput(session: LiveSession, input: LiveViewInput, awaitDispatch = false, context?: RemoteInputContext): Promise<Record<string, unknown> | null> {
    const committedText = input.kind === "key" && Boolean(input.text) && !input.key && !input.code;
    if (!awaitDispatch && !committedText && (input.kind !== "pointer" || input.action !== "up" && !input.probe)) {
      session.producer.send({ type: "browser:input", sessionId: session.id, input });
      return Promise.resolve(null);
    }
    const token = ++this.inputTokenSequence;
    const reply = new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingInputResults.delete(token);
        resolve(committedText ? { error: "电脑未确认文字输入，请检查输入框后再重试" }
          : awaitDispatch ? { error: '电脑未确认输入，执行结果不确定，请检查远端状态', uncertain: true } : null);
      }, committedText ? Math.max(5_000, this.inputResultTimeoutMs) : awaitDispatch ? Math.max(1000, this.inputResultTimeoutMs) : this.inputResultTimeoutMs);
      this.pendingInputResults.set(token, { sessionId: session.id, resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      } });
    });
    session.producer.send({ type: "browser:input", sessionId: session.id, input, token, ...(context ? { reliableContext: context } : {}) });
    return reply;
  }

  /** Asks the producer to switch its capture display (multi-display Macs). */
  setDisplay(peer: LiveViewPeer, sessionId: unknown, displayId: unknown): LiveViewSessionView {
    const session = this.requireVisible(peer, sessionId);
    this.requireCaptureAdjustment(session, peer);
    if (!session.displays?.some((item) => item.id === displayId)) throw domainError("unknown display", "EINVAL");
    session.producer.send({ type: "browser:set-display", sessionId: session.id, displayId });
    return view(session, peer);
  }

  /** Resolves a pending input() reply with the producer's dispatch result. */
  inputResult(peer: LiveViewPeer, sessionId: unknown, token: unknown, result: unknown): { delivered: boolean } {
    const session = this.requireProducer(peer, sessionId);
    if (!Number.isSafeInteger(token)) return { delivered: false };
    const pending = this.pendingInputResults.get(Number(token));
    this.pendingInputResults.delete(Number(token));
    if (!pending || pending.sessionId !== session.id) return { delivered: false };
    pending.resolve(result && typeof result === "object" ? result as Record<string, unknown> : null);
    return { delivered: true };
  }

  /** Relays WebRTC signaling (offer/answer/ICE) from the controller to the producer. */
  webrtcFromViewer(peer: LiveViewPeer, sessionId: unknown, data: Record<string, unknown>): { accepted: boolean } {
    const session = this.requireVisible(peer, sessionId);
    if (data.kind === "quality") this.requireCaptureAdjustment(session, peer);
    else if (session.controllerId !== peer.id) throw domainError("browser is read-only", "EWRITELOCK");
    session.producer.send({ type: "browser:webrtc", sessionId: session.id, data,
      controllerId: peer.id, controlEpoch: session.controlEpoch });
    return { accepted: true };
  }

  /** The producer binds a transport stream to the currently authenticated control lease. */
  enableDirectInput(peer: LiveViewPeer, sessionId: unknown, context: RemoteInputContext): boolean {
    const session = this.requireProducer(peer, sessionId);
    if (!context || typeof context.stream !== 'string' || context.stream.length < 16 || context.stream.length > 64
      || session.controllerId !== context.controllerId || session.controlEpoch !== context.epoch
      || session.state !== 'user-controlled' || !session.online || session.availability !== 'ready') return false;
    this.invalidateDirectInput(session);
    const policy = new RemoteDirectInputPolicy(context.stream);
    session.directInput = { controllerId: context.controllerId, epoch: context.epoch, version: context.version ?? 1, policy };
    if (context.version === 2) {
      session.reliableInputs ??= new Map();
      const ledger = new RemoteReliableInputLedger<LiveViewInput & { mobile?: boolean }, Record<string, unknown> | null>(async (input, sequence) => {
        if (!this.isDirectInputActive(peer, sessionId, context) || !policy.acceptReliable({ stream: context.stream, sequence }))
          throw domainError('输入会话已切换或控制已归还', 'ESTALE');
        return this.dispatchInput(session, input, true, context);
      }, this.now);
      session.reliableInputs.set(context.stream, { context, ledger });
      while (session.reliableInputs.size > 4) session.reliableInputs.delete(session.reliableInputs.keys().next().value!);
    }
    return true;
  }

  directReliableInput(peer: LiveViewPeer, sessionId: unknown, context: RemoteInputContext,
    message: { stream: string; sequence: number; index: number; input: unknown }): Promise<Record<string, unknown> | null> {
    const session = this.requireProducer(peer, sessionId);
    if (!context || message?.stream !== context.stream || !this.isDirectInputActive(peer, sessionId, context)
      || session.directInput?.version !== 2 || !session.controller) return Promise.reject(domainError('输入控制已失效', 'ESTALE'));
    const raw = message.input && typeof message.input === 'object' && !Array.isArray(message.input)
      ? message.input as Record<string, unknown> : {};
    return this.input(session.controller, sessionId, { ...raw, direct: { stream: context.stream, sequence: message.sequence, index: message.index } });
  }

  directPointerInput(peer: LiveViewPeer, sessionId: unknown, context: { controllerId: string; epoch: number; stream: string }, message: RemoteDirectPointer): boolean {
    const session = this.requireProducer(peer, sessionId), binding = session.directInput;
    if (!binding || session.controllerId !== context.controllerId || binding.controllerId !== context.controllerId
      || session.controlEpoch !== context.epoch || binding.epoch !== context.epoch
      || context.stream !== binding.policy.stream || session.state !== 'user-controlled'
      || !session.online || session.availability !== 'ready' || !binding.policy.acceptMove(message)) return false;
    session.producer.send({ type: 'browser:input', sessionId: session.id, directMove: true,
      directContext: context, input: { kind: 'pointer', action: 'move', x: message.x, y: message.y,
        button: 'left', mobile: message.mobile === true } });
    return true;
  }

  isDirectInputActive(peer: LiveViewPeer, sessionId: unknown, context: { controllerId: string; epoch: number; stream: string }): boolean {
    const session = this.requireProducer(peer, sessionId), binding = session.directInput;
    return Boolean(binding && session.controllerId === context.controllerId && session.controlEpoch === context.epoch
      && binding.epoch === context.epoch && binding.policy.stream === context.stream
      && session.state === 'user-controlled' && session.online && session.availability === 'ready');
  }

  /** Relays WebRTC signaling from the producer back to the active controller. */
  webrtcFromProducer(peer: LiveViewPeer, sessionId: unknown, data: Record<string, unknown>): { delivered: boolean } {
    const session = this.requireProducer(peer, sessionId);
    if (data.kind === "quality-state") {
      session.qualityState = data;
      for (const watcher of session.watchers) watcher.send({ type: "browser:webrtc", sessionId: session.id, data });
      return { delivered: session.watchers.size > 0 };
    }
    if (!session.controller) return { delivered: false };
    session.controller.send({ type: "browser:webrtc", sessionId: session.id, data });
    return { delivered: true };
  }

  producerState(peer: LiveViewPeer, sessionId: unknown, state: unknown): LiveViewSessionView {
    const session = this.requireProducer(peer, sessionId);
    if (!OWNERSHIP_STATES.has(state as LiveViewOwnershipState)) throw domainError("invalid browser ownership state", "EINVAL");
    if (state === "user-controlled" && !session.controllerId) throw domainError("no viewer requested control", "EINVAL");
    session.state = state as LiveViewOwnershipState;
    if (state === "agent-controlled") {
      session.controlEpoch += 1; this.invalidateDirectInput(session);
      session.controllerId = null;
      session.controller = null;
    }
    session.updatedAt = this.now();
    this.announce(session, "browser:state");
    return view(session, peer);
  }

  close(peer: LiveViewPeer, sessionId: unknown): void {
    const session = this.requireProducer(peer, sessionId);
    this.invalidateDirectInput(session);
    for (const connectedPeer of this.peers) {
      if (connectedPeer.userId !== session.userId) continue;
      connectedPeer.send({ type: "browser:closed", session: view(session, connectedPeer), reason: "producer-closed" });
      if (connectedPeer.watchedSessionId === session.id) connectedPeer.watchedSessionId = null;
    }
    peer.producerSessionIds.delete(session.id);
    this.sessions.delete(session.id);
  }

  disconnect(peer: LiveViewPeer): void {
    this.unwatch(peer);
    for (const id of peer.producerSessionIds) {
      const session = this.sessions.get(id);
      if (!session || session.producerId !== peer.id) continue;
      for (const connectedPeer of this.peers) {
        if (connectedPeer.userId !== session.userId) continue;
        connectedPeer.send({ type: "browser:closed", session: view(session, connectedPeer), reason: "producer-disconnected" });
        if (connectedPeer.watchedSessionId === session.id) connectedPeer.watchedSessionId = null;
      }
      this.invalidateDirectInput(session);
      this.sessions.delete(id);
    }
    peer.producerSessionIds.clear();
    this.peers.delete(peer);
  }

  private announce(session: LiveSession, type: string): void {
    for (const connectedPeer of this.peers) {
      if (connectedPeer.userId === session.userId) connectedPeer.send({ type, session: view(session, connectedPeer) });
    }
  }

  private releaseController(session: LiveSession, reason: string): void {
    if (!session.controllerId) return;
    session.controllerId = null;
    session.controlEpoch += 1; this.invalidateDirectInput(session);
    session.controller = null;
    session.state = "return-requested";
    session.updatedAt = this.now();
    session.producer.send({ type: "browser:return-requested", sessionId: session.id, reason });
  }

  private invalidateDirectInput(session: LiveSession): void {
    session.directInput = undefined;
    for (const lease of session.reliableInputs?.values() ?? []) lease.ledger.close();
  }

  private requireVisible(peer: LiveViewPeer, rawId: unknown): LiveSession {
    const id = requiredString(rawId, "sessionId", 120);
    const session = this.sessions.get(id);
    if (!session || session.userId !== peer.userId) throw domainError("browser session not found", "ENOENT");
    return session;
  }

  private requireCaptureAdjustment(session: LiveSession, peer: LiveViewPeer): void {
    if (!session.online || (session.controllerId !== null && session.controllerId !== peer.id) || !session.watchers.has(peer)) {
      throw domainError("browser is read-only", "EWRITELOCK");
    }
  }

  private requireProducer(peer: LiveViewPeer, rawId: unknown): LiveSession {
    const session = this.requireVisible(peer, rawId);
    if (session.producerId !== peer.id) throw domainError("browser producer mismatch", "EWRITELOCK");
    return session;
  }
}

function normalizeViewport(value: unknown): LiveViewViewport | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  const width = Math.floor(Number(candidate.width));
  const height = Math.floor(Number(candidate.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 || width > 10_000 || height > 10_000) return null;
  return { width, height, deviceScaleFactor: Math.max(0.1, Math.min(8, Number(candidate.deviceScaleFactor) || 1)) };
}

const MAX_PUBLISHED_DISPLAYS = 4;

function normalizeDisplays(value: unknown): LiveViewDisplayOption[] | null {
  if (!Array.isArray(value)) return null;
  const list = value.slice(0, MAX_PUBLISHED_DISPLAYS).map((item) => {
    if (!item || typeof item !== "object") return null;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.id !== "string" || !candidate.id || candidate.id.length > 40) return null;
    if (typeof candidate.label !== "string" || !candidate.label || candidate.label.length > 60) return null;
    return { id: candidate.id, label: candidate.label, primary: candidate.primary === true, selected: candidate.selected === true };
  }).filter((item): item is LiveViewDisplayOption => item !== null);
  // A choice is only worth exposing when there is something to switch between.
  return list.length > 1 ? list : null;
}

function normalizeAudioCapabilities(value: unknown): RemoteAudioCapabilities | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const keys: Array<keyof RemoteAudioCapabilities> = [
    "fullDuplex", "systemAudio", "microphonePlayback", "selfPlaybackExclusion",
  ];
  if (!keys.every((key) => typeof candidate[key] === "boolean")) return undefined;
  return {
    fullDuplex: candidate.fullDuplex as boolean,
    systemAudio: candidate.systemAudio as boolean,
    microphonePlayback: candidate.microphonePlayback as boolean,
    selfPlaybackExclusion: candidate.selfPlaybackExclusion as boolean,
  };
}

function normalizeInput(value: unknown): LiveViewInput {
  if (!value || typeof value !== "object") throw domainError("invalid browser input", "EINVAL");
  const input = value as Record<string, unknown>;
  if (input.kind === "pointer") {
    const x = Number(input.x);
    const y = Number(input.y);
    const action = ["down", "up", "move", "wheel"].includes(String(input.action))
      ? input.action as "down" | "up" | "move" | "wheel"
      : null;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1 || !action) throw domainError("invalid pointer input", "EINVAL");
    const clickCount = Number(input.click);
    return { kind: "pointer", action, x, y, ...(action === "move" && input.probe === true ? { probe: true } : {}), button: ["left", "right", "middle"].includes(String(input.button)) ? input.button as "left" | "right" | "middle" : "left", deltaX: Math.max(-2_000, Math.min(2_000, Number(input.deltaX) || 0)), deltaY: Math.max(-2_000, Math.min(2_000, Number(input.deltaY) || 0)), ...(Number.isSafeInteger(clickCount) && clickCount >= 2 && clickCount <= 3 ? { click: clickCount } : {}) };
  }
  if (input.kind === "key") {
    const allowedModifiers = new Set(["Alt", "Control", "Meta", "Shift"] as const);
    const text = typeof input.text === "string" ? input.text : "";
    if (text.length > 2_000) throw domainError("text input is too long", "EINVAL");
    return { kind: "key", action: input.action === "up" ? "up" : "down", key: optionalString(input.key, 40) ?? "", code: optionalString(input.code, 40) ?? "", text, modifiers: Array.isArray(input.modifiers) ? input.modifiers.filter((item): item is "Alt" | "Control" | "Meta" | "Shift" => allowedModifiers.has(item as never)).slice(0, 4) : [] };
  }
  throw domainError("unsupported browser input", "EINVAL");
}
