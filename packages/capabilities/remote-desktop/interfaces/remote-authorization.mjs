import { WindowsRemoteHelper } from '../infrastructure/helpers/windows-helper.mjs';
import { WindowsSystemBridge } from '../infrastructure/media/windows-system-bridge.mjs';
import { MacOSDisplayBridge } from '../infrastructure/media/macos-display-bridge.mjs';
import { RemoteWebrtcVideo } from '../infrastructure/media/webrtc-video.mjs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { RemoteHelper } from '../infrastructure/helpers/helper-manager.mjs';
import { PRIMARY_DESKTOP_LIVE_ID, RemoteAudioSession, RemoteInputCoalescer } from '@agent/remote-desktop';
import { logGlobal } from '../infrastructure/helpers/log.mjs';
import { parseProducerRemoteVideoSignal } from '../application/remote-video-signal.mjs';
import { runTrackpadSystemGesture } from '../infrastructure/media/trackpad-system-gestures.mjs';

const CAPTURE_RETRY_DELAY_MS = 3000;
const MAX_CAPTURE_FAILURES = 3;
const CAPTURE_HEALTHY_RESET_MS = 30_000;
const SCREEN_PERMISSION_REQUIRED = '请先授予屏幕录制权限';
const ACCESSIBILITY_PERMISSION_REQUIRED = '请在电脑的远程授权中授予辅助功能权限';

const FULL_DUPLEX_AUDIO = Object.freeze({
  fullDuplex: true,
  systemAudio: true,
  microphonePlayback: true,
  selfPlaybackExclusion: true,
});
const NO_REMOTE_AUDIO = Object.freeze({
  fullDuplex: false,
  systemAudio: false,
  microphonePlayback: false,
  selfPlaybackExclusion: false,
});

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function remoteAudioCapabilities(platform = process.platform, release = os.release()) {
  if (platform === 'darwin') return Number(release.split('.')[0]) >= 23 ? FULL_DUPLEX_AUDIO : undefined;
  if (platform === 'win32') {
    const [, , build] = release.split('.').map(Number);
    return Number.isFinite(build) && build >= 20348 ? FULL_DUPLEX_AUDIO : undefined;
  }
  return undefined;
}

export function isLocalAuthorizationRequest(req) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return false;
  if (Object.keys(req.headers).some((key) => /^(forwarded|x-forwarded-|cf-|x-real-ip)/i.test(key))) return false;
  try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(`http://${req.headers.host}`).hostname); } catch { return false; }
}

export function supportsRemoteDesktop(platform = process.platform, arch = process.arch, release = os.release()) {
  const major = Number(release.split('.')[0]);
  return (platform === 'darwin' && arch === 'arm64' && major >= 23)
    || (platform === 'win32' && arch === 'x64' && major >= 10);
}

