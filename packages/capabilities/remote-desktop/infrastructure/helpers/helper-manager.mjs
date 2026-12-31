import { createServer } from 'node:net';
import { mkdtemp, chmod, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { MacRemoteHelperApp, bundledRemoteAppPath } from './macos-helper-app.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
// A high-resolution H264 keyframe can exceed the old 2 MB JSON limit.
export const MAX_HELPER_MESSAGE_CHARS = 8 * 1024 * 1024;
export const MAX_VIDEO_FRAME_BYTES = 8 * 1024 * 1024;
const VIDEO_FRAME_VERSION = 1;
const VIDEO_FRAME_HEADER_BYTES = 12;

export function encodeVideoFrame({ timestamp, nals, key = false }) {
  const payloads = nals.map((nal) => Buffer.from(nal));
  const bodyLength = VIDEO_FRAME_HEADER_BYTES + payloads.reduce((size, nal) => size + 4 + nal.length, 0);
  if (bodyLength > MAX_VIDEO_FRAME_BYTES) throw new Error('native video frame exceeds limit');
  if (payloads.length > 0xffff) throw new Error('native video frame has too many NAL units');
  const frame = Buffer.allocUnsafe(4 + bodyLength);
  frame.writeUInt32BE(bodyLength, 0);
  frame.writeUInt8(VIDEO_FRAME_VERSION, 4);
  frame.writeUInt8(key ? 1 : 0, 5);
  frame.writeUInt16BE(payloads.length, 6);
  frame.writeDoubleBE(timestamp, 8);
  let offset = 16;
  for (const nal of payloads) {
    frame.writeUInt32BE(nal.length, offset); offset += 4;
    nal.copy(frame, offset); offset += nal.length;
  }
  return frame;
}

function videoBodyLength(buffer, offset) {
  const length = buffer.readUInt32BE(offset);
  if (length < VIDEO_FRAME_HEADER_BYTES || length > MAX_VIDEO_FRAME_BYTES) throw new Error('invalid native video frame length');
  return length;
}

// A keyframe spans many socket reads. Fill its validated allocation in place,
// instead of concatenating and copying the growing prefix on every read.
export function createVideoFrameReader(onFrame) {
  const header = Buffer.alloc(4);
  let frame = null, received = 0;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (!frame) {
        const copied = chunk.copy(header, received, offset, offset + 4 - received);
        offset += copied;
        received += copied;
        if (received < 4) return;
        frame = Buffer.allocUnsafe(4 + videoBodyLength(header, 0));
        header.copy(frame);
      }
      const copied = chunk.copy(frame, received, offset, offset + frame.length - received);
      offset += copied;
      received += copied;
      if (received === frame.length) {
        const decoded = decodeVideoFrames(frame, false);
        frame = null;
        received = 0;
        onFrame(decoded.frames[0]);
      }
    }
  };
}

export function decodeVideoFrames(input, copyPayloads = true) {
  const frames = [];
  let offset = 0;
  while (input.length - offset >= 4) {
    const bodyLength = videoBodyLength(input, offset);
    if (input.length - offset < bodyLength + 4) break;
    const bodyStart = offset + 4;
    const bodyEnd = bodyStart + bodyLength;
    if (input.readUInt8(bodyStart) !== VIDEO_FRAME_VERSION) throw new Error('unsupported native video frame version');
    const flags = input.readUInt8(bodyStart + 1);
    const nalCount = input.readUInt16BE(bodyStart + 2);
    const timestamp = input.readDoubleBE(bodyStart + 4);
    let cursor = bodyStart + VIDEO_FRAME_HEADER_BYTES;
    const nals = [];
    for (let index = 0; index < nalCount; index += 1) {
      if (cursor + 4 > bodyEnd) throw new Error('truncated native video NAL length');
      const nalLength = input.readUInt32BE(cursor); cursor += 4;
      if (nalLength < 1 || cursor + nalLength > bodyEnd) throw new Error('truncated native video NAL payload');
      const payload = input.subarray(cursor, cursor + nalLength);
      nals.push(copyPayloads ? Buffer.from(payload) : payload);
      cursor += nalLength;
    }
    if (cursor !== bodyEnd) throw new Error('native video frame has trailing bytes');
    if (!Number.isFinite(timestamp)) throw new Error('native video frame has invalid timestamp');
    frames.push({ timestamp, nals, key: Boolean(flags & 1) });
    offset = bodyEnd;
  }
  return { frames, remaining: Buffer.from(input.subarray(offset)) };
}

