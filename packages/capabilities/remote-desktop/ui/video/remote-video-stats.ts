import type { RemoteVideoH264Profile, RemoteVideoReceiverStats } from "@agent/remote-desktop";

export type RemoteVideoStatsSample = RemoteVideoReceiverStats;

export interface RemoteVideoStatsCursor {
  at: number;
  bytesReceived: number;
  packetsReceived: number;
  packetsLost: number;
  framesDropped: number;
  /** Receiver's monotonic decoded-frame counter; feeds the stall watchdog. */
  framesDecoded?: number;
  totalDecodeTime?: number;
  jitterBufferDelay?: number;
  jitterBufferTargetDelay?: number;
  jitterBufferMinimumDelay?: number;
  jitterBufferEmittedCount?: number;
  sequence?: number;
}

type StatsLike = Iterable<Record<string, unknown>> | {
  values(): Iterable<Record<string, unknown>>;
};
const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Playback counters are independent of optional WebRTC stats fields. */
export function readRemoteVideoPlaybackFrames(video: {
  getVideoPlaybackQuality?: () => Pick<VideoPlaybackQuality, "totalVideoFrames" | "droppedVideoFrames">;
  webkitDecodedFrameCount?: number;
} | null, decodedFrames?: number): number | undefined {
  try {
    const quality = video?.getVideoPlaybackQuality?.();
    if (quality && Number.isFinite(quality.totalVideoFrames) && Number.isFinite(quality.droppedVideoFrames)) {
      return Math.max(0, quality.totalVideoFrames - quality.droppedVideoFrames);
    }
  } catch { /* Older browsers can expose an unsupported playback-quality API. */ }
  return finite(video?.webkitDecodedFrameCount) ?? finite(decodedFrames);
}

export function h264ProfilesFromReceiverCodecs(codecs: readonly { mimeType?: string; sdpFmtpLine?: string }[] | undefined): RemoteVideoH264Profile[] {
  const profiles = new Set<RemoteVideoH264Profile>();
  for (const codec of codecs ?? []) {
    if (codec.mimeType?.toLowerCase() !== "video/h264") continue;
    const id = /(?:^|;)\s*profile-level-id=([0-9a-f]{6})/i.exec(codec.sdpFmtpLine ?? "")?.[1]?.toLowerCase();
    if (id?.startsWith("64")) profiles.add("high");
    if (!id || id.startsWith("42")) profiles.add("baseline");
  }
  return [...profiles];
}

export function readReceiverH264Profiles(): RemoteVideoH264Profile[] {
  if (typeof RTCRtpReceiver === "undefined" || typeof RTCRtpReceiver.getCapabilities !== "function") return ["baseline"];
  const profiles = h264ProfilesFromReceiverCodecs(RTCRtpReceiver.getCapabilities("video")?.codecs);
  return profiles.length ? profiles : ["baseline"];
}

function h264Profile(sdpFmtpLine: unknown): RemoteVideoH264Profile | undefined {
  const id = /(?:^|;)\s*profile-level-id=([0-9a-f]{6})/i.exec(typeof sdpFmtpLine === "string" ? sdpFmtpLine : "")?.[1]?.toLowerCase();
  if (id?.startsWith("64")) return "high";
  if (!id || id.startsWith("42")) return "baseline";
  return undefined;
}

