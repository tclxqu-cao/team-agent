import { expect, it, vi } from 'vitest';
import { BrowserRemoteCursor } from './remote-cursor.js';

function fixture() {
  const ctx = Object.fromEntries(['clearRect', 'save', 'restore', 'translate', 'scale', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'fill', 'stroke', 'drawImage'].map(name => [name, vi.fn()]));
  const canvas = { width: 128, height: 64, style: { visibility: 'hidden' }, getContext: () => ctx };
  let frame!: (now: number, metadata: any) => void;
  const video = { videoWidth: 128, videoHeight: 64, srcObject: {}, requestVideoFrameCallback: vi.fn(fn => { frame = fn; return 1; }), cancelVideoFrameCallback: vi.fn() };
  const listeners = new Map(); const peer = { addEventListener: (kind: string, fn: any) => listeners.set(kind, fn), removeEventListener: vi.fn() };
  const channel: any = { label: 'agentroam.cursor.v1', close: vi.fn() };
  const cursor = new BrowserRemoteCursor({ getVideo: () => video as any, getCanvas: () => canvas as any }); cursor.attach(peer as any);
  listeners.get('datachannel')({ channel });
  const send = (props = {}) => cursor.receive(JSON.stringify({ sequence: 1, x: 0.5, y: 0.5, visible: true, active: true, cutoverRtp: 90_000, ...props }));
  return { cursor, canvas, ctx, video, channel, send, frame: (rtp: number) => frame(0, { rtpTimestamp: rtp }) };
}
it('gates a separate cursor on video cutover and provides immediate local pointer feedback', () => {
  const f = fixture(); try {
    f.send(); f.frame(80_000); expect(f.canvas.style.visibility).toBe('hidden');
    f.frame(90_000); expect(f.canvas.style.visibility).toBe('visible');
    expect(f.ctx.translate).toHaveBeenLastCalledWith(64, 32);
    f.cursor.localPoint({ x: 0.75, y: 0.25 }); expect(f.ctx.translate).toHaveBeenLastCalledWith(96, 16);
    f.send({ sequence: 0, x: 0 }); expect(f.ctx.translate).toHaveBeenLastCalledWith(96, 16);
    f.channel.onclose(); f.frame(100_000); expect(f.canvas.style.visibility).toBe('hidden');
    expect(f.video.srcObject).toEqual({});
  } finally { f.cursor.stop(); }
  expect(f.video.cancelVideoFrameCallback).toHaveBeenCalled();
});
it('ignores malformed position metadata and cleans the independent channel', () => {
  const f = fixture(); try { f.send({ x: Infinity }); f.frame(90_000); expect(f.canvas.style.visibility).toBe('hidden'); } finally { f.cursor.stop(); }
  expect(f.channel.close).toHaveBeenCalled();
});

it('starts a second swipe at the phone target even when a previous Mac echo arrives 800 ms late', () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.send(); f.frame(90_000);
    const target = { x: 0.83, y: 0.25 };
    f.cursor.localPoint(target, { width: 1000, height: 800 });
    vi.advanceTimersByTime(800);
    f.send({ sequence: 2, x: 0.6, y: 0.4 });
    expect(f.cursor.currentPoint()).toEqual(target);
    expect(f.ctx.translate).toHaveBeenLastCalledWith(target.x * 128, 16);
    f.send({ sequence: 3, x: 829 / 1000, y: 200 / 800 });
    f.send({ sequence: 4, x: 0.2, y: 0.1 });
    expect(f.cursor.currentPoint()).toEqual({ x: 0.2, y: 0.1 });
  } finally { f.cursor.stop(); vi.useRealTimers(); }
});

it('expires a lost target and never carries it over to another capture or a closed channel', () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.send();
    const predict = () => f.cursor.localPoint({ x: 1, y: 1 }, { width: 3440, height: 1440 });
    predict(); vi.advanceTimersByTime(1001);
    expect(f.cursor.currentPoint()).toEqual({ x: 0.5, y: 0.5 });
    predict(); f.send({ sequence: 2, cutoverRtp: 180_000, x: 0.3 });
    expect(f.cursor.currentPoint()).toEqual({ x: 0.3, y: 0.5 });
    predict(); f.channel.onclose();
    expect(f.cursor.currentPoint()).toBeUndefined();
  } finally { f.cursor.stop(); vi.useRealTimers(); }
});

it('synchronizes the pad to a fresh visible remote position but prefers a recent local point', () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    expect(f.cursor.currentPoint()).toBeUndefined();
    f.send({ x: 0.6, y: 0.3 });
    expect(f.cursor.currentPoint()).toEqual({ x: 0.6, y: 0.3 });
    f.cursor.localPoint({ x: 0.8, y: 0.4 });
    f.send({ sequence: 2, x: 0.61, y: 0.35 });
    expect(f.cursor.currentPoint()).toEqual({ x: 0.8, y: 0.4 });
    vi.advanceTimersByTime(200);
    expect(f.cursor.currentPoint()).toEqual({ x: 0.61, y: 0.35 });
    vi.advanceTimersByTime(2000);
    expect(f.cursor.currentPoint()).toBeUndefined();
  } finally { f.cursor.stop(); vi.useRealTimers(); }
});