/** @typedef {{readEnabled(): Promise<boolean>, writeEnabled(enabled: boolean): Promise<void>}} AuthorizationStore */
export class RemoteAuthorization {
  /** @type {AuthorizationStore} */
  stateStore;
  constructor({ registry, userId, stateStore, platform = process.platform, helper = platform === 'win32' ? new WindowsRemoteHelper() : new RemoteHelper(), supported = supportsRemoteDesktop(platform), audioCapabilities = remoteAudioCapabilities(platform), intervalMs = 67, idleDelayMs = 3000, system = platform === 'win32' ? new WindowsSystemBridge() : null, display = platform === 'darwin' ? new MacOSDisplayBridge() : null, log = null, desktopControl = null }) {
    Object.assign(this, { registry, stateStore, helper, supported, audioCapabilities, intervalMs, idleDelayMs, platform, system, display, desktopControl });
    this.enabled = false; this.screen = false; this.accessibility = false; this.online = false; this.error = null; this.busy = false; this.sequence = 0; this.generation = 0;
    this.locked = null; this.unavailablePublished = null; this.viewerCount = 0; this.captureActive = false; this.idleTimer = null; this.controlState = null;
    this.microphoneFramesQueued = 0;
    this.selectedDisplayId = null;
    this.captureFailures = 0; this.captureHealthySince = null;
    this.sessionId = PRIMARY_DESKTOP_LIVE_ID;
    this.inputCoalescer = new RemoteInputCoalescer();
    this.peer = { id: `cli-remote:${randomUUID()}`, userId, producerSessionIds: new Set(), watchedSessionId: null, send: (event) => {
      const microphoneFrame = event.type === 'browser:webrtc' && event.data?.kind === 'audio-microphone';
      if (microphoneFrame && this.microphoneFramesQueued >= 4) return;
      if (microphoneFrame) this.microphoneFramesQueued += 1;
      const generation = this.switching ? -1 : this.generation;
      if (event.type === 'browser:input' && !event.directMove) this.video?.cancelPendingHover();
      const pointer = !event.reliableContext && event.type === 'browser:input' && event.input?.kind === 'pointer' && !event.input?.probe;
      const kind = pointer && event.input.action === 'move' ? 'hover' : pointer && event.input.action === 'down' ? 'down' : pointer && event.input.action === 'up' ? 'up' : 'barrier';
      const { replaced } = this.inputCoalescer.offer({ event, generation, microphoneFrame }, kind);
      if (replaced) {
        if (Number.isSafeInteger(replaced.event.token)) this.registry.inputResult(this.peer, this.sessionId, replaced.event.token, { coalesced: true });
        // The replaced slot already has a drain scheduled, even during a slow
        // native call. Don't append an empty Promise for every touch sample.
        return;
      }
      this.inputQueue = this.inputQueue.then(async () => {
        const entry = this.inputCoalescer.shift();
        if (!entry) return;
        try { await this.onEvent(entry.event, entry.generation); }
        finally { if (entry.microphoneFrame) this.microphoneFramesQueued = Math.max(0, this.microphoneFramesQueued - 1); }
      }).catch(error => { this.error = error.message; });
    } };
    this.inputQueue = Promise.resolve();
    // WebRTC signaling chain: a start waits for ICE gathering (a slow STUN
    // round trip on constrained networks), so it must never occupy the
    // serialized event queue — takeovers, returns and inputs would inherit
    // that delay. Events here keep their relative order.
    this.mediaChain = Promise.resolve();
    this.video = new RemoteWebrtcVideo({
      helper,
      onInput: (message, context) => {
        if (!context || !this.enabled || !this.online || this.switching
          || !this.registry.isDirectInputActive(this.peer, this.sessionId, context)) return 'unavailable';
        return this.registry.directPointerInput(this.peer, this.sessionId, context, message) ? 'accepted' : 'ignored';
      },
      onReliableInput: async (message, context) => {
        if (!context || !this.enabled || !this.online || this.switching) throw new Error('输入会话已切换');
        return this.registry.directReliableInput(this.peer, this.sessionId, context, message);
      },
      highProfile: platform === 'darwin',
      sessionId: this.sessionId,
      log,
      signal: data => {
        if (!this.enabled || !this.online) return;
        if (data.kind === 'offer' && data.inputStream) {
          const context = this.pendingDirectInput ? { ...this.pendingDirectInput, stream: data.inputStream } : undefined;
          if (!context || !this.registry.enableDirectInput(this.peer, this.sessionId, context)) {
            data = { ...data, inputStream: undefined, inputVersion: undefined };
          }
        }
        this.registry.webrtcFromProducer(this.peer, this.sessionId, data);
      },
    });
    this.audioSequence = 0;
    this.audioSession = new RemoteAudioSession(audioCapabilities ?? NO_REMOTE_AUDIO, { foreground: true, controller: false });
    this.unsubscribeAudio = this.helper.onAudio?.((frame) => {
      if (!this.enabled || !this.online || this.audioSession.getSnapshot().state !== 'live' || typeof frame?.data !== 'string') return;
      try {
        const signal = parseProducerRemoteVideoSignal({
          kind: 'audio-system',
          sequence: Number.isSafeInteger(frame.sequence) ? frame.sequence : ++this.audioSequence,
          sampleRate: frame.sampleRate,
          channels: frame.channels,
          data: frame.data,
        });
        this.registry.webrtcFromProducer(this.peer, this.sessionId, signal);
      } catch { /* Drop malformed native media without terminating the session. */ }
    }) ?? (() => {});
  }
  async initialize() {
    if (!this.supported) return;
    this.enabled = (await this.stateStore.readEnabled()) === true;
    this.registry.connect(this.peer);
    if (this.enabled) this.publishDormant();
    this.timer = setInterval(() => {
      const interactive = Date.now() - (this.lastInteractionAt || 0) < 4000;
      const videoOnly = this.viewerCount === 1 && this.video.connected && this.video.playbackHealthy;
      const previewInterval = videoOnly ? 2000 : interactive ? this.intervalMs : 200;
      if (this.enabled && this.captureActive && this.viewerCount > 0
        && Date.now() - (this.lastPreview || 0) >= previewInterval) void this.tick();
    }, this.intervalMs); this.timer.unref();
  }
  async status(local = true) {
    const unlock = this.platform === 'win32' && this.system ? await this.system.probe().then(p => p.available ? 'available' : 'missing').catch(() => 'missing') : 'unsupported';
    const component = local && ['darwin', 'win32'].includes(this.platform) ? await this.helper.describe?.() : undefined;
    return { local, platform: this.platform, supported: this.supported, installed: this.supported && await this.helper.available(), enabled: this.enabled, screen: this.screen, accessibility: this.accessibility, online: this.online, error: this.error, locked: this.locked, unlock, viewerCount: this.viewerCount, controlState: this.controlState, ...(component ? { component } : {}) };
  }
  /** Lock / wake / unlock entry point for paired remote viewers (`browser:system`). */
  async systemAction(action, { password, sessionId } = {}) {
    if (!['lock', 'wake', 'unlock'].includes(action)) throw new Error('未知系统操作');
    if (!this.enabled) throw new Error('请先在电脑上开启远程桌面共享');
    if (sessionId !== this.sessionId) throw new Error('远程桌面会话已失效，请刷新后重试');
    if (this.platform === 'darwin' && action === 'wake') {
      return this.wakeMacDisplay();
    }
    if (this.platform !== 'win32' || !this.system) throw new Error('远程锁屏和直接解锁目前仅支持 Windows 10/11 x64');
    if (action === 'lock') {
      await this.helper.start();
      return this.helper.request({ op: 'lock' });
    }
    // Wake goes through the user helper on an unlocked desktop; a locked
    // session needs the unlock service to inject input on the secure desktop.
    if (action === 'wake') {
      await this.helper.start().catch(() => {});
      const permissions = await this.helper.request({ op: 'status' }).catch(() => null);
      if (permissions && permissions.locked !== true) return this.helper.request({ op: 'wake' });
      const probe = await this.system.probe().catch(() => null);
      if (!probe?.available) throw new Error('远程解锁服务不可用，请在 Windows 电脑上运行 agentroam unlock-service install');
      return this.system.wake();
    }
    const result = await this.system.unlock(password);
    // Resume video capture promptly once the desktop comes back.
    this.lastPermissionCheck = 0; this.retryAt = 0;
    return result;
  }
  async wakeMacDisplay({ hold = false } = {}) {
    let result = null;
    let displayError = null;
    if (this.display) {
      try { result = hold ? await this.display.start() : await this.display.wake(); }
      catch (error) { displayError = error; }
    }
    try {
      await this.helper.start();
      result = await this.helper.request({ op: 'wake' });
    } catch (error) {
      if (!result) throw displayError || error;
    }
    return result || { ok: true };
  }
  async action(action, permission) {
    if (!this.supported) throw new Error('远程桌面支持 Windows 10/11 x64 和 macOS 14 及以上的 Apple Silicon 电脑');
    if (!['authorize', 'request-permission', 'enable', 'disable', 'recheck', 'restart'].includes(action)) throw new Error('未知远程授权操作');
    if (['authorize', 'request-permission'].includes(action) && this.platform === 'win32') throw new Error('Windows 请直接点击开启共享');
    if (['authorize', 'request-permission'].includes(action) && !['screen', 'accessibility'].includes(permission)) throw new Error('未知权限');
    // The CLI installation wizard requests OS permissions first. Browser
    // authorize calls retain their existing implicit-enable behavior.
    if (action === 'request-permission') {
      await this.helper.start();
      try {
        await this.helper.request({ op: 'authorize', permission });
        this.applyPermissions(await this.helper.request({ op: 'status' }));
        this.lastPermissionCheck = Date.now();
        if (this.enabled && !this.captureActive) this.publishDormant();
        return await this.status();
      } finally {
        if (!this.captureActive) await this.helper.stop();
      }
    }
    if (action === 'recheck') {
      await this.helper.start();
      const permissions = await this.helper.request({ op: 'status' });
      this.applyPermissions(permissions);
      this.lastPermissionCheck = Date.now();
      if (!this.captureActive) await this.helper.stop();
      if (this.enabled && !this.captureActive) this.publishDormant();
      return this.status();
    }
    this.generation += 1;
    this.lastPermissionCheck = 0;
    if (action === 'disable') {
      await this.stopSharing();
      logGlobal('info', 'remote-desktop', 'remote desktop sharing disabled', undefined, { action, sessionId: this.sessionId });
    } else {
      this.enabled = true; this.retryAt = 0;
      this.captureFailures = 0; this.captureHealthySince = null;
      await this.stateStore.writeEnabled(this.enabled);
      if (action === 'restart') { await this.video.stop(); await this.helper.stop(); }
      await this.helper.start();
      if (action === 'authorize') await this.helper.request({ op: 'authorize', permission });
      const permissions = await this.helper.request({ op: 'status' });
      this.applyPermissions(permissions); this.lastPermissionCheck = Date.now();
      logGlobal('info', 'remote-desktop', 'remote desktop sharing enabled', undefined, {
        action, platform: this.platform, screen: this.screen, accessibility: this.accessibility, locked: this.locked, sessionId: this.sessionId,
      });
      this.error = this.screen ? null : (permissions.error || (this.platform === 'win32' ? 'Windows 桌面暂不可用' : SCREEN_PERMISSION_REQUIRED));
      if (this.viewerCount > 0) {
        this.captureActive = true;
        await this.tick();
      } else {
        await this.helper.stop();
        this.publishDormant();
      }
    }
    return this.status();
  }
  async stopSharing() {
    this.enabled = false; this.captureActive = false; this.viewerCount = 0; this.controlState = null; this.bounds = null; this.clearIdleTimer();
    if (this.online) this.registry.close(this.peer, this.sessionId);
    this.online = false;
    const cleanup = Promise.allSettled([
      this.releaseInput(), this.video.stop(), this.stopAudio(), this.display?.stop?.(),
      this.helper.request({ op: 'stop-capture' }),
    ]);
    // Closing the helper also unblocks pending media requests. Do not await
    // tickPromise here: a terminal capture failure calls this from that tick.
    try {
      await Promise.all([this.stateStore.writeEnabled(this.enabled), this.helper.stop(), cleanup]);
    } finally {
      await this.activeDesktopInput?.catch(() => {});
      this.releaseViewerLease();
    }
  }
  tick() {
    if (this.tickPromise) return this.tickPromise;
    this.tickPromise = this.captureTick().finally(() => { this.tickPromise = null; });
    return this.tickPromise;
  }
  notePreviewAck(ackMs, viewportEdge) {
    if (this.viewerCount !== 1 || this.controlState !== 'agent-controlled' || !(ackMs >= 0)) return;
    const now = Date.now();
    if (ackMs > 300) this.previewBackoffUntil = now + 5000;
    this.previewAckAt = now;
    this.previewEdge = Number.isFinite(viewportEdge) ? Math.min(2560, Math.max(0, Math.round(viewportEdge))) : 0;
  }
  previewRefinementEdge(now) {
    if (this.video.tuning?.refinement === false || this.platform !== 'darwin' || this.viewerCount !== 1 || this.controlState !== 'agent-controlled'
      || this.video.connected || this.quality === 'smooth' || !this.lastFrameBytes || this.previewAttempted
      || !this.previewAckAt || now - this.previewAckAt > 3000 || now < this.previewBackoffUntil
      || !this.previewStableAt || now - this.previewStableAt < 600 || this.previewEdge <= 1280) return 0;
    return Math.min(this.quality === 'original' ? 2560 : 1920, this.previewEdge);
  }
  async captureTick() {
    if (this.switching || this.busy || !this.enabled || !this.captureActive || this.viewerCount < 1 || Date.now() < (this.retryAt || 0)) return;
    this.busy = true;
    const generation = this.generation;
    try {
      await this.helper.start();
      if (!this.enabled || generation !== this.generation) return;
      // Permissions need not be polled at the frame rate.
      if (!this.lastPermissionCheck || Date.now() - this.lastPermissionCheck > 2000) {
        const permissions = await this.helper.request({ op: 'status' });
        this.applyPermissions(permissions);
        this.lastPermissionCheck = Date.now();
        if (!this.screen) this.error = permissions.error || (this.platform === 'win32' ? '请在 Windows 上恢复已登录的普通桌面' : SCREEN_PERMISSION_REQUIRED);
      }
      if (!this.screen) {
        this.bounds = null; await this.releaseInput(); await this.video.stop();
        if (this.audioSession.getSnapshot().state !== 'idle') await this.stopAudio();
        // A locked Windows session keeps the CLI alive: keep the session card
        // visible (as unavailable) so a paired viewer can still wake or unlock
        // the machine instead of losing the entry point entirely.
        this.publishUnavailable(this.error, this.locked === true);
        return;
      }
      if (this.viewerCount === 1 && this.video.connected && this.video.playbackHealthy
        && Date.now() - (this.lastPreview || 0) < 2000) return;
      const interactive = Date.now() - (this.lastInteractionAt || 0) < 4000;
      const refineEdge = interactive ? 0 : this.previewRefinementEdge(Date.now());
      const frame = await this.helper.request({
        op: 'capture', maxEdge: refineEdge || (interactive ? 960 : 1280),
        maxBytes: (refineEdge ? 240 : interactive ? 64 : 128) * 1024,
        ...(this.platform === 'darwin' && this.selectedDisplayId ? { displayId: this.selectedDisplayId } : {}),
      });
      this.lastPreview = Date.now();
      if (!this.enabled || generation !== this.generation) return;
      if (refineEdge) {
        if (!this.previewRefinementEdge(Date.now())) return;
        this.previewAttempted = true;
      }
      this.publishFrame(frame, Boolean(refineEdge && frame.refined));
      this.error = null;
      this.captureHealthySince ??= Date.now();
      // A stream that emits one frame and then dies is still a retry loop.
      if (Date.now() - this.captureHealthySince >= CAPTURE_HEALTHY_RESET_MS) {
        this.captureFailures = 0; this.lastCaptureErrorLogged = null;
      }
    } catch (error) {
      if (generation !== this.generation) return;
      this.bounds = null; await this.releaseInput();
      this.captureFailures += 1; this.captureHealthySince = null;
      const userStopped = error.domain === 'com.apple.ScreenCaptureKit.SCStreamErrorDomain' && error.code === -3817;
      if (userStopped || this.captureFailures >= MAX_CAPTURE_FAILURES) {
        this.error = userStopped ? '屏幕共享已由电脑上的用户停止，请手动重新开启共享' : `屏幕采集反复失败，已停止共享，请手动重新开启：${error.message}`;
        logGlobal('warn', 'remote-desktop', 'desktop capture stopped', error, { sessionId: this.sessionId, userStopped, failures: this.captureFailures });
        this.generation += 1;
        await this.stopSharing();
        return;
      }
      this.error = error.message; this.retryAt = Date.now() + CAPTURE_RETRY_DELAY_MS;
      // Log once per distinct failure, not once per retry tick.
      if (this.lastCaptureErrorLogged !== error.message) {
        this.lastCaptureErrorLogged = error.message;
        logGlobal('warn', 'remote-desktop', 'desktop capture failed', error, { sessionId: this.sessionId, retryInMs: CAPTURE_RETRY_DELAY_MS });
      }
      this.publishUnavailable(this.error, this.locked === true);
    } finally { this.busy = false; }
  }
  /** Publishes the locked/unavailable state once per transition so viewers
   *  keep a surface for wake/unlock actions (Windows keeps `online` true). */
  publishUnavailable(error, locked) {
    const signature = JSON.stringify([Boolean(locked), error]);
    if (this.unavailablePublished === signature) return;
    this.unavailablePublished = signature;
    this.lastFrameBytes = null;
    const capabilityError = locked ? this.lockedCapabilityError() : (error || '桌面暂不可用');
    const capabilityErrorCode = locked ? 'desktop-locked' : 'desktop-unavailable';
    if (!this.online) {
      this.registry.publish(this.peer, {
        sessionId: this.sessionId, backend: 'desktop', title: '本机桌面', url: '', viewport: this.viewport,
        transport: 'cdp-jpeg-ws', availability: 'unavailable', platform: this.platform, audioCapabilities: this.audioCapabilities,
        capabilityError, capabilityErrorCode,
      });
      this.online = true;
    } else {
      this.registry.updateAvailability(this.peer, this.sessionId, {
        availability: 'unavailable', capabilityError, capabilityErrorCode, clearFrame: true,
      });
    }
  }
  applyPermissions(permissions) {
    const before = `${this.screen}/${this.accessibility}/${this.locked}`;
    this.screen = permissions.screen === true; this.accessibility = permissions.accessibility === true;
    this.locked = permissions.locked === true;
    // Idle sharing has no next frame to clear a warning. Keep unrelated capture and input failures.
    if (this.screen && this.error === SCREEN_PERMISSION_REQUIRED) this.error = null;
    if (this.accessibility && (this.error === ACCESSIBILITY_PERMISSION_REQUIRED || this.error === '请先授予辅助功能权限')) {
      this.error = null;
    }
    const after = `${this.screen}/${this.accessibility}/${this.locked}`;
    if (before !== after) {
      logGlobal('info', 'remote-desktop', 'desktop permissions changed', undefined, {
        sessionId: this.sessionId, screen: this.screen, accessibility: this.accessibility, locked: this.locked,
      });
    }
  }
  lockedCapabilityError() {
    if (this.platform === 'win32') return 'Windows 已锁屏';
    if (this.platform === 'darwin') return 'macOS 已锁屏';
    return '桌面已锁屏';
  }
  publishDormant() {
    if (!this.enabled) return;
    this.controlState ??= 'agent-controlled';
    this.unavailablePublished = null;
    this.lastFrameBytes = null;
    const unavailable = Boolean(this.lastPermissionCheck && !this.screen);
    const input = {
      sessionId: this.sessionId, backend: 'desktop', title: '本机桌面', url: '', viewport: this.viewport,
      displays: this.displays, transport: 'cdp-jpeg-ws', platform: this.platform, audioCapabilities: this.audioCapabilities,
      availability: unavailable ? 'unavailable' : 'starting',
      ...(unavailable ? {
        capabilityError: this.locked ? this.lockedCapabilityError() : (this.error || (this.platform === 'win32' ? 'Windows 桌面暂不可用' : SCREEN_PERMISSION_REQUIRED)),
        capabilityErrorCode: this.locked ? 'desktop-locked' : 'desktop-unavailable',
      } : {}),
    };
    this.registry.publish(this.peer, input);
    this.online = true;
    this.registry.updateAvailability(this.peer, this.sessionId, {
      availability: input.availability,
      capabilityError: input.capabilityError,
      capabilityErrorCode: input.capabilityErrorCode,
      clearFrame: true,
    });
  }
  clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
  async updateViewerCount(value) {
    const count = Number.isSafeInteger(value) && value > 0 ? value : 0;
    const hadViewer = this.viewerCount > 0;
    if (this.viewerCount !== count) {
      this.previewAckAt = 0;
      this.previewAttempted = false;
      this.previewRefined = false;
      this.previewStableAt = Date.now();
    }
    this.viewerCount = count;
    if (count > 0) {
      this.clearIdleTimer();
      if (!hadViewer) {
        await this.wakeMacDisplay({ hold: this.platform === 'darwin' }).catch(() => {});
      }
      if (!this.captureActive) {
        this.captureActive = true; this.retryAt = 0;
        await this.tick();
      }
      return;
    }
    if (this.audioSession.getSnapshot().state !== 'idle') await this.stopAudio();
    if (!this.captureActive || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.inputQueue = this.inputQueue.then(() => this.stopIdleCapture()).catch((error) => { this.error = error.message; });
    }, this.idleDelayMs);
    this.idleTimer.unref?.();
  }
  async stopIdleCapture() {
    if (!this.enabled || this.viewerCount > 0 || !this.captureActive) return;
    this.captureActive = false; this.generation += 1; this.bounds = null;
    await this.releaseInput();
    await this.video.stop();
    await this.stopAudio();
    await this.display?.stop?.();
    await this.helper.request({ op: 'stop-capture' }).catch(() => {});
    await this.helper.stop();
    await this.tickPromise?.catch(() => {});
    this.publishDormant();
  }
  publishFrame(frame, refined = false) {
    this.unavailablePublished = null;
    this.viewport = { width: frame.width, height: frame.height, deviceScaleFactor: 1 }; this.bounds = frame;
    const previousQuality = this.quality;
    this.quality = frame.quality ?? this.quality ?? 'hd';
    const displays = frame.displays ?? this.displays ?? null;
    // The helper is stopped when idle. Restore the last actual selection on
    // its next capture so a new process cannot silently choose another screen.
    this.selectedDisplayId = frame.displayId ?? displays?.find(display => display.selected)?.id ?? this.selectedDisplayId;
    if (!this.online || JSON.stringify(displays) !== JSON.stringify(this.displays)) {
      this.displays = displays;
      this.registry.publish(this.peer, { sessionId: this.sessionId, backend: 'desktop', title: '本机桌面', url: '', viewport: this.viewport, displays, transport: 'cdp-jpeg-ws', platform: this.platform, audioCapabilities: this.audioCapabilities });
      this.online = true;
    }
    const data = Buffer.from(frame.data, 'base64');
    const signature = JSON.stringify([frame.width, frame.height, frame.originX, frame.originY, frame.displayId, displays, this.quality]);
    const duplicate = signature === this.lastFrameSignature && this.lastFrameBytes?.equals(data);
    if (refined) {
      // Keep comparing regular captures against the original lightweight JPEG.
      if (signature !== this.lastFrameSignature) return;
      this.previewRefined = true;
    } else if (!duplicate) {
      this.previewStableAt = Date.now();
      this.previewRefined = false;
      this.previewAttempted = false;
      this.lastFrameBytes = data;
      this.lastFrameSignature = signature;
    }
    if (refined || !duplicate || (!this.previewRefined && Date.now() - (this.lastFramePublishedAt || 0) >= 2000)) {
      this.lastFramePublishedAt = Date.now();
      this.registry.updateFrame(this.peer, { sessionId: this.sessionId, sequence: ++this.sequence, data, mime: 'image/jpeg', viewport: this.viewport, title: '本机桌面', timestamp: Date.now() });
    }
    if (previousQuality !== this.quality) this.registry.webrtcFromProducer(this.peer, this.sessionId, {kind:'quality-state',quality:this.quality});
  }
  async setDisplay(displayId) {
    if (!this.displays?.some(display => display.id === displayId)) throw new Error('屏幕已断开，请刷新屏幕列表');
    return this.reconfigureCapture({ op: 'set-display', displayId });
  }
  async setQuality(quality) {
    if (!['smooth', 'hd', 'original'].includes(quality)) throw new Error('未知画质档位');
    const result = await this.reconfigureCapture({ op: 'set-quality', quality });
    this.video.setQuality(quality);
    return result;
  }
  async reconfigureCapture(command) {
    this.switching = true;
    const generation = ++this.generation;
    this.video.pause();
    try {
      await this.tickPromise;
      if (!this.enabled || generation !== this.generation) return;
      if (this.pointerDown) {
        await this.helper.request({ op: 'up', ...this.lastPointer, button: this.pointerButton || 'left' });
        this.pointerDown = false;
      }
      this.bounds = null;
      const frame = await this.helper.request(command);
      if (!this.enabled || generation !== this.generation) return;
      this.publishFrame(frame);
      this.lastPreview = Date.now(); this.error = null;
    } finally {
      this.switching = false;
      if (this.enabled && generation === this.generation) await this.video.resume();
    }
  }
  async onEvent(event, generation = this.generation) {
    const eventSessionId = event.sessionId ?? event.session?.id;
    if (!this.enabled || eventSessionId !== this.sessionId) return;
    if (event.type === 'browser:state') {
      if (['agent-controlled', 'handoff-requested', 'user-controlled', 'return-requested', 'resyncing'].includes(event.session?.state)) this.controlState = event.session.state;
      await this.updateViewerCount(event.session?.viewerCount);
      return;
    }
    if (event.type === 'browser:set-display') { await this.setDisplay(event.displayId); return; }
    if (event.type === 'browser:webrtc') {
      // Feedback is current telemetry, not ordered SDP signaling. Waiting for
      // ICE/teardown replays stale samples in a burst and repeatedly throttles
      // an already recovered stream.
      if (event.data.kind === 'stats') {
        if (this.video.connected && (event.data.attemptId === undefined || event.data.attemptId === this.video.attemptId)) this.video.applyStats(event.data);
        return;
      }
      const signalQuality = (error) => this.registry.webrtcFromProducer(this.peer, this.sessionId, { kind: 'quality-state', quality: this.quality || 'hd', ...(error ? { error } : {}) });
      if (event.data.kind === 'quality') {
        try { await this.setQuality(event.data.quality); if (this.enabled && this.online) signalQuality(); }
        catch (error) { this.error = error.message; if (this.enabled && this.online) signalQuality(error.message); }
        return;
      }
      if (event.data.kind === 'audio-start') {
        const transition = this.audioSession.dispatch({ type: 'start' });
        if (!transition.accepted) throw new Error(transition.reason === 'not-controller' ? '只有当前控制者可以开始语音' : '当前会话无法开始语音');
        this.registry.webrtcFromProducer(this.peer, this.sessionId, { kind: 'audio-state', state: 'starting' });
        try {
          await this.helper.start();
          await this.helper.request({ op: 'audio-start' });
          this.audioSession.dispatch({ type: 'connected' });
          if (this.enabled && this.online) this.registry.webrtcFromProducer(this.peer, this.sessionId, { kind: 'audio-state', state: 'live' });
        } catch (error) {
          await this.helper.request({ op: 'audio-stop' }).catch(() => {});
          this.audioSession.dispatch({ type: 'failed', error: String(error?.message ?? error) });
          if (this.enabled && this.online) this.registry.webrtcFromProducer(this.peer, this.sessionId, { kind: 'audio-state', state: 'failed', error: String(error?.message ?? error).slice(0, 500) });
        }
        return;
      }
      if (event.data.kind === 'audio-stop') { await this.stopAudio(); return; }
      if (event.data.kind === 'audio-microphone') {
        if (this.audioSession.getSnapshot().state !== 'live') throw new Error('语音尚未开始');
        await this.helper.request({
          op: 'audio-play', sequence: event.data.sequence, sampleRate: event.data.sampleRate,
          channels: event.data.channels, data: event.data.data,
        });
        return;
      }
      // Viewer cleanup fires stop on every unwatch/reload; tearing down in the
      // background keeps the queue free (a full werift close takes seconds).
      if (event.data.kind === 'stop') {
        this.video.playbackHealthy = false;
        this.mediaChain = this.mediaChain.then(() => this.video.stop()).catch(() => {});
        return;
      }
      // Serialize SDP and lifecycle changes. Candidate resolution is scoped
      // to the peer and must not hold this queue during a retry.
      if (event.data.kind === 'start') signalQuality();
      let inputContext;
      if (event.data.kind === 'start') this.pendingDirectInput = undefined;
      if (event.data.kind === 'start' && [1, 2].includes(event.data.inputVersion) && typeof event.controllerId === 'string'
        && Number.isSafeInteger(event.controlEpoch)) {
        const candidate = { controllerId: event.controllerId, epoch: event.controlEpoch, stream: randomUUID(), version: event.data.inputVersion };
        this.pendingDirectInput = candidate; inputContext = candidate;
      }
      const enqueuedAt = Date.now();
      this.mediaChain = this.mediaChain.then(() => this.video.handle(event.data, inputContext, Date.now() - enqueuedAt)).catch(() => {});
      return;
    }
    if (event.type === 'browser:takeover-requested') {
      if (this.desktopControl) {
        this.releaseViewerControl = await this.desktopControl.requestViewerControl();
        const handoff = this.registry.list(this.peer).some(session => session.id === this.sessionId && session.state === 'handoff-requested');
        if (!this.enabled || !handoff) {
          this.releaseViewerLease();
          return;
        }
      }
      this.audioSession.dispatch({ type: 'set-controller', controller: true });
      if (this.platform === 'win32') void this.helper.request({ op: 'keep-display', on: true }).catch(() => {});
      this.registry.producerState(this.peer, this.sessionId, 'user-controlled');
      this.controlState = 'user-controlled';
    }
    else if (event.type === 'browser:return-requested') {
      this.video.playbackHealthy = false;
      this.audioSession.dispatch({ type: 'set-controller', controller: false });
      if (this.platform === 'win32') void this.helper.request({ op: 'keep-display', on: false }).catch(() => {});
      // Media teardown (helper round trip + werift close) takes seconds; the
      // serialized queue must not inherit that delay — a queued takeover
      // confirm or input hit-test would otherwise stall behind it. Chaining
      // behind pending signaling keeps the teardown ordered after any start.
      await this.releaseInput().catch(() => {});
      this.mediaChain = this.mediaChain.then(() => this.video.stop()).catch(() => {});
      void this.stopAudio();
      this.registry.producerState(this.peer, this.sessionId, 'agent-controlled');
      this.controlState = 'agent-controlled';
      this.releaseViewerLease();
    }
    else if (event.type === 'browser:input') {
      const previous = this.confirmedHover;
      this.confirmedHover = null;
      try {
        if (event.reliableContext && !this.registry.isDirectInputActive(this.peer, this.sessionId, event.reliableContext)) throw new Error('输入会话已切换或控制已归还');
        if (event.directMove && (this.pointerDown || !this.registry.isDirectInputActive(this.peer, this.sessionId, event.directContext))) return;
        if (generation !== this.generation || !this.bounds) throw new Error('屏幕正在切换，请等待新画面');
        if (!this.accessibility) throw new Error(this.platform === 'win32' ? 'Windows 桌面输入暂不可用，请恢复普通桌面' : ACCESSIBILITY_PERMISSION_REQUIRED);
        // The phone also sends its final hover reliably after 40 ms. Reuse
        // only the immediately preceding successful fast-path move. A missing
        // packet, intervening input or changed lease must reach the helper.
        const { input, reliableContext: lease } = event;
        if (previous && lease && previous.stream === lease.stream && previous.epoch === lease.epoch
          && previous.controllerId === lease.controllerId && previous.generation === generation
          && !this.pointerDown && input.kind === 'pointer' && input.action === 'move' && !input.probe
          && input.mobile === true && input.x === previous.x && input.y === previous.y
          && performance.now() - previous.at < 100) {
          this.registry.inputResult(this.peer, this.sessionId, event.token, previous.result);
          return;
        }
        this.video.noteInteraction(event.input);
        this.lastInteractionAt = Date.now();
        if (this.platform === 'darwin' && event.input?.mobile === true
          && Date.now() - (this.lastMobileInteractionAt || 0) >= 500) {
          this.lastMobileInteractionAt = Date.now();
          void this.helper.request({ op: 'interaction' }).catch(() => {});
        }
        this.activeDesktopInput = this.dispatch(event.input);
        const result = await this.activeDesktopInput;
        if (this.platform === 'darwin' && event.directMove && input.mobile && result?.ok === true) {
          this.confirmedHover = { ...event.directContext, generation, x: input.x, y: input.y, at: performance.now(), result };
        }
        if (Number.isSafeInteger(event.token)) this.registry.inputResult(this.peer, this.sessionId, event.token, result);
      } catch (error) { this.error = error.message; if (Number.isSafeInteger(event.token)) this.registry.inputResult(this.peer, this.sessionId, event.token, { error: error.message }); }
      finally { this.activeDesktopInput = null; }
    }
  }
  releaseViewerLease() {
    this.releaseViewerControl?.();
    this.releaseViewerControl = null;
  }
  async releaseInput() {
    this.wheelAnchor = null;
    this.confirmedHover = null;
    if (this.platform === 'win32') {
      await this.helper.request({ op: 'release' }).catch(() => {});
      this.pointerDown = false;
    } else if (this.pointerDown && this.lastPointer) {
      this.pointerDown = false;
      await this.helper.request({ op: 'up', ...this.lastPointer, button: this.pointerButton });
    }
  }
  async stopAudio() {
    this.audioSession.dispatch({ type: 'stop' });
    await this.helper.request({ op: 'audio-stop' }).catch(() => {});
    if (this.enabled && this.online) this.registry.webrtcFromProducer(this.peer, this.sessionId, { kind: 'audio-state', state: 'idle' });
  }
  async dispatch(input) {
    const anchor = this.wheelAnchor;
    this.wheelAnchor = null;
    const systemGesture = await runTrackpadSystemGesture(input, this.platform, this.helper, this.bounds);
    if (systemGesture) return systemGesture;
    if (input.kind === 'pointer') {
      const x = this.bounds.originX + Math.round(Math.max(0, Math.min(1, input.x)) * (this.bounds.width - 1));
      const y = this.bounds.originY + Math.round(Math.max(0, Math.min(1, input.y)) * (this.bounds.height - 1));
      if (input.probe === true) return this.helper.request({ op: 'hit-test', x, y });
      if (input.action === 'wheel') {
        // Park on the right window before scrolling. During a mobile flick avoid
        // an extra helper round trip on every frame, but periodically re-anchor
        // in case the local mouse moved. Any intervening input invalidates it.
        const now = Date.now();
        const mobileMac = this.platform === 'darwin' && input.mobile === true;
        const parked = mobileMac && anchor?.generation === this.generation
          && anchor.x === x && anchor.y === y && now - anchor.at < 100;
        if (!parked) await this.helper.request({ op: 'move', x, y });
        const result = await this.helper.request({ op: 'wheel', deltaX: input.deltaX, deltaY: input.deltaY });
        if (mobileMac) this.wheelAnchor = parked ? anchor : { generation: this.generation, x, y, at: now };
        return result;
      }
      const op = input.action === 'move' && this.pointerDown ? 'drag' : input.action;
      this.lastPointer = { x, y };
      if (input.action === 'down') { this.pointerDown = true; this.pointerButton = input.button; }
      if (input.action === 'up') this.pointerDown = false;
      return this.helper.request({ op, x, y, button: input.button, click: input.click || 1 });
    }
    if (input.text && !input.key && !input.code) return this.helper.request({ op: this.platform === 'darwin' ? 'unicode_text' : 'text', text: input.text });
    return this.helper.request({ op: 'key', action: input.action, code: input.code || input.key, modifiers: input.modifiers });
  }
  async handle(req, res) {
    const pathname = new URL(req.url, 'http://local').pathname;
    if (!['/api/remote-authorization', '/api/remote-authorization/status', '/api/desktop-unlock'].includes(pathname)) return false;
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (!req.headers['x-agentroam-device-id']) { send(401, { error: '请先完成设备配对' }); return true; }
    if (pathname === '/api/desktop-unlock') {
      if (this.platform !== 'darwin') { send(200, { supported: false, configured: false, ready: false }); return true; }
      const allowed = req.desktopUnlockAllowed === true;
      try {
        if (req.method === 'GET') {
          await this.helper.start();
          const status = await this.helper.request({ op: 'unlock_status' });
          send(200, {
            supported: true, configured: status.configured === true, ready: allowed, unpaired: req.desktopUnlockUnpaired === true,
            ...(typeof status.enabled === 'boolean' ? { enabled: status.enabled } : {}),
          });
        } else if (req.method === 'POST') {
          if (!allowed) { send(403, { error: '当前连接无法修改 Mac 密码，请使用已配对的 HTTPS 连接或本机已开启的免配对模式' }); return true; }
          if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('需要 JSON 请求');
          let body = ''; for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 2048) throw new Error('请求过大'); }
          const input = JSON.parse(body);
          const op = { save: 'unlock_save', remove: 'unlock_remove', 'set-enabled': 'unlock_set_enabled', unlock: 'unlock_saved', lock: 'lock' }[input.action];
          if (!op) throw new Error('未知操作');
          if (['unlock', 'lock'].includes(input.action) && !req.desktopUnlockLocal) { send(403, { error: '自动解锁仅由本机桌面任务调用' }); return true; }
          if (input.action === 'set-enabled' && typeof input.enabled !== 'boolean') {
            send(400, { error: '需要自动解锁开关状态' }); return true;
          }
          if (input.action === 'save' && (typeof input.password !== 'string' || !/^[ -~]{1,128}$/.test(input.password))) {
            send(400, { error: '请输入 1 至 128 位英文字符、数字或符号，支持首尾空格' }); return true;
          }
          await this.helper.start();
          if (input.action === 'lock') {
            let state = await this.helper.request({ op: 'status' });
            if (state.locked !== true) {
              if (!state.accessibility) throw new Error('需要辅助功能权限');
              await this.helper.request({ op: 'key', code: 'KeyQ', action: 'down', modifiers: ['Control', 'Meta'] });
              await this.helper.request({ op: 'key', code: 'KeyQ', action: 'up', modifiers: ['Control', 'Meta'] });
              const deadline = Date.now() + 5000;
              while (Date.now() < deadline) {
                state = await this.helper.request({ op: 'status' });
                if (state.locked === true) break;
                await new Promise(resolve => setTimeout(resolve, 100));
              }
            }
            if (state.locked !== true) throw new Error('未确认锁屏成功');
            this.lastPermissionCheck = 0;
            send(200, { locked: true }); return true;
          }
          if (input.action === 'set-enabled') {
            const result = await this.helper.request({ op, enabled: input.enabled });
            if (result.enabled !== input.enabled) throw new Error('自动解锁开关状态未保存');
            send(200, { enabled: result.enabled }); return true;
          }
          const result = await this.helper.request({ op, ...(input.action === 'save' ? { password: input.password } : {}) });
          send(200, { configured: result.configured === true, unlocked: result.unlocked === true });
        } else send(405, { error: 'Method not allowed' });
      } catch (error) {
        // Only map structured error codes to fixed strings; never forward raw native error text.
        const messages = {
          keychain_locked: '登录钥匙串处于锁定状态，无法读取解锁密码（解锁屏幕不一定同步解锁钥匙串），请先解锁钥匙串或重启后重新登录一次',
          keychain_read_denied: '钥匙串拒绝当前解锁组件读取密码（访问权限已变化），请在设置中重新保存一次解锁密码',
          keychain_save_failed: '钥匙串拒绝保存密码，请确认当前已登录用户钥匙串且处于解锁状态',
          keychain_verify_read_failed: '密码已保存但解锁组件自检读取未获授权，请在钥匙串弹窗中点击“始终允许”后重试',
          invalid_password_format: '解锁密码包含不支持的字符或长度不符合要求',
          unlock_already_attempted: '本次锁屏已尝试过一次自动解锁未成功，请手动解锁一次后再试',
          unlock_disabled: 'Mac 自动解锁开关已关闭',
          accessibility_missing: '缺少辅助功能权限，请在系统设置中授予解锁组件辅助功能权限',
          keyboard_layout_not_abc: '锁屏输入法不是 ABC 或美式英文，请将锁屏输入法切换为 ABC 后再试',
          password_field_missing: '未能定位系统锁屏密码框，请先点亮锁屏界面',
          unlock_unconfirmed: '已输入密码但未确认解锁成功，请检查保存的密码是否与当前 Mac 登录密码一致',
          not_configured: '尚未配置 Mac 自动解锁密码',
          session_mismatch: '当前会话不属于已配置的用户',
        };
        const code = error && typeof error.code === 'string' ? error.code : '';
        send(400, { error: messages[code] || 'Mac 自动解锁未完成，请检查钥匙串授权、锁屏密码框及已保存的密码；未自动重试' });
      }
      return true;
    }
    if (pathname === '/api/remote-authorization/status') {
      if (req.method !== 'GET') { send(405, { error: 'Method not allowed' }); return true; }
      try {
        const { platform, supported, installed, enabled, screen, accessibility, online, locked, unlock, viewerCount, controlState } = await this.status(false);
        send(200, { local: false, platform, supported, installed, enabled, screen, accessibility, online, locked, unlock, viewerCount, controlState });
      } catch { send(503, { error: '暂时无法读取远程桌面状态' }); }
      return true;
    }
    if (!isLocalAuthorizationRequest(req)) { send(403, { local: false, error: '请在运行 CLI 的电脑上打开本机 /web，前往「设置 → 通用 → 远程桌面」操作' }); return true; }
    try {
      if (req.method === 'GET') send(200, await this.status());
      else if (req.method === 'POST') {
        if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('需要 JSON 请求');
        let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 1024) throw new Error('请求过大'); }
        const { action, permission } = JSON.parse(body);
        // Every manual retry immediately probes permissions again.
        this.lastPermissionCheck = 0;
        send(200, await this.action(action, permission));
      } else send(405, { error: 'Method not allowed' });
    } catch (error) {
      const message = errorMessage(error);
      logGlobal('warn', 'remote-desktop', 'remote authorization request failed', error, {
        method: req.method, path: pathname, message,
      });
      send(400, { error: message });
    }
    return true;
  }
  async close() {
    clearInterval(this.timer); this.clearIdleTimer(); this.enabled = false; this.captureActive = false; this.controlState = null; this.generation += 1;
    await this.display?.stop?.();
    const cleanup = Promise.allSettled([
      this.releaseInput(),
      this.video.stop(),
      this.stopAudio(),
      this.helper.request({ op: 'stop-capture' }),
    ]);
    // Closing the owned helper socket rejects any native requests that are
    // stuck in flight, so service shutdown cannot wait behind media teardown.
    await this.helper.stop();
    await cleanup; await this.tickPromise?.catch(() => {}); await this.activeDesktopInput?.catch(() => {});
    this.releaseViewerLease();
    this.unsubscribeAudio(); this.registry.disconnect(this.peer);
  }
}