export class RemoteHelper {
  constructor({ appPath, launch, application = appPath || launch ? null : new MacRemoteHelperApp(), stopTimeoutMs = 1000 } = {}) {
    this.application = application;
    this.appPath = appPath ?? application?.appPath ?? bundledRemoteAppPath();
    this.launch = launch ?? ((socket, videoSocket) => run('/usr/bin/open', ['-n', this.appPath, '--args', socket, videoSocket, String(process.pid)]));
    this.stopTimeoutMs = stopTimeoutMs; this.pending = new Map(); this.videoListeners = new Set(); this.audioListeners = new Set(); this.compoundListeners = new Set(); this.cursorListeners = new Set(); this.sequence = 0; this.generation = 0;
  }
  onVideo(listener) { this.videoListeners.add(listener); return () => this.videoListeners.delete(listener); }
  onAudio(listener) { this.audioListeners.add(listener); return () => this.audioListeners.delete(listener); }
  onCursor(listener) { this.cursorListeners.add(listener); return () => this.cursorListeners.delete(listener); }
  onCompound(listener) { this.compoundListeners.add(listener); return () => this.compoundListeners.delete(listener); }
  async available() { if (this.application) return this.application.available(); try { await access(join(this.appPath, 'Contents/MacOS/agentroam-remote-desktop')); return true; } catch { return false; } }
  async describe() { return this.application ? this.application.describe() : { name: 'AgentRoam Remote Desktop', path: this.appPath, version: 'unknown' }; }
  start() {
    if (this.socket && !this.socket.destroyed && this.videoSocket && !this.videoSocket.destroyed) return Promise.resolve();
    if (!this.starting) this.starting = this.open().finally(() => { this.starting = null; });
    return this.starting;
  }
  async open() {
    await this.stop();
    const generation = this.generation;
    if (!await this.available()) throw new Error('当前 CLI 未包含远程授权组件，请升级 CLI');
    if (this.application) return this.application.withPreparedApp(async (_path, fingerprint) => {
      await this.openPrepared(generation);
      this.componentFingerprint = fingerprint;
    });
    return this.openPrepared(generation);
  }
  async openPrepared(generation) {
    if (generation !== this.generation) throw new Error('远程授权组件启动已取消');
    this.directory = await mkdtemp('/tmp/agentroam-remote-');
    await chmod(this.directory, 0o700);
    if (generation !== this.generation) { await this.stop(); throw new Error('远程授权组件启动已取消'); }
    const socketPath = join(this.directory, 'bridge.sock');
    this.server = createServer();
    try {
      await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(socketPath, resolve); });
      const videoSocketPath = join(this.directory, 'video.sock');
      this.videoServer = createServer();
      await new Promise((resolve, reject) => { this.videoServer.once('error', reject); this.videoServer.listen(videoSocketPath, resolve); });
      let cancelControl = () => {};
      let cancelVideo = () => {};
      this.cancelStart = () => { cancelControl(); cancelVideo(); };
      const controlReady = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('远程授权组件启动超时')), 15000);
        cancelControl = () => { clearTimeout(timer); reject(new Error('远程授权组件启动已取消')); };
        this.server.once('connection', (socket) => {
          clearTimeout(timer); cancelControl = () => {};
          if (generation !== this.generation) { socket.destroy(); reject(new Error('远程授权组件启动已取消')); return; }
          this.socket = socket;
          // Only one local helper may use this private socket.
          this.server.on('connection', (extra) => extra.destroy());
          let buffer = '';
          socket.setEncoding('utf8');
          socket.on('data', (chunk) => {
            // Already-consumed fragments contain no newline. Scan each
            // incoming character only once, including large JPEG responses.
            let offset = 0, newline;
            while ((newline = chunk.indexOf('\n', offset)) >= 0) {
              if (buffer.length + newline - offset > MAX_HELPER_MESSAGE_CHARS) { socket.destroy(); return; }
              const line = buffer + chunk.slice(offset, newline);
              offset = newline + 1;
              buffer = '';
              try {
                const result = JSON.parse(line);
                if (result.event === 'video') { for (const listener of this.videoListeners) listener(result); continue; }
                if (result.event === 'audio') { for (const listener of this.audioListeners) listener(result); continue; }
                if (result.event === 'cursor' && result.id == null) { for (const listener of this.cursorListeners) listener(result); continue; }
                if (result.event === 'compound' && result.id == null) { for (const listener of this.compoundListeners) listener(result); continue; }
                const pending = this.pending.get(result.id);
                // preview.23's read-only probe omitted the success envelope.
                // Support installed helpers without changing their macOS identity.
                if (pending?.op === 'hit-test' && result.ok === undefined && result.error === undefined && typeof result.editable === 'boolean') result.ok = true;
                if (pending) {
                  clearTimeout(pending.timer); this.pending.delete(result.id);
                  if (result.ok) pending.resolve(result);
                  else pending.reject(Object.assign(new Error(result.error || '本机组件请求失败'), {
                    code: result.errorCode, domain: result.errorDomain,
                  }));
                }
              } catch { socket.destroy(); return; }
            }
            if (buffer.length + chunk.length - offset > MAX_HELPER_MESSAGE_CHARS) { socket.destroy(); return; }
            buffer += chunk.slice(offset);
          });
          socket.on('error', () => undefined);
          socket.on('close', () => { if (this.socket === socket) this.socket = null; this.rejectPending(); });
          resolve();
        });
      });
      const videoReady = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('远程视频通道启动超时')), 15000);
        cancelVideo = () => { clearTimeout(timer); reject(new Error('远程授权组件启动已取消')); };
        this.videoServer.once('connection', (socket) => {
          clearTimeout(timer); cancelVideo = () => {};
          if (generation !== this.generation) { socket.destroy(); reject(new Error('远程授权组件启动已取消')); return; }
          this.videoSocket = socket;
          this.videoServer.on('connection', (extra) => extra.destroy());
          const receiveVideo = createVideoFrameReader(frame => {
            for (const listener of this.videoListeners) listener(frame);
          });
          socket.on('data', (chunk) => {
            try {
              receiveVideo(chunk);
            } catch {
              socket.destroy();
            }
          });
          socket.on('error', () => undefined);
          socket.on('close', () => {
            if (this.videoSocket !== socket) return;
            this.videoSocket = null;
            for (const listener of this.videoListeners) listener({ error: '远程视频通道已断开' });
          });
          resolve();
        });
      });
      await Promise.all([controlReady, videoReady, this.launch(socketPath, videoSocketPath)]);
      this.cancelStart = null;
    } catch (error) { await this.stop(); throw error; }
  }
  request(command) {
    if (command.op === 'authorize' && this.componentFingerprint) return this.requestPermission(command);
    return this.sendCommand(command);
  }
  async requestPermission(command) {
    const generation = this.generation, fingerprint = this.componentFingerprint;
    const reset = await this.preparePermission(command.permission);
    if (generation !== this.generation) throw new Error('远控组件已切换，请重新授权');
    if (reset && (!this.socket || this.socket.destroyed)) {
      await this.start();
      if (this.componentFingerprint !== fingerprint) return this.request(command);
    }
    return this.sendCommand(command);
  }
  preparePermission(permission) {
    return this.application.beforePermissionPrompt(this.componentFingerprint, permission, () => this.sendCommand({ op: 'status' }));
  }
  sendCommand(command) {
    if (!this.socket || this.socket.destroyed) return Promise.reject(new Error('远程授权组件未连接'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      // macOS permission dialogs wait for the user's decision. Keep ordinary
      // helper commands bounded without expiring authorization after 12s.
      const timeoutMs = command.op === 'authorize' ? 120000 : 12000;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('远程授权组件响应超时')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, op: command.op });
      this.socket.write(JSON.stringify({ ...command, id }) + '\n');
    });
  }
  rejectPending() { for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('远程授权组件已断开')); } this.pending.clear(); }
  async stop() {
    this.generation += 1; this.componentFingerprint = null; this.cancelStart?.(); this.cancelStart = null;
    const socket = this.socket;
    if (socket && !socket.destroyed) {
      const closed = new Promise((resolve) => socket.once('close', resolve));
      try { socket.write(JSON.stringify({ op: 'quit', id: ++this.sequence }) + '\n'); } catch {}
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, this.stopTimeoutMs))]);
    }
    socket?.destroy(); this.socket = null; this.videoSocket?.destroy(); this.videoSocket = null; this.rejectPending();
    if (this.server) { this.server.close(); this.server = null; }
    if (this.videoServer) { this.videoServer.close(); this.videoServer = null; }
    if (this.directory) { await rm(this.directory, { recursive: true, force: true }); this.directory = null; }
  }
}

// A newer CLI or desktop may still be connected to an older gateway. Prepare
// its own payload locally, then let the selected gateway open the system dialog.
export async function prepareMacRemoteComponent(sourcePath, permission) {
  const application = new MacRemoteHelperApp({ sourcePath });
  const pending = await application.withPreparedApp((_path, hash) =>
    permission && application.permissions.hasPending(hash, permission));
  if (!pending) return;
  const helper = new RemoteHelper({ application });
  try {
    await helper.start();
    await helper.preparePermission(permission);
  } finally { await helper.stop(); }
}
