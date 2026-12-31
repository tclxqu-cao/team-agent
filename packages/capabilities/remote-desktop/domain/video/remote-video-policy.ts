import { RemoteVideoReceiverPolicy } from "./receiver/remote-video-receiver.js";
import type {
  RemoteVideoAdapterCapabilities,
  RemoteVideoDecision,
  RemoteVideoH264Profile,
  RemoteVideoObservation,
  RemoteVideoNetworkTelemetry,
  RemoteVideoMotionMode,
  RemoteVideoQuality,
} from "./remote-video-types.js";

export const REMOTE_VIDEO_PROFILES = Object.freeze({
  smooth: Object.freeze({ minBitRate: 500_000, maxBitRate: 2_000_000 }),
  hd: Object.freeze({ minBitRate: 1_000_000, maxBitRate: 8_000_000 }),
  original: Object.freeze({ minBitRate: 2_000_000, maxBitRate: 20_000_000 }),
} satisfies Record<RemoteVideoQuality, { minBitRate: number; maxBitRate: number }>);

const DEFAULT_CAPABILITIES: RemoteVideoAdapterCapabilities = {
  dynamicBitrate: true,
  dynamicFrameRate: true,
  encoderQueueTelemetry: false,
  explicitH264Profile: false,
  codecPreferences: ["baseline"],
};

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function lowerFps(value: number): number {
  if (value > 30) return 30;
  if (value > 15) return 15;
  return 5;
}

function raiseFps(value: number, ceiling: number): number {
  if (value < 15) return 15;
  return value < 30 ? Math.min(30, ceiling) : ceiling;
}

function networkPressure(network: RemoteVideoNetworkTelemetry, bitRate: number, baselineRttMs: number | null) {
  const lossRate = clamp(finite(network.lossRate), 0, 1);
  const rttMs = Math.max(0, finite(network.rttMs));
  const droppedFrames = Math.max(0, finite(network.droppedFrames));
  const availableBitrate = Math.max(0, finite(network.availableOutgoingBitrate));
  const delayInflation = rttMs >= Math.max(100, (baselineRttMs ?? rttMs) * 1.8);
  const severe = lossRate >= 0.12 || droppedFrames >= 8;
  // Sparse desktop traffic can produce a low REMB without congestion.
  const throughputPressure = network.applicationLimited !== true && availableBitrate > 0 && availableBitrate < bitRate * 0.72
    && (delayInflation || lossRate >= 0.02);
  return { availableBitrate, severe, congested: severe || lossRate >= 0.05 || droppedFrames > 0 || throughputPressure
    || network.congested === true && network.applicationLimited !== true };
}

export class RemoteVideoPolicy {
  readonly capabilities: RemoteVideoAdapterCapabilities;
  private quality: RemoteVideoQuality;
  private motionMode: RemoteVideoMotionMode = "balanced";
  private bitRate: number;
  private readonly receiver = new RemoteVideoReceiverPolicy();
  private activityFps = 30;
  private pressureFps = 30;
  private idleSince: number | null = null;
  private motionSamples = 0;
  private healthySamples = 0;
  private congestedSamples = 0;
  private lastPressureKind: "network" | "sender" | "encoder" | null = null;
  private lastPressureAt = -Infinity;
  private lastPressureLossRate = 0;
  private lastPressureQueueDelayMs = 0;
  private baselineRttMs: number | null = null;
  private preferredCodec: RemoteVideoH264Profile;
  private highFallbackUsed = false;
  private weakPathAt = -Infinity;
  private lastInteractionAt = -Infinity;
  private lastCapacityAt = -Infinity;
  private lastCapacity = 0;