export function readRemoteVideoStats(report: StatsLike, previous: RemoteVideoStatsCursor | null, now = Date.now(), context?: {
  visible: boolean; presentationDelayMs?: number;
  viewport?: { width: number; height: number; pixelRatio: number; zoom: number };
}): { sample: RemoteVideoStatsSample; cursor: RemoteVideoStatsCursor } | null {
  const source = typeof (report as { values?: unknown }).values === "function"
    ? (report as { values(): Iterable<Record<string, unknown>> }).values()
    : report as Iterable<Record<string, unknown>>;
  const values = [...source];
  const inbound = values.find(item => item.type === "inbound-rtp" && (item.kind === "video" || item.mediaType === "video"));
  if (!inbound) return null;
  const codec = values.find(item => item.id === inbound.codecId);
  const pair = values.find(item => item.type === "candidate-pair" && item.state === "succeeded" && (item.nominated === true || item.selected === true));
  const local = values.find(item => item.id === pair?.localCandidateId);
  const remote = values.find(item => item.id === pair?.remoteCandidateId);
  const candidateTypes = [local?.candidateType, remote?.candidateType].map(String);
  const candidateType = (["relay", "srflx", "prflx", "host"].find(type => candidateTypes.includes(type)) ?? undefined) as RemoteVideoStatsSample["candidateType"];
  const bytesReceived = finite(inbound.bytesReceived) ?? 0;
  const packetsReceived = finite(inbound.packetsReceived) ?? 0;
  const packetsLost = finite(inbound.packetsLost) ?? 0;
  const framesDropped = finite(inbound.framesDropped) ?? 0;
  const elapsedMs = previous ? Math.max(1, now - previous.at) : 0;
  const packetDelta = previous ? Math.max(0, packetsReceived - previous.packetsReceived) : 0;
  const lossDelta = previous ? Math.max(0, packetsLost - previous.packetsLost) : 0;
  const droppedDelta = previous ? Math.max(0, framesDropped - previous.framesDropped) : 0;
  const pairRtt = finite(pair?.currentRoundTripTime);
  const jitter = finite(inbound.jitter);
  const implementation = typeof inbound.decoderImplementation === "string" ? inbound.decoderImplementation.slice(0, 120) : undefined;
  const powerEfficient = typeof inbound.powerEfficientDecoder === "boolean" ? inbound.powerEfficientDecoder : undefined;
  const decoder = implementation !== undefined || powerEfficient !== undefined ? {
    implementation,
    powerEfficient,
    acceleration: powerEfficient === true ? "hardware" as const : powerEfficient === false ? "software" as const : "unknown" as const,
  } : undefined;
  const framesDecoded = finite(inbound.framesDecoded);
  const totalDecodeTime = finite(inbound.totalDecodeTime);
  const counterValid = previous !== null && framesDecoded !== undefined && previous.framesDecoded !== undefined
    && framesDecoded >= previous.framesDecoded && framesDropped >= previous.framesDropped && now > previous.at && now - previous.at <= 5000;
  const decodedDelta = counterValid ? framesDecoded! - previous!.framesDecoded! : undefined;
  const decodeMs = counterValid && decodedDelta! > 0 && totalDecodeTime !== undefined && previous?.totalDecodeTime !== undefined
    && totalDecodeTime >= previous.totalDecodeTime ? (totalDecodeTime - previous.totalDecodeTime) * 1000 / decodedDelta! : undefined;
  const sequence = (previous?.sequence ?? 0) + 1;
  const emitted = finite(inbound.jitterBufferEmittedCount);
  const emittedDelta = previous && emitted !== undefined && previous.jitterBufferEmittedCount !== undefined
    && now > previous.at && now - previous.at <= 5000 ? emitted - previous.jitterBufferEmittedCount : 0;
  const bufferMs = (key: 'jitterBufferDelay' | 'jitterBufferTargetDelay' | 'jitterBufferMinimumDelay') => {
    const current = finite(inbound[key]), before = previous?.[key];
    if (emittedDelta <= 0 || current === undefined || before === undefined || current < before) return undefined;
    const ms = (current - before) * 1000 / emittedDelta;
    return Number.isFinite(ms) && ms >= 0 && ms <= 60_000 ? ms : undefined;
  };
  const buffering = { jitterBufferMs: bufferMs('jitterBufferDelay'), jitterBufferTargetMs: bufferMs('jitterBufferTargetDelay'),
    jitterBufferMinimumMs: bufferMs('jitterBufferMinimumDelay') };
  const sample: RemoteVideoStatsSample = {
    ...(context ? { receiver: {
      sequence, visible: context.visible, viewport: context.viewport,
      width: finite(inbound.frameWidth), height: finite(inbound.frameHeight),
      ...Object.fromEntries(Object.entries(buffering).filter(([, value]) => value !== undefined)),
      ...(counterValid ? { intervalMs: now - previous!.at, decodedFrames: decodedDelta,
        ...(decodeMs !== undefined ? { decodeMs } : {}),
        ...(decodedDelta! + droppedDelta > 0 ? { droppedRatio: droppedDelta / (decodedDelta! + droppedDelta) } : {}),
        ...(Number.isFinite(context.presentationDelayMs) ? { presentationDelayMs: context.presentationDelayMs } : {}),
      } : {}),
    } } : {}),
    codec: typeof codec?.mimeType === "string" ? codec.mimeType.replace(/^video\//i, "") : undefined,
    codecProfile: h264Profile(codec?.sdpFmtpLine),
    decoder,
    width: finite(inbound.frameWidth), height: finite(inbound.frameHeight), fps: finite(inbound.framesPerSecond),
    rttMs: pairRtt !== undefined ? pairRtt * 1000 : undefined,
    jitterMs: jitter !== undefined ? jitter * 1000 : undefined,
    lossRate: packetDelta + lossDelta > 0 ? lossDelta / (packetDelta + lossDelta) : 0,
    droppedFrames: droppedDelta,
    receiveBitrate: previous ? Math.max(0, Math.round((bytesReceived - previous.bytesReceived) * 8_000 / elapsedMs)) : undefined,
    availableBitrate: finite(pair?.availableIncomingBitrate),
    candidateType,
    protocol: local?.protocol === "tcp" || remote?.protocol === "tcp" ? "tcp" : (pair ? "udp" : undefined),
  };
  for (const key of Object.keys(sample) as Array<keyof RemoteVideoStatsSample>) if (sample[key] === undefined) delete sample[key];
  return {
    sample,
    cursor: {
      at: now, bytesReceived, packetsReceived, packetsLost, framesDropped, sequence,
      ...(totalDecodeTime !== undefined ? { totalDecodeTime } : {}),
      ...(framesDecoded !== undefined ? { framesDecoded } : {}),
      ...Object.fromEntries(['jitterBufferDelay', 'jitterBufferTargetDelay', 'jitterBufferMinimumDelay', 'jitterBufferEmittedCount']
        .map(key => [key, finite(inbound[key])]).filter(([, value]) => value !== undefined)),
    },
  };
}

export function formatRemoteVideoStats(sample: RemoteVideoStatsSample | null): string | null {
  if (!sample) return null;
  const parts: Array<string | null> = [sample.candidateType === "relay" ? "TURN 中继" : sample.candidateType ? "P2P 直连" : null];
  if (sample.codec) parts.push(sample.codec);
  if (sample.width && sample.height) parts.push(`${sample.width}x${sample.height}${sample.fps ? `@${Math.round(sample.fps)}` : ""}`);
  if (sample.receiveBitrate) parts.push(`${(sample.receiveBitrate / 1_000_000).toFixed(1)}Mbps`);
  if (sample.rttMs !== undefined) parts.push(`${Math.round(sample.rttMs)}ms`);
  return parts.filter(Boolean).join(" · ") || null;
}

export function formatRemoteVideoDecoder(sample: RemoteVideoStatsSample | null): string | null {
  const decoder = sample?.decoder;
  if (!decoder) return null;
  const mode = decoder.acceleration === "hardware" ? "硬件解码" : decoder.acceleration === "software" ? "软件解码" : "解码方式未知";
  return decoder.implementation ? `${mode} · ${decoder.implementation}` : mode;
}
