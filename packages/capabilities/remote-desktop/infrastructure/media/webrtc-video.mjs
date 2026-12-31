import { logGlobal } from '../helpers/log.mjs';
import { RemoteVideoSession } from '../../application/remote-video-session.mjs';
import { readRemoteIceConfig } from './ice-config.mjs';
import { NativeVideoEncoder } from './native-video-encoder.mjs';
import { WeriftVideoTransport } from './werift-video-transport.mjs';

export class RemoteWebrtcVideo extends RemoteVideoSession {
  constructor({
    helper,
    signal,
    policy,
    adaptation,
    iceConfig = readRemoteIceConfig(),
    tuning = {
      fastConnect: process.env.AGENT_REMOTE_FAST_CONNECT !== '0',
      weakLink: process.env.AGENT_REMOTE_WEAK_LINK !== '0',
      refinement: process.env.AGENT_REMOTE_REFINEMENT !== '0',
    },
    highProfile = process.platform === 'darwin',
    transportFactory,
    encoder,
    log,
    sessionId = 'desktop:primary',
    onInput,
    onReliableInput,
  }) {
    const resolvedEncoder = encoder ?? new NativeVideoEncoder({ helper, highProfile });
    const resolvedTransportFactory = transportFactory
      ?? ((options) => new WeriftVideoTransport({ ...options, iceConfig }));
    const baseLog = log ?? ((level, message, data) => logGlobal(level, 'remote-video', message, undefined, data));
    super({
      signal, policy, adaptation, tuning, encoder: resolvedEncoder, transportFactory: resolvedTransportFactory, onInput, onReliableInput,
      // Timeline lands in the server daily NDJSON log under source "remote-video".
      log: (level, message, data) => baseLog(level, message, { sessionId, ...(data ?? {}) }),
    });
  }
}

export { packetizeH264 } from './werift-video-transport.mjs';