  constructor(
    quality: RemoteVideoQuality = "hd",
    capabilities: Partial<RemoteVideoAdapterCapabilities> = {},
    private readonly weakLink = true,
  ) {
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...capabilities };
    this.quality = REMOTE_VIDEO_PROFILES[quality] ? quality : "hd";
    this.bitRate = REMOTE_VIDEO_PROFILES[this.quality].maxBitRate;
    this.preferredCodec = this.capabilities.codecPreferences.includes("high") ? "high" : "baseline";
  }

  setQuality(quality: RemoteVideoQuality): RemoteVideoDecision {
    const previous = this.quality;
    this.quality = REMOTE_VIDEO_PROFILES[quality] ? quality : "hd";
    // An upgrade raises the ceiling, not the path's last sustainable rate.
    this.bitRate = Math.min(this.bitRate, REMOTE_VIDEO_PROFILES[this.quality].maxBitRate);
    if (this.quality === previous) return this.current("quality");
    this.healthySamples = 0;
    this.congestedSamples = 0;
    // Switching to native detail must clear any previous viewport or pressure cap
    // immediately, even if a static desktop never produces a full feedback window.
    if (this.quality !== "original" || this.motionMode === "balanced" || !this.receiver.recovering) {
      this.receiver.reset(this.fpsCeiling);
    }
    return this.current("quality");
  }

  private get fpsCeiling(): number {
    return this.motionMode === "motion-60" && this.capabilities.maxFrameRate === 60 ? 60 : 30;
  }

  setMotionMode(mode: RemoteVideoMotionMode): void {
    this.motionMode = mode;
    this.activityFps = this.pressureFps = this.fpsCeiling;
    this.receiver.reset(this.fpsCeiling);
  }

  setCapabilities(capabilities: RemoteVideoAdapterCapabilities): void {
    const previous = this.fpsCeiling;
    Object.assign(this.capabilities, capabilities);
    if (previous !== this.fpsCeiling) this.setMotionMode(this.motionMode);
    this.preferredCodec = this.capabilities.codecPreferences.includes("high") ? "high" : "baseline";
  }

  resetSession(): RemoteVideoDecision {
    this.setMotionMode("balanced");
    this.baselineRttMs = null;
    this.weakPathAt = this.lastInteractionAt = this.lastCapacityAt = -Infinity;
    this.lastCapacity = 0;
    this.bitRate = REMOTE_VIDEO_PROFILES[this.quality].maxBitRate;
    this.idleSince = null;
    this.motionSamples = 0;
    this.healthySamples = 0;
    this.congestedSamples = 0;
    this.lastPressureKind = null;
    this.lastPressureAt = -Infinity;
    this.lastPressureLossRate = 0;
    this.lastPressureQueueDelayMs = 0;
    this.highFallbackUsed = false;
    this.preferredCodec = this.capabilities.codecPreferences.includes("high") ? "high" : "baseline";
    return this.current("session-reset");
  }

  selectCodec(receiverProfiles: readonly RemoteVideoH264Profile[]): RemoteVideoH264Profile {
    const senderProfiles = this.capabilities.codecPreferences;
    this.preferredCodec = !this.highFallbackUsed
      && senderProfiles.includes("high")
      && receiverProfiles.includes("high")
      ? "high"
      : "baseline";
    return this.preferredCodec;
  }

  fallbackCodec(failed: RemoteVideoH264Profile): RemoteVideoH264Profile | null {
    if (failed !== "high" || this.highFallbackUsed) return null;
    this.highFallbackUsed = true;
    this.preferredCodec = "baseline";
    return "baseline";
  }

  current(reason = "steady"): RemoteVideoDecision {
    return {
      quality: this.quality,
      bitRate: this.bitRate,
      maxFps: this.capabilities.dynamicFrameRate ? Math.min(this.activityFps, this.pressureFps, this.receiver.maxFps) : 30,
      maintainResolution: !this.capabilities.dynamicResolution || this.receiver.maxEdge === undefined,
      ...(this.capabilities.dynamicResolution && this.receiver.maxEdge !== undefined ? { maxEdge: this.receiver.maxEdge } : {}),
      preferredCodec: this.preferredCodec,
      reason,
    };
  }

  noteInteraction(now = Date.now()): RemoteVideoDecision {
    this.lastInteractionAt = now;
    this.idleSince = null;
    this.motionSamples = 0;
    this.activityFps = this.fpsCeiling;
    // A local sender drop can leave pressureFps at 5 even after the queue has
    // drained. Give the click one bounded 15 FPS burst so its visual result
    // arrives promptly. Never bypass a recent network/encoder pressure signal
    // or a queue that is still growing; the next sample may lower it again.
    if (this.pressureFps <= 5
      && this.lastPressureKind === "sender"
      && now - this.lastPressureAt <= 2_500
      && this.lastPressureLossRate < .02
      && this.lastPressureQueueDelayMs < 150) {
      this.pressureFps = 15;
    }
    return this.current("interaction");
  }

  /** Fast feedback may lower targets; healthy recovery stays on the periodic sampling loop. */
  hasNetworkPressure(network: RemoteVideoNetworkTelemetry): boolean {
    return networkPressure(network, this.bitRate, this.baselineRttMs).congested;
  }

  update(observation: RemoteVideoObservation = {}): RemoteVideoDecision {
    const now = finite(observation.now, observation.content?.observedAt ?? Date.now());
    this.updateActivity(observation, now);
    const preferFrameRate = this.motionMode !== "balanced" && this.capabilities.dynamicResolution === true;
    const network = observation.network ?? {};
    const encoder = observation.encoder;
    const rttMs = Math.max(0, finite(network.rttMs));
    if (rttMs > 0) this.baselineRttMs = Math.min(this.baselineRttMs ?? rttMs, rttMs);
    const pressure = networkPressure(network, this.bitRate, this.baselineRttMs);
    const { availableBitrate, severe: severeNetwork } = pressure;
    const senderPressure = finite(observation.sender?.queueDelayMs) >= 150 || finite(observation.sender?.droppedFrames) > 0;
    // A fresh loss/delay sample distinguishes local burst backlog from path congestion.
    // Cutting a healthy path's pacing budget on every IDR replacement creates a self-reinforcing queue.
    const healthyNetwork = Number.isFinite(network.lossRate) && network.lossRate! < .02
      && Number.isFinite(network.rttMs) && !pressure.congested;

    if (availableBitrate > 0 && network.applicationLimited !== true) {
      this.lastCapacity = availableBitrate;
      this.lastCapacityAt = now;
    }
    const frameIntervalMs = 1_000 / Math.max(5, Math.min(this.activityFps, this.pressureFps));
    const encoderPressure = Boolean(encoder) && (
      finite(encoder?.pendingFrames) >= 3
      || finite(encoder?.encodeLatencyMs) > frameIntervalMs * 2
      || finite(encoder?.droppedFrames) > 0
    );

    const underPressure = pressure.congested || senderPressure || encoderPressure;
    const hasHeadroom = !underPressure && now - this.lastPressureAt >= 3_000
      && (now - this.lastCapacityAt > 3_000 || this.lastCapacity >= this.bitRate * 1.1);
    const receiverChanged = this.receiver.observe(observation.receiver, this.quality, this.current().maxFps, now, preferFrameRate, hasHeadroom);

    if (underPressure) {
      this.healthySamples = 0;
      this.congestedSamples += 1;
      this.lastPressureKind = pressure.congested ? "network" : encoderPressure ? "encoder" : "sender";
      this.lastPressureAt = now;
      this.lastPressureLossRate = clamp(finite(network.lossRate), 0, 1);
      this.lastPressureQueueDelayMs = Math.max(0, finite(observation.sender?.queueDelayMs));
      if ((pressure.congested || senderPressure && !healthyNetwork) && this.capabilities.dynamicBitrate) {
        const profile = REMOTE_VIDEO_PROFILES[this.quality];
        const measuredCeiling = availableBitrate > 0 && network.applicationLimited !== true
          ? Math.floor(availableBitrate * 0.9) : this.bitRate;
        const reduced = Math.floor(this.bitRate * (severeNetwork ? 0.65 : 0.82));
        // A sparse static stream alone must never lower the quality floor.
        // Require independent loss and send/delay evidence in distinct windows.
        const weak = network.applicationLimited !== true && availableBitrate > 0 && availableBitrate < profile.minBitRate
          && finite(network.lossRate) >= .03 && (finite(observation.sender?.queueDelayMs) >= 150
            || rttMs >= Math.max(100, (this.baselineRttMs ?? rttMs) * 1.8)
            || (network.bandwidthSource === 'twcc' && severeNetwork));
        const sustained = this.weakLink && weak && now - this.weakPathAt >= 750 && now - this.weakPathAt <= 3_000;
        if (weak && now - this.weakPathAt >= 750) this.weakPathAt = now;
        // Native detail absorbs weak links through pacing and FPS. Other modes
        // can also shrink large keyframes, once per receiver cooldown.
        if (sustained && this.capabilities.dynamicResolution && (this.quality !== "original" || preferFrameRate)) {
          this.receiver.reduceSizeForMotion(now);
        }
        const floor = sustained ? 500_000 : Math.min(this.bitRate, profile.minBitRate);
        this.bitRate = Math.max(floor, Math.min(reduced, measuredCeiling || reduced));
      }
      if (encoderPressure || this.congestedSamples >= 2) {
        const reducedSize = preferFrameRate && this.receiver.reduceSizeForMotion(now);
        if (!reducedSize || severeNetwork) this.pressureFps = lowerFps(this.pressureFps);
        this.congestedSamples = 0;
      }
      return this.current(encoderPressure ? "encoder-pressure" : severeNetwork ? "severe-congestion" : senderPressure ? "sender-pressure" : "congestion");
    }

    // An encoder-only sample cannot establish that the network has recovered.
    if (!Number.isFinite(network.rttMs) || !Number.isFinite(network.lossRate)) return this.current(receiverChanged ? "receiver-adaptation" : "steady");
    this.congestedSamples = 0;
    this.weakPathAt = -Infinity;
    this.healthySamples += 1;
    if (this.healthySamples < 3) return this.current(receiverChanged ? "receiver-adaptation" : "steady");
    this.healthySamples = 0;
    if (this.capabilities.dynamicBitrate) {
      const profile = REMOTE_VIDEO_PROFILES[this.quality];
      this.bitRate = Math.min(profile.maxBitRate, Math.max(this.bitRate + 100_000, Math.floor(this.bitRate * 1.12)));
    }
    if (this.capabilities.dynamicFrameRate) {
      this.pressureFps = raiseFps(this.pressureFps, this.fpsCeiling);
    }
    return this.current("recovery");
  }

  private updateActivity(observation: RemoteVideoObservation, now: number): void {
    const content = observation.content;
    if (!content || clamp(content.confidence, 0, 1) < 0.6) return;
    // Missing dirty-rect metadata is unknown activity. Never override
    // recent input with the native adapter's low-confidence idle fallback.
    if (content.activity === "idle" && content.confidence < .7 && now - this.lastInteractionAt < 3_000) return;
    if (content.activity === "motion") {
      this.idleSince = null;
      this.motionSamples += 1;
      if (this.motionSamples >= 2) this.activityFps = this.fpsCeiling;
      return;
    }
    this.motionSamples = 0;
    if (content.activity === "interactive") {
      this.idleSince = null;
      this.activityFps = Math.max(this.activityFps, 15);
      return;
    }
    if (this.idleSince === null) this.idleSince = now;
    if (now - this.idleSince >= 3_000) this.activityFps = 15;
  }
}
