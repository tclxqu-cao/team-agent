import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LiveViewRegistry } from '../domain/live-view-registry';
import { DesktopControlCoordinator } from '../domain/input/desktop-control';
// @ts-expect-error gateway ESM
import { FileAuthorizationStore } from '../infrastructure/storage/authorization-store.mjs';
// @ts-expect-error gateway ESM
import { RemoteAuthorization, isLocalAuthorizationRequest, remoteAudioCapabilities } from './remote-authorization.mjs';

function request(address = '127.0.0.1', headers = {}) { return { socket: { remoteAddress: address }, headers: { host: '127.0.0.1:3009', ...headers } }; }
describe('remote authorization local boundary', () => {
  it('accepts only direct local browser connections', () => {
    expect(isLocalAuthorizationRequest(request())).toBe(true);
    expect(isLocalAuthorizationRequest(request('::1', {host:'localhost:3009'}))).toBe(true);
    expect(isLocalAuthorizationRequest(request('192.168.1.3'))).toBe(false);
    expect(isLocalAuthorizationRequest(request('127.0.0.1', {host:'tunnel.example'}))).toBe(false);
    for (const header of ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip']) expect(isLocalAuthorizationRequest(request('127.0.0.1', {[header]:'127.0.0.1'}))).toBe(false);
  });
});

it('coalesces queued hover moves but preserves drag/down/up ordering', async () => {
  const f = await fixture();
  try {
    f.grant(); await f.service.action('enable'); const session = await f.watch();
    f.registry.takeOver(f.viewer, session.id); await f.service.inputQueue; f.helper.request.mockClear();
    for (let i = 1; i <= 20; i++) f.registry.input(f.viewer, session.id, { kind: 'pointer', action: 'move', x: i / 20, y: 0.5, button: 'left' });
    await f.service.inputQueue;
    expect(f.helper.request.mock.calls.filter(([cmd]: any[]) => cmd.op === 'move')).toHaveLength(1);
    f.helper.request.mockClear();
    for (const [action, x] of [['down', 0.1], ['move', 0.2], ['move', 0.3], ['up', 0.4]] as const)
      f.registry.input(f.viewer, session.id, { kind: 'pointer', action, x, y: 0.5, button: 'left' });
    await f.service.inputQueue;
    expect(f.helper.request.mock.calls.map(([cmd]: any[]) => cmd.op).filter(op => ['down', 'drag', 'up'].includes(op))).toEqual(['down', 'drag', 'drag', 'up']);
  } finally { await f.close(); }
});

it('routes direct hover through existing native dispatch and drops queued moves after controller revocation', async () => {
  const f = await fixture();
  try {
    f.grant(); await f.service.action('enable'); const session = await f.watch();
    f.registry.takeOver(f.viewer, session.id); await f.service.inputQueue;
    const context = { controllerId: f.viewer.id, epoch: 1, stream: 'input-stream-1234567890' };
    expect(f.registry.enableDirectInput(f.service.peer, session.id, context)).toBe(true);
    f.helper.request.mockClear();
    expect(f.service.video.onInput({ stream: context.stream, sequence: 1, barrier: 0, x: .5, y: .5 }, context)).toBe('accepted');
    await f.service.inputQueue;
    expect(f.helper.request).toHaveBeenCalledWith(expect.objectContaining({ op: 'move', x: 500, y: 400 }));
    f.helper.request.mockClear();
    expect(f.service.video.onInput({ stream: context.stream, sequence: 2, barrier: 0, x: .7, y: .7 }, context)).toBe('accepted');
    f.registry.returnControl(f.viewer, session.id);
    await f.service.inputQueue;
    expect(f.helper.request.mock.calls.some(([command]: any[]) => command.op === 'move')).toBe(false);
    expect(f.service.video.onInput({ stream: context.stream, sequence: 3, barrier: 0, x: .7, y: .7 }, context)).toBe('unavailable');
  } finally { await f.close(); }
});

it('confirms a mobile hover once, but delivers lost, changed and expired positions to the Mac', async () => {
  const f = await fixture({ platform: 'darwin' });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    f.grant(); await f.service.action('enable'); const session = await f.watch();
    f.registry.takeOver(f.viewer, session.id); await f.service.inputQueue;
    const context = { controllerId: f.viewer.id, epoch: 1, stream: 'input-stream-1234567890', version: 2 };
    expect(f.registry.enableDirectInput(f.service.peer, session.id, context)).toBe(true);
    f.helper.request.mockClear();
    let sequence = 0, barrier = 0, index = 0;
    const hover = async (x: number) => {
      expect(f.service.video.onInput({ stream: context.stream, sequence: ++sequence, barrier, x, y: .5, mobile: true }, context)).toBe('accepted');
      await f.service.inputQueue;
    };
    const reliable = (x: number, action = 'move') => {
      barrier = ++sequence;
      return f.registry.directReliableInput(f.service.peer, session.id, context, { stream: context.stream, index: ++index,
        sequence, input: { kind: 'pointer', action, x, y: .5, mobile: true } });
    };
    const ops = () => f.helper.request.mock.calls.map(([cmd]: any[]) => cmd.op).filter(op => ['move', 'down', 'drag', 'up'].includes(op));
    await hover(.4);
    expect(await reliable(.4)).toMatchObject({ ok: true });
    expect(ops()).toEqual(['move']);
    await reliable(.4); // no matching fast packet
    await hover(.5); await reliable(.6);
    await hover(.7); clock.mockReturnValue(1101); await reliable(.7);
    expect(ops()).toEqual(Array(6).fill('move'));
    f.helper.request.mockClear();
    await hover(.8); await reliable(.8, 'down'); await reliable(.8); await reliable(.8, 'up');
    expect(ops()).toEqual(['move', 'down', 'drag', 'up']);
    const dispatch = vi.spyOn(f.service, 'dispatch').mockRejectedValueOnce(new Error('move failed'));
    await hover(.9);
    expect(await reliable(.9)).toMatchObject({ ok: true });
    expect(dispatch).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); await f.close(); }
});

async function fixture(options: Record<string, unknown> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'remote-auth-'));
  let screen = false;
  let audioListener: ((frame: any) => void) | null = null;
  const helper: any = { available: vi.fn(async () => true), start: vi.fn(async () => {}), stop: vi.fn(async () => {}), onAudio: vi.fn((listener: (frame: any) => void) => { audioListener = listener; return () => { audioListener = null; }; }), request: vi.fn(async (cmd: any) => {
    if (cmd.op === 'status') return {ok:true,screen,accessibility:true};
    if (cmd.op === 'capture') return {ok:true,data:Buffer.alloc(30,1).toString('base64'),width:1000,height:800,originX:0,originY:0};
    return {ok:true};
  }) };
  const registry = new LiveViewRegistry();
  const service = new RemoteAuthorization({stateStore: new FileAuthorizationStore(dataDir), registry, userId:'owner', helper, supported:true, intervalMs:60000, display:null, ...options});
  await service.initialize();
  const frames: any[] = [];
  const viewer = { id:'phone', userId:'owner', producerSessionIds:new Set<string>(), watchedSessionId:null, send:(event:any)=>frames.push(event) };
  registry.connect(viewer);
  const watch = async (target = viewer) => {
    registry.watch(target, service.sessionId);
    await service.inputQueue;
    return registry.list(target)[0];
  };
  return {dataDir,service,registry,viewer,frames,helper,watch,emitAudio:(frame:any)=>audioListener?.(frame),grant:()=>{screen=true;service.lastPermissionCheck=0;},close:async()=>{await service.close();await rm(dataDir,{recursive:true,force:true});}};
}

describe('CLI remote desktop', () => {
  it('reads and revokes an injected grant without creating a local authorization file', async () => {
    const stateStore = { readEnabled: async () => true, writeEnabled: vi.fn(async (_enabled: boolean) => {}) };
    const f = await fixture({ stateStore });
    try {
      expect(f.service.enabled).toBe(true);
      await f.service.action('disable');
      expect(stateStore.writeEnabled).toHaveBeenCalledWith(false);
      await expect(readFile(join(f.dataDir, 'remote-authorization.json'))).rejects.toMatchObject({code:'ENOENT'});
    } finally { await f.close(); }
  });

  it('shares the desktop with a read-only viewer without interrupting a safe handoff to manual control', async () => {
    const desktopControl = new DesktopControlCoordinator();
    const f = await fixture({ desktopControl });
    const agentRun = { sessionId: 'agent-first', runId: 'run-first' };
    const nextRun = { sessionId: 'agent-next', runId: 'run-next' };
    let finishAction: (() => void) | undefined;
    try {
      f.grant();
      await f.service.action('enable');
      const session = await f.watch();
      const active = desktopControl.execute(agentRun, false, () => new Promise<void>((resolve) => { finishAction = resolve; }));
      await Promise.resolve();
      f.registry.takeOver(f.viewer, session.id);
      expect(f.registry.list(f.viewer)[0].state).toBe('handoff-requested');
      expect(() => f.registry.input(f.viewer, session.id, { kind: 'pointer', action: 'down', x: 0, y: 0 })).toThrow('read-only');

      finishAction?.();
      await active;
      await f.service.inputQueue;
      const observe = vi.fn(async () => 'frame');
      const waiting = desktopControl.execute(nextRun, false, observe);
      const preview = { ...f.viewer, id: 'session-preview', watchedSessionId: null, send: vi.fn() };
      f.registry.connect(preview);
      await f.watch(preview);
      expect(preview.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'browser:frame' }));
      f.registry.unwatch(preview);
      expect(f.registry.list(f.viewer)[0]).toMatchObject({ state: 'user-controlled', isController: true });
      expect(observe).not.toHaveBeenCalled();
      f.registry.returnControl(f.viewer, session.id);
      await f.service.inputQueue;
      await expect(waiting).resolves.toBe('frame');
      expect(desktopControl.snapshot().owner).toEqual({ kind: 'agent', run: nextRun });
    } finally {
      finishAction?.();
      desktopControl.endRun(agentRun.runId);
      desktopControl.endRun(nextRun.runId);
      await f.close();
    }
  });

  it('keeps fast JPEG capture for fallback and other viewers while a video transport remains connected', async () => {
    vi.useFakeTimers();
    const f = await fixture({ intervalMs: 50 });
    const captures = () => f.helper.request.mock.calls.filter(([command]: any[]) => command.op === 'capture').length;
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      f.service.video.connected = true;
      f.service.video.playbackHealthy = true;
      const before = captures();
      await vi.advanceTimersByTimeAsync(1500);
      expect(captures()).toBe(before);
      await vi.advanceTimersByTimeAsync(550);
      expect(captures()).toBeGreaterThan(before);
      const second = { id: 'observer', userId: 'owner', producerSessionIds: new Set<string>(), watchedSessionId: null, send: vi.fn() };
      f.registry.connect(second); await f.watch(second);
      const withObserver = captures();
      await vi.advanceTimersByTimeAsync(300);
      expect(captures()).toBeGreaterThan(withObserver);
      f.registry.unwatch(second); await f.service.inputQueue;
      await f.service.video.handle({ kind: 'viewer-trace', event: 'jpeg-fallback' });
      f.service.lastInteractionAt = Date.now();
      const fallback = captures();
      await vi.advanceTimersByTimeAsync(100);
      expect(captures()).toBeGreaterThan(fallback);
    } finally { await f.close(); vi.useRealTimers(); }
  });

  it.each(['darwin', 'win32'])('shows %s component identity only in local authorization responses', async (platform) => {
    const f = await fixture({ platform });
    const path = platform === 'win32' ? 'C:\\Users\\test\\AppData\\Local\\AgentRoam\\RemoteDesktop\\agentroam-remote-desktop.exe' : '/Users/test/Library/Application Support/AgentRoamRemoteDesktop/Services.noindex/AgentRoam Remote Desktop.app';
    f.helper.describe = vi.fn(async () => ({ name: 'AgentRoam Remote Desktop', path, version: '0.2.0-preview.54' }));
    try {
      expect(await f.service.status()).toHaveProperty('component.path', path);
      expect(await f.service.status(false)).not.toHaveProperty('component');
      expect(f.helper.describe).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });
  it('requests OS permissions without enabling sharing or replacing its saved choice', async () => {
    const f = await fixture();
    try {
      const status = await f.service.action('request-permission', 'screen');
      expect(status.enabled).toBe(false);
      expect(f.helper.request).toHaveBeenCalledWith({op:'authorize',permission:'screen'});
      expect(f.helper.stop).toHaveBeenCalled();
      await expect(readFile(join(f.dataDir,'remote-authorization.json'),'utf8')).rejects.toMatchObject({code:'ENOENT'});
      f.grant();
      await f.service.action('enable');
      await f.service.action('request-permission','accessibility');
      expect((await f.service.status()).enabled).toBe(true);
      expect(JSON.parse(await readFile(join(f.dataDir,'remote-authorization.json'),'utf8'))).toEqual({enabled:true});
    } finally { await f.close(); }
  });

  it('stops the permission helper after a failed request without enabling sharing', async () => {
    const f = await fixture();
    try {
      f.helper.request.mockRejectedValueOnce(new Error('permission request failed'));
      await expect(f.service.action('request-permission','screen')).rejects.toThrow('permission request failed');
      expect(f.helper.stop).toHaveBeenCalled();
      expect((await f.service.status()).enabled).toBe(false);
    } finally { await f.close(); }
  });
  it('returns the native helper failure through the local authorization route', async () => {
    const f = await fixture();
    try {
      f.helper.start.mockRejectedValueOnce(new Error('helper bootstrap failed'));
      const req = Object.assign(Readable.from([JSON.stringify({ action: 'recheck' })]), request('127.0.0.1', {
        'content-type': 'application/json',
        'x-agentroam-device-id': 'paired',
      }), { url: '/api/remote-authorization', method: 'POST' });
      const res = { writeHead: vi.fn(), end: vi.fn() };
      await f.service.handle(req, res);
      expect(res.writeHead).toHaveBeenCalledWith(400, expect.objectContaining({ 'content-type': 'application/json' }));
      expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ error: 'helper bootstrap failed' });
    } finally { await f.close(); }
  });
  it('refines a stable read-only JPEG once within viewport and ACK limits, then resumes light frames on damage', async () => {
    const f = await fixture({ platform: 'darwin' });
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      f.service.previewStableAt = Date.now() - 700;
      f.service.notePreviewAck(40, 1100);
      expect(f.service.previewRefinementEdge(Date.now())).toBe(0);
      f.service.notePreviewAck(480, 3000);
      expect(f.service.previewRefinementEdge(Date.now())).toBe(0);
      f.service.previewBackoffUntil = 0;
      f.service.notePreviewAck(40, 3000);
      expect(f.service.previewRefinementEdge(Date.now())).toBe(1920);
      const before = f.service.sequence;
      f.helper.request.mockResolvedValueOnce({ ok: true, width: 1000, height: 800, originX: 0, originY: 0,
        refined: true, data: Buffer.alloc(100, 2).toString('base64') });
      await f.service.tick();
      expect(f.helper.request).toHaveBeenLastCalledWith({op:'capture',maxEdge:1920,maxBytes:240 * 1024});
      expect(f.service.sequence).toBe(before + 1);
      f.service.lastFramePublishedAt = Date.now() - 2100;
      await f.service.tick();
      expect(f.service.sequence).toBe(before + 1);
      f.service.publishFrame({ width: 1000, height: 800, originX: 0, originY: 0, data: Buffer.alloc(30, 3).toString('base64') });
      expect(f.service.sequence).toBe(before + 2);
      expect(f.service.previewRefined).toBe(false);
    } finally { await f.close(); }
  });

  it('deduplicates identical JPEGs and forwards mobile interaction without a capture restart', async () => {
    const f = await fixture();
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      const before = f.service.sequence;
      await f.service.tick(); await f.service.tick();
      expect(f.service.sequence).toBe(before);
      f.service.lastFramePublishedAt = Date.now() - 2100;
      await f.service.tick();
      expect(f.service.sequence).toBe(before + 1);
      f.registry.takeOver(f.viewer, f.service.sessionId); await f.service.inputQueue;
      const generation = f.service.generation;
      await f.registry.input(f.viewer, f.service.sessionId, {kind:'pointer',action:'move',x:0.5,y:0.5,mobile:true});
      await f.service.inputQueue;
      expect(f.helper.request).toHaveBeenCalledWith({op:'interaction'});
      expect(f.service.generation).toBe(generation);
      await f.service.tick();
      expect(f.helper.request).toHaveBeenCalledWith({op:'capture',maxEdge:960,maxBytes:65536});
    } finally { await f.close(); }
  });
  it('applies current receiver feedback without waiting for pending signaling', async () => {
    const f = await fixture();
    let finish!: () => void;
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      f.registry.takeOver(f.viewer, f.service.sessionId); await f.service.inputQueue;
      f.service.mediaChain = new Promise<void>(resolve => { finish = resolve; });
      f.service.video.connected = true;
      const apply = vi.spyOn(f.service.video, 'applyStats');
      f.registry.webrtcFromViewer(f.viewer, f.service.sessionId, { kind: 'stats', lossRate: 0.1, rttMs: 200 });
      await f.service.inputQueue;
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({ lossRate: 0.1, rttMs: 200 }));
    } finally { finish?.(); await f.close(); }
  });
  it('publishes full-duplex capability and gates microphone frames behind explicit start', async () => {
    const f = await fixture();
    try {
      f.grant(); await f.service.action('enable'); const session = await f.watch();
      expect(session.audioCapabilities).toEqual({fullDuplex:true,systemAudio:true,microphonePlayback:true,selfPlaybackExclusion:true});
      f.registry.takeOver(f.viewer, session.id); await f.service.inputQueue;

      f.registry.webrtcFromViewer(f.viewer, session.id, {kind:'audio-microphone',sequence:1,sampleRate:48000,channels:1,data:'AAE='});
      await f.service.inputQueue;
      expect(f.helper.request).not.toHaveBeenCalledWith(expect.objectContaining({op:'audio-play'}));

      f.registry.webrtcFromViewer(f.viewer, session.id, {kind:'audio-start'}); await f.service.inputQueue;
      expect(f.helper.request).toHaveBeenCalledWith({op:'audio-start'});
      expect(f.frames.at(-1)).toMatchObject({type:'browser:webrtc',data:{kind:'audio-state',state:'live'}});

      f.registry.webrtcFromViewer(f.viewer, session.id, {kind:'audio-microphone',sequence:2,sampleRate:48000,channels:1,data:'AAE='});
      await f.service.inputQueue;
      expect(f.helper.request).toHaveBeenCalledWith({op:'audio-play',sequence:2,sampleRate:48000,channels:1,data:'AAE='});
      f.emitAudio({event:'audio',sequence:3,sampleRate:48000,channels:2,data:'AAECAw=='});
      expect(f.frames.at(-1)).toMatchObject({type:'browser:webrtc',data:{kind:'audio-system',sequence:3}});
      const deliveredFrames = f.frames.length;
      f.emitAudio({event:'audio',sequence:4,sampleRate:48000,channels:2,data:'AAE='});
      expect(f.frames).toHaveLength(deliveredFrames);

      f.registry.webrtcFromViewer(f.viewer, session.id, {kind:'audio-stop'}); await f.service.inputQueue;
      expect(f.helper.request).toHaveBeenCalledWith({op:'audio-stop'});
      expect(f.frames.at(-1)).toMatchObject({data:{kind:'audio-state',state:'idle'}});
    } finally { await f.close(); }
  });
  it('bounds microphone work at the native playback queue', async () => {
    const f = await fixture();
    try {
      f.grant(); await f.service.action('enable'); const session = await f.watch();
      f.registry.takeOver(f.viewer, session.id); await f.service.inputQueue;
      f.registry.webrtcFromViewer(f.viewer, session.id, {kind:'audio-start'}); await f.service.inputQueue;
      let releaseFirst!: () => void;
      f.helper.request.mockImplementation((command:any) => command.op === 'audio-play'
        ? new Promise((resolve) => { if (!releaseFirst) releaseFirst = () => resolve({ok:true}); else resolve({ok:true}); })
        : Promise.resolve({ok:true}));
      f.helper.request.mockClear();
      for (let sequence = 1; sequence <= 10; sequence += 1) {
        f.registry.webrtcFromViewer(f.viewer, session.id, {kind:'audio-microphone',sequence,sampleRate:48000,channels:1,data:'AAE='});
      }
      await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
      expect(f.service.microphoneFramesQueued).toBe(4);
      releaseFirst(); await f.service.inputQueue;
      expect(f.helper.request.mock.calls.filter(([command]:any[]) => command.op === 'audio-play')).toHaveLength(4);
      expect(f.service.microphoneFramesQueued).toBe(0);
    } finally { await f.close(); }
  });
  it('rechecks permissions without enabling stopped sharing', async () => {
    const f = await fixture();
    try { f.grant(); const status = await f.service.action('recheck'); expect(status.screen).toBe(true); expect(status.enabled).toBe(false); expect(f.registry.list(f.viewer)).toEqual([]); expect(f.helper.stop).toHaveBeenCalled(); } finally { await f.close(); }
  });
  it('clears the screen warning on permission recovery without waiting for a viewer', async () => {
    const f = await fixture({ platform: 'darwin' });
    try {
      await f.service.action('authorize', 'screen');
      expect(await f.service.action('recheck')).toMatchObject({ screen: false, error: '请先授予屏幕录制权限' });
      f.grant();
      expect(await f.service.action('recheck')).toMatchObject({
        enabled: true, online: true, viewerCount: 0, screen: true, accessibility: true, error: null,
      });
      expect((await f.service.status()).error).toBeNull();
      expect(f.registry.list(f.viewer)[0].capabilityError).toBeFalsy();
      expect(f.helper.request).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'capture' }));
    } finally { await f.close(); }
  });
  it.each(['请在电脑的远程授权中授予辅助功能权限', '请先授予辅助功能权限'])(
    'keeps the input warning until accessibility is granted: %s', async warning => {
      const f = await fixture({ platform: 'darwin' });
      try {
        f.grant();
        await f.service.action('enable');
        f.service.error = warning;
        f.helper.request.mockResolvedValueOnce({ ok: true, screen: true, accessibility: false });
        expect((await f.service.action('recheck')).error).toBe(warning);
        expect((await f.service.action('recheck')).error).toBeNull();
      } finally { await f.close(); }
    },
  );
  it('does not launch on status, waits for permission, publishes frames and supports existing phone takeover/input', async () => {
    const f = await fixture();
    try {
      expect((await f.service.status()).enabled).toBe(false); expect(f.helper.start).not.toHaveBeenCalled();
      await f.service.action('authorize','screen');
      expect(f.registry.list(f.viewer)[0]).toMatchObject({availability:'unavailable',viewerCount:0});
      expect(f.helper.request.mock.calls.some(([command]:any[])=>command.op==='capture')).toBe(false);
      f.grant(); const session = await f.watch(); expect(session.availability).toBe('ready');
      expect(f.frames.some(e=>e.type==='browser:frame')).toBe(true);
      f.registry.takeOver(f.viewer,session.id); await f.service.inputQueue;
      expect(await f.service.status()).toMatchObject({ viewerCount: 1, controlState: 'user-controlled' });
      await f.registry.input(f.viewer,session.id,{kind:'pointer',action:'down',x:0.5,y:0.5,button:'left'}); await f.service.inputQueue;
      expect(f.helper.request).toHaveBeenCalledWith(expect.objectContaining({op:'down',x:500,y:400}));
      f.registry.returnControl(f.viewer,session.id); await f.service.inputQueue;
      expect(f.registry.list(f.viewer)[0].state).toBe('agent-controlled');
      expect(await f.service.status()).toMatchObject({ viewerCount: 1, controlState: 'agent-controlled' });
      await f.service.action('disable'); expect(f.registry.list(f.viewer)).toEqual([]);
    } finally { await f.close(); }
  });
  it('wakes video for accepted pointer, wheel, key, and text input only', async () => {
    const f = await fixture();
    const noteInteraction = vi.spyOn(f.service.video, 'noteInteraction');
    try {
      f.grant(); await f.service.action('enable'); const session = await f.watch();
      f.registry.takeOver(f.viewer, session.id); await f.service.inputQueue;
      const inputs = [
        {kind:'pointer',action:'move',x:0.2,y:0.3},
        {kind:'pointer',action:'wheel',x:0.2,y:0.3,deltaX:0,deltaY:120},
        {kind:'key',action:'down',key:'a',code:'KeyA',modifiers:[]},
        {kind:'key',action:'down',text:'中文',key:'',code:'',modifiers:[]},
      ];
      for (const input of inputs) {
        await f.registry.input(f.viewer, session.id, input as any);
        await f.service.inputQueue;
      }
      expect(noteInteraction).toHaveBeenCalledTimes(inputs.length);

      f.service.bounds = null;
      await f.registry.input(f.viewer, session.id, {kind:'pointer',action:'down',x:0,y:0} as any);
      await f.service.inputQueue;
      expect(noteInteraction).toHaveBeenCalledTimes(inputs.length);
    } finally { await f.close(); }
  });
  it('rejects unauthenticated and non-local authorization before launching native code', async () => {
    const f = await fixture();
    try {
      for (const headers of [{host:'localhost:3009'}, {host:'tunnel.example','x-agentroam-device-id':'paired'}]) {
        const req = Object.assign(Readable.from([JSON.stringify({action:'authorize',permission:'screen'})]), request('127.0.0.1',headers), {url:'/api/remote-authorization',method:'POST'});
        const res = {writeHead:vi.fn(),end:vi.fn()}; await f.service.handle(req,res);
        expect([401,403]).toContain(res.writeHead.mock.calls[0][0]);
      }
      expect(f.helper.start).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });
  it('does not publish a late capture after stop', async () => {
    const f = await fixture();
    try {
      let finish!: (value:any)=>void; f.grant();
      f.helper.request.mockImplementation(async (cmd:any) => {
        if (cmd.op === 'status') return {ok:true,screen:true,accessibility:true};
        if (cmd.op === 'capture') return new Promise(resolve => { finish=resolve; });
        return {ok:true};
      });
      await f.service.action('enable');
      const start = f.watch();
      await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));
      await f.service.action('disable');
      finish({data:Buffer.alloc(30).toString('base64'),width:100,height:100}); await start;
      expect(f.registry.list(f.viewer)).toEqual([]);
    } finally { await f.close(); }
  });
  it('applies return/takeover states immediately while media teardown is still in flight', async () => {
    const f = await fixture();
    let releaseVideoOff: (() => void) | undefined;
    try {
      f.grant();
      f.helper.request.mockImplementation(async (cmd:any) => {
        if (cmd.op === 'status') return {ok:true,screen:true,accessibility:true};
        if (cmd.op === 'video' && cmd.enabled === false) return new Promise<void>((resolve) => { releaseVideoOff = resolve; });
        if (cmd.op === 'capture') return {ok:true,data:Buffer.alloc(30,1).toString('base64'),width:1000,height:800,originX:0,originY:0};
        return {ok:true};
      });
      await f.service.action('enable');
      const sessionId = f.service.sessionId;
      await f.watch();
      f.registry.takeOver(f.viewer, sessionId); await f.service.inputQueue;
      expect(f.registry.list(f.viewer)[0].state).toBe('user-controlled');
      // The werift/helper teardown (video off) hangs below; neither the return
      // nor a fast re-takeover may inherit that delay.
      f.registry.returnControl(f.viewer, sessionId); await f.service.inputQueue;
      expect(f.registry.list(f.viewer)[0].state).toBe('agent-controlled');
      f.registry.takeOver(f.viewer, sessionId); await f.service.inputQueue;
      expect(f.registry.list(f.viewer)[0].state).toBe('user-controlled');
    } finally {
      releaseVideoOff?.();
      await f.close();
    }
  });
});

it('authorizes through the actual private CLI discovery and pairing gateway without browser pairing', async () => {
  const { createServer } = await import('node:http');
  const { createDesktopDiscovery } = await import('../../../server/lib/pairing/desktop-discovery.mjs');
  const { createDevicePairingGateway } = await import('../../../server/lib/pairing/device-pairing-gateway.mjs');
  const { localServiceRequest } = await import('../../../cli/src/service/local-service-request.js');
  const { authorizeRemoteDesktop } = await import('../../../cli/src/service/desktop-authorization.js');
  const f = await fixture();
  const registry = join(f.dataDir,'discovery');
  const desktop = createDesktopDiscovery({dataDir:f.dataDir,directory:registry});
  const gateway = createDevicePairingGateway({dataDir:f.dataDir,desktop,owner:{userId:'owner',username:'local'},consoleStore:{}});
  const server = createServer((req,res)=>{
    if (desktop.handle(req,res)) return;
    void gateway.handle(req,res).then(async handled=>{ if(!handled) await f.service.handle(req,res); });
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  await desktop.publish((server.address() as any).port);
  const original = f.helper.request.getMockImplementation();
  f.helper.request.mockImplementation(async (cmd:any)=>{ if(cmd.op==='authorize') f.grant(); return original(cmd); });
  const phases:any[] = [];
  const prepareMacComponent = vi.fn(async () => {});
  try {
    const success = await authorizeRemoteDesktop(f.dataDir, {
      platform:'darwin',isTTY:true,confirm:async()=>true,log:vi.fn(),wait:async()=>{},
      prepareMacComponent,
      request:async(dataDir,body)=>{
        const status:any = await localServiceRequest(dataDir,'/api/remote-authorization',{
          registry,method:body?'POST':'GET',body,
        });
        phases.push({body,status}); return status;
      },
    });
    expect(success).toBe(true);
    expect(prepareMacComponent).toHaveBeenCalledWith('screen');
    expect(gateway.store.list()).toEqual([]);
    expect(phases.find(p=>p.body?.action==='request-permission').status.enabled).toBe(false);
    expect(phases.at(-1).status).toMatchObject({enabled:true,screen:true,accessibility:true,error:null});
    expect(JSON.parse(await readFile(join(f.dataDir,'remote-authorization.json'),'utf8'))).toEqual({enabled:true});
    const auth = desktop.headers();
    const body = JSON.stringify({action:'request-permission',permission:'screen'});
    for (const headers of [ {'x-agentroam-device-id':'desktop'}, {'x-agentroam-desktop-token':'b'.repeat(64)} ]) {
      expect((await fetch(`${base}/api/remote-authorization`,{method:'POST',headers:{...headers,'x-forwarded-for':'192.0.2.10','content-type':'application/json'},body})).status).toBe(401);
    }
    expect((await fetch(`${base}/api/remote-authorization`,{method:'POST',headers:{...auth,'content-type':'application/json','x-forwarded-for':'127.0.0.1'},body})).status).toBe(403);
    await f.service.action('disable');
    // Existing browser authorize requests still implicitly enable sharing.
    const pending = gateway.store.exchange(gateway.store.createCode().code,'Local browser');
    gateway.store.decide(pending.request.id,pending.request.phrase,true);
    const paired = gateway.store.poll(pending.claimToken);
    const response = await fetch(`${base}/api/remote-authorization`,{method:'POST',
      headers:{cookie:`agentroam_device_session=${paired.token}`,origin:base,'content-type':'application/json'},
      body:JSON.stringify({action:'authorize',permission:'screen'}),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({enabled:true});
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve()));
    gateway.close(); await desktop.close(); await f.close();
  }
});

it('uses the real pairing gateway: rejects spoofed, forwarded and revoked devices', async () => {
  const { createServer } = await import('node:http');
  const { DevicePairingStore } = await import('../../../server/lib/pairing/device-pairing-store.mjs');
  const { createDevicePairingGateway } = await import('../../../server/lib/pairing/device-pairing-gateway.mjs');
  const f = await fixture();
  const store = new DevicePairingStore(f.dataDir);
  const gateway = createDevicePairingGateway({ dataDir:f.dataDir, store, desktop:{authenticate:()=>false}, owner:{userId:'owner',username:'local'}, consoleStore:{} });
  const server = createServer((req,res)=>{ void gateway.handle(req,res).then(async handled=>{if(!handled) await f.service.handle(req,res);}); });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const forwarded = {'x-forwarded-for':'192.0.2.10'};
    expect((await fetch(`${base}/api/remote-authorization`,{headers:{...forwarded,'x-agentroam-device-id':'spoof'}})).status).toBe(401);
    const pending = store.exchange(store.createCode().code,'Computer');
    store.decide(pending.request.id,pending.request.phrase,true);
    const paired = store.poll(pending.claimToken);
    const headers = {cookie:`agentroam_device_session=${paired.token}`};
    expect((await fetch(`${base}/api/remote-authorization`,{headers})).status).toBe(200);
    expect((await fetch(`${base}/api/remote-authorization`,{headers:{...headers,'x-forwarded-for':'127.0.0.1'}})).status).toBe(403);
    const remoteHeaders = {...headers, 'x-forwarded-for':'192.168.1.10'};
    const remoteStatus = await fetch(`${base}/api/remote-authorization/status`, {headers: remoteHeaders});
    expect(remoteStatus.status).toBe(200);
    expect(await remoteStatus.json()).toMatchObject({local:false, enabled:false, screen:false, online:false});
    expect((await fetch(`${base}/api/remote-authorization/status`, {method:'POST', headers:{...remoteHeaders, origin:base}})).status).toBe(405);
    expect((await fetch(`${base}/api/remote-authorization/status`, {headers:{...forwarded,'x-agentroam-device-id':'spoof'}})).status).toBe(401);
    expect(f.helper.start).not.toHaveBeenCalled();
    store.revoke(paired.device.id);
    expect((await fetch(`${base}/api/remote-authorization/status`, {headers:remoteHeaders})).status).toBe(401);
    expect((await fetch(`${base}/api/remote-authorization`,{headers:remoteHeaders})).status).toBe(401);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); gateway.close(); await f.close(); }
});

it('switches the video source and maps input to the selected display without replacing the peer', async () => {
  const f = await fixture();
  let selected = '1';
  const displays = () => [{id:'1',label:'第 1 屏',primary:true,selected:selected==='1'},{id:'2',label:'第 2 屏',primary:false,selected:selected==='2'}];
  const frame = () => ({data:Buffer.alloc(30,1).toString('base64'),width:selected==='1'?1000:1600,height:900,originX:selected==='1'?0:-1600,originY:-100,displays:displays()});
  f.helper.request.mockImplementation(async(cmd:any)=>{
    if(cmd.op==='status') return {screen:true,accessibility:true};
    if(cmd.op==='set-display') {selected=cmd.displayId;return frame();}
    if(cmd.op==='capture') return frame();
    return {ok:true};
  });
  const peer={};f.service.video.peer=peer;f.service.video.connected=true;
  const pause=vi.spyOn(f.service.video,'pause');const resume=vi.spyOn(f.service.video,'resume');
  try {
    f.grant();await f.service.action('enable');
    await f.watch();
    expect(f.registry.list(f.viewer)[0].displays?.[0].selected).toBe(true);
    f.registry.takeOver(f.viewer,f.service.sessionId);await f.service.inputQueue;
    f.registry.setDisplay(f.viewer,f.service.sessionId,'2');await f.service.inputQueue;
    expect(f.registry.list(f.viewer)[0].displays?.[1].selected).toBe(true);
    expect(f.registry.list(f.viewer)[0].state).toBe('user-controlled');
    expect(f.service.video.peer).toBe(peer);expect(pause).toHaveBeenCalledOnce();expect(resume).toHaveBeenCalledOnce();
    expect(f.helper.request).toHaveBeenCalledWith({op:'video',enabled:true});
    await f.registry.input(f.viewer,f.service.sessionId,{kind:'pointer',action:'move',x:0.5,y:0.5});await f.service.inputQueue;
    expect(f.helper.request).toHaveBeenCalledWith({op:'move',x:-800,y:350,button:'left',click:1});
    expect(()=>f.registry.setDisplay(f.viewer,f.service.sessionId,'missing')).toThrow('unknown display');
  } finally {f.service.video.peer=null;await f.close();}
});

it('restores the selected Mac display across helper restarts and accepts a fallback after disconnection', async () => {
  const f = await fixture({ platform: 'darwin' });
  let primary = '1';
  let selected = primary;
  let connected = ['1', '2'];
  const frame = () => ({
    data: Buffer.alloc(30, 1).toString('base64'), width: 1000, height: 900,
    originX: selected === '1' ? 0 : 1000, originY: 0, displayId: selected,
    displays: connected.map(id => ({ id, label: id, primary: id === primary, selected: id === selected })),
  });
  f.helper.stop.mockImplementation(async () => { selected = primary; });
  f.helper.request.mockImplementation(async (cmd: any) => {
    if (cmd.op === 'status') return { screen: true, accessibility: true };
    if (cmd.op === 'set-display' || cmd.op === 'capture') {
      if (connected.includes(cmd.displayId)) selected = cmd.displayId;
      if (!connected.includes(selected)) selected = connected[0];
      return frame();
    }
    return { ok: true };
  });
  try {
    f.grant(); await f.service.action('enable'); await f.watch();
    expect(f.service.selectedDisplayId).toBe('1');
    // The OS changes its primary screen while the helper is restarted.
    primary = '2';
    await f.service.updateViewerCount(0);
    await f.service.stopIdleCapture();
    await f.service.updateViewerCount(1);
    expect(f.service.selectedDisplayId).toBe('1');
    expect(f.helper.request).toHaveBeenCalledWith(expect.objectContaining({ op: 'capture', displayId: '1' }));
    f.registry.setDisplay(f.viewer, f.service.sessionId, '2'); await f.service.inputQueue;
    primary = '1';
    await f.service.action('restart');
    expect(f.service.selectedDisplayId).toBe('2');
    expect(f.service.bounds.originX).toBe(1000);
    connected = ['1'];
    await f.service.tick();
    expect(f.service.selectedDisplayId).toBe('1');
    expect(f.service.bounds.originX).toBe(0);
  } finally { await f.close(); }
});

it('discards a capture and input queued for the old screen while switching',async()=>{
  const f=await fixture();let finish:any;let slow=false;
  const displays=[{id:'1',label:'one',selected:true,primary:true},{id:'2',label:'two',selected:false,primary:false}];
  const frame={data:Buffer.alloc(30).toString('base64'),width:100,height:100,originX:0,originY:0,displays};
  f.helper.request.mockImplementation(async(cmd:any)=>{
    if(cmd.op==='status')return{screen:true,accessibility:true};
    if(cmd.op==='capture'&&slow)return new Promise(resolve=>{finish=resolve;});
    if(cmd.op==='set-display')return{...frame,originX:100,displays:displays.map(d=>({...d,selected:d.id==='2'}))};
    return frame;
  });
  try{
    f.grant();await f.service.action('enable');await f.watch();f.registry.takeOver(f.viewer,f.service.sessionId);await f.service.inputQueue;
    slow=true;const tick=f.service.tick();await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));
    f.registry.setDisplay(f.viewer,f.service.sessionId,'2');
    const input=f.registry.input(f.viewer,f.service.sessionId,{kind:'pointer',action:'down',x:0,y:0});
    const before=f.service.sequence;finish(frame);await tick;await f.service.inputQueue;
    expect(f.service.sequence).toBe(before+1);
    await input;expect(f.service.error).toContain('屏幕正在切换');
    expect(f.helper.request.mock.calls.some(([cmd]:any)=>cmd.op==='down')).toBe(false);
    expect(f.service.bounds.originX).toBe(100);
  }finally{await f.close();}
});

it('changes quality on the selected display, acknowledges the applied profile, and preserves the stream',async()=>{
  const f=await fixture();let quality='hd';let reject=false;
  const displays=[{id:'1',label:'one',selected:false,primary:true},{id:'2',label:'two',selected:true,primary:false}];
  f.helper.request.mockImplementation(async(cmd:any)=>{
    if(cmd.op==='status')return{screen:true,accessibility:true};
    if(cmd.op==='set-quality') {if(reject)throw new Error('编码器不可用');quality=cmd.quality;}
    return{data:Buffer.alloc(30).toString('base64'),width:1440,height:900,originX:-1440,originY:0,displays,quality};
  });
  const peer={};f.service.video.peer=peer;f.service.video.connected=true;
  try{
    f.grant();await f.service.action('enable');await f.watch();expect(f.service.quality).toBe('hd');
    f.registry.takeOver(f.viewer,f.service.sessionId);await f.service.inputQueue;
    for(const next of ['smooth','original','hd']){
      f.registry.webrtcFromViewer(f.viewer,f.service.sessionId,{kind:'quality',quality:next});await f.service.inputQueue;
      expect(f.service.quality).toBe(next);expect(f.service.video.peer).toBe(peer);
      expect(f.frames.at(-1)).toMatchObject({type:'browser:webrtc',data:{kind:'quality-state',quality:next}});
      expect(f.service.bounds.originX).toBe(-1440);expect(f.service.displays[1].selected).toBe(true);
    }
    await expect(f.service.setQuality('invalid')).rejects.toThrow('未知画质');
    reject=true;f.registry.webrtcFromViewer(f.viewer,f.service.sessionId,{kind:'quality',quality:'original'});await f.service.inputQueue;
    expect(f.frames.at(-1).data).toMatchObject({quality:'hd',error:'编码器不可用'});
    expect(f.service.switching).toBe(false);
  }finally{f.service.video.peer=null;await f.close();}
});

it('supports only the shipped Windows x64 and macOS arm64 versions', async () => {
  const { supportsRemoteDesktop } = await import('./remote-authorization.mjs');
  expect(supportsRemoteDesktop('win32','x64','10.0.22631')).toBe(true);
  expect(supportsRemoteDesktop('win32','x64','6.3.9600')).toBe(false);
  expect(supportsRemoteDesktop('win32','arm64','10.0.22631')).toBe(false);
  expect(supportsRemoteDesktop('darwin','arm64','23.0.0')).toBe(true);
  expect(supportsRemoteDesktop('darwin','x64','23.0.0')).toBe(false);
  expect(supportsRemoteDesktop('linux','x64','6.10.0')).toBe(false);
});

it('publishes voice only where self-excluding system loopback exists', () => {
  expect(remoteAudioCapabilities('darwin','23.0.0')).toMatchObject({fullDuplex:true,selfPlaybackExclusion:true});
  expect(remoteAudioCapabilities('win32','10.0.20348')).toMatchObject({fullDuplex:true,selfPlaybackExclusion:true});
  expect(remoteAudioCapabilities('win32','10.0.22631')).toMatchObject({fullDuplex:true,selfPlaybackExclusion:true});
  expect(remoteAudioCapabilities('win32','10.0.19045')).toBeUndefined();
  expect(remoteAudioCapabilities('linux','6.10.0')).toBeUndefined();
});

it('uses explicit Windows sharing and releases input when a viewer disconnects or the desktop locks', async () => {
  const f = await fixture(); f.service.platform = 'win32';
  try {
    await expect(f.service.action('authorize','screen')).rejects.toThrow('直接点击开启共享');
    expect(f.helper.start).not.toHaveBeenCalled();
    f.grant(); await f.service.action('enable');
    expect(await f.service.status()).toMatchObject({platform:'win32',enabled:true,online:true});
    await f.watch(); f.registry.takeOver(f.viewer,f.service.sessionId); await f.service.inputQueue;
    f.registry.disconnect(f.viewer); await f.service.inputQueue;
    expect(f.helper.request).toHaveBeenCalledWith({op:'release'});
    const secondViewer = { id:'phone-2', userId:'owner', producerSessionIds:new Set<string>(), watchedSessionId:null, send:vi.fn() };
    f.registry.connect(secondViewer); await f.watch(secondViewer);
    f.registry.takeOver(secondViewer,f.service.sessionId); await f.service.inputQueue;
    f.registry.webrtcFromViewer(secondViewer,f.service.sessionId,{kind:'audio-start'}); await f.service.inputQueue;
    f.helper.request.mockClear();
    f.service.lastPermissionCheck=0;
    f.helper.request.mockImplementation(async (cmd:any) => cmd.op==='status' ? {screen:false,accessibility:false,error:'Windows locked'} : {ok:true});
    await f.service.tick();
    expect(await f.service.status()).toMatchObject({screen:false,online:true,error:'Windows locked'});
    expect(f.registry.list(f.viewer)[0]).toMatchObject({availability:'unavailable',platform:'win32'});
    expect(f.service.bounds).toBeNull();
    expect(f.helper.request).toHaveBeenCalledWith({op:'audio-stop'});
  } finally {await f.close();}
});

it('keeps a Windows session visible when sharing starts while locked and validates system action targets', async () => {
  const system = {
    probe: vi.fn(async () => ({available:true,locked:true})),
    wake: vi.fn(async () => ({ok:true,woke:true})),
    unlock: vi.fn(async () => ({ok:true})),
  };
  const f = await fixture({platform:'win32',system});
  f.helper.request.mockImplementation(async (cmd:any) => {
    if (cmd.op === 'status') return {ok:true,screen:false,accessibility:false,locked:true,error:'Windows 已锁屏'};
    return {ok:true};
  });
  try {
    await f.service.action('enable');
    expect(f.registry.list(f.viewer)[0]).toMatchObject({
      id:f.service.sessionId, platform:'win32', online:true, availability:'unavailable', capabilityErrorCode:'desktop-locked',
    });
    expect(await f.service.status()).toMatchObject({online:true,locked:true,unlock:'available'});
    await expect(f.service.systemAction('wake',{sessionId:'stale'})).rejects.toThrow('会话已失效');
    await expect(f.service.systemAction('wake',{sessionId:f.service.sessionId})).resolves.toMatchObject({ok:true});
    expect(system.wake).toHaveBeenCalledOnce();
    await f.service.systemAction('unlock',{sessionId:f.service.sessionId,password:'123456'});
    expect(system.unlock).toHaveBeenCalledWith('123456');
    await f.service.systemAction('lock',{sessionId:f.service.sessionId});
    expect(f.helper.request).toHaveBeenCalledWith({op:'lock'});
  } finally { await f.close(); }
});

it('wakes macOS on the first viewer and reports a platform-correct locked state', async () => {
  const display = { start:vi.fn(async()=>({ok:true,held:true})), wake:vi.fn(async()=>({ok:true,woke:true})), stop:vi.fn(async()=>({ok:true,held:false})) };
  const f = await fixture({platform:'darwin',display});
  f.helper.request.mockImplementation(async (cmd:any) => {
    if (cmd.op === 'status') return {ok:true,screen:false,accessibility:true,locked:true};
    return {ok:true};
  });
  const secondViewer = { id:'phone-2', userId:'owner', producerSessionIds:new Set<string>(), watchedSessionId:null, send:vi.fn() };
  f.registry.connect(secondViewer);
  try {
    await f.service.action('enable');
    expect(f.registry.list(f.viewer)[0]).toMatchObject({
      platform:'darwin', availability:'unavailable', capabilityError:'macOS 已锁屏', capabilityErrorCode:'desktop-locked',
    });
    f.helper.request.mockClear();
    await f.watch();
    expect(display.start).toHaveBeenCalledOnce();
    expect(f.helper.request.mock.calls.filter(([command]:any[]) => command.op === 'wake')).toHaveLength(1);
    await f.watch(secondViewer);
    expect(display.start).toHaveBeenCalledOnce();
    expect(f.helper.request.mock.calls.filter(([command]:any[]) => command.op === 'wake')).toHaveLength(1);
    await expect(f.service.systemAction('wake',{sessionId:f.service.sessionId})).resolves.toMatchObject({ok:true});
    expect(display.wake).toHaveBeenCalledOnce();
    await expect(f.service.systemAction('unlock',{sessionId:f.service.sessionId,password:'secret'})).rejects.toThrow('仅支持 Windows');
  } finally { await f.close(); }
});

it('invalidates Windows input coordinates and releases held input when capture fails', async () => {
  const f=await fixture();f.service.platform='win32';
  try {
    f.grant();await f.service.action('enable');await f.watch();expect(f.service.bounds).not.toBeNull();
    f.helper.request.mockImplementation(async(cmd:any)=>{if(cmd.op==='capture')throw new Error('DXGI access lost');return {ok:true,screen:true,accessibility:true};});
    await f.service.tick();
    expect(f.service.bounds).toBeNull();
    expect(f.helper.request).toHaveBeenCalledWith({op:'release'});
    expect(await f.service.status()).toMatchObject({online:true,error:'DXGI access lost'});
  } finally {await f.close();}
});

it('stops capture three seconds after the last viewer leaves and cancels the stop on reconnect', async () => {
  const display = { start:vi.fn(async()=>({ok:true,held:true})), wake:vi.fn(async()=>({ok:true,woke:true})), stop:vi.fn(async()=>({ok:true,held:false})) };
  const f = await fixture({idleDelayMs:20,platform:'darwin',display});
  try {
    f.grant(); await f.service.action('enable'); const session = await f.watch();
    const captureCalls = () => f.helper.request.mock.calls.filter(([command]:any[]) => command.op === 'capture').length;
    expect(captureCalls()).toBeGreaterThan(0);
    f.registry.takeOver(f.viewer,session.id); await f.service.inputQueue;
    f.registry.webrtcFromViewer(f.viewer,session.id,{kind:'audio-start'}); await f.service.inputQueue;
    f.helper.request.mockClear();

    f.registry.unwatch(f.viewer); await f.service.inputQueue;
    expect(f.helper.request).toHaveBeenCalledWith({op:'audio-stop'});
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.watch();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(f.helper.request.mock.calls.some(([command]:any[]) => command.op === 'stop-capture')).toBe(false);
    expect(display.stop).not.toHaveBeenCalled();

    f.registry.unwatch(f.viewer); await f.service.inputQueue;
    await vi.waitFor(() => expect(f.helper.request.mock.calls.some(([command]:any[]) => command.op === 'stop-capture')).toBe(true));
    expect(f.helper.stop).toHaveBeenCalled();
    expect(display.stop).toHaveBeenCalledOnce();
    expect(f.registry.list(f.viewer)[0]).toMatchObject({availability:'starting',viewerCount:0});
  } finally { await f.close(); }
});

it('keeps capture active until the final phone stops watching', async () => {
  const f = await fixture({idleDelayMs:10});
  const secondViewer = { id:'phone-2', userId:'owner', producerSessionIds:new Set<string>(), watchedSessionId:null, send:vi.fn() };
  f.registry.connect(secondViewer);
  try {
    f.grant(); await f.service.action('enable'); await f.watch(); await f.watch(secondViewer);
    f.helper.request.mockClear(); f.helper.stop.mockClear();
    f.registry.unwatch(f.viewer); await f.service.inputQueue;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.helper.stop).not.toHaveBeenCalled();

    f.registry.unwatch(secondViewer); await f.service.inputQueue;
    await vi.waitFor(() => expect(f.helper.stop).toHaveBeenCalled());
    expect(f.helper.request).toHaveBeenCalledWith({op:'stop-capture'});
  } finally { await f.close(); }
});

it('waits for owned capture and helper shutdown when the service closes', async () => {
  const f = await fixture();
  f.grant(); await f.service.action('enable'); await f.watch();
  f.helper.request.mockClear(); f.helper.stop.mockClear();
  await f.close();
  expect(f.helper.request).toHaveBeenCalledWith({op:'stop-capture'});
  expect(f.helper.stop).toHaveBeenCalledOnce();
});

it('closes the owned helper before waiting for stalled media teardown', async () => {
  const f = await fixture();
  f.grant(); await f.service.action('enable'); await f.watch();
  let releaseVideo!: () => void;
  vi.spyOn(f.service.video, 'stop').mockImplementation(() => new Promise<void>((resolve) => { releaseVideo = resolve; }));
  f.helper.stop.mockClear();
  f.helper.stop.mockImplementation(async () => { releaseVideo(); });
  await f.close();
  expect(f.helper.stop).toHaveBeenCalledOnce();
});

it('only reuses a mobile Mac wheel anchor for adjacent frames on the same capture display', async () => {
  const f = await fixture({ platform: 'darwin' });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    f.service.bounds = { originX: -1000, originY: 0, width: 1000, height: 800 };
    f.helper.request.mockClear();
    const wheel = { kind: 'pointer', action: 'wheel', mobile: true, x: 0.5, y: 0.5, deltaX: 0, deltaY: 12 };
    await f.service.dispatch(wheel);
    clock.mockReturnValue(1016);
    await f.service.dispatch(wheel);
    expect(f.helper.request.mock.calls.map(([cmd]: any[]) => cmd.op)).toEqual(['move', 'wheel', 'wheel']);
    expect(f.helper.request).toHaveBeenCalledWith({ op: 'move', x: -500, y: 400 });
    for (const change of [
      () => clock.mockReturnValue(1100),
      () => { wheel.x = 0.4; },
      () => { f.service.generation++; },
      () => f.service.dispatch({ kind: 'key', code: 'Tab', action: 'up' }),
      () => f.service.releaseInput(),
      () => { wheel.mobile = false; },
    ]) {
      await change();
      f.helper.request.mockClear();
      await f.service.dispatch(wheel);
      expect(f.helper.request.mock.calls.map(([cmd]: any[]) => cmd.op)).toEqual(['move', 'wheel']);
    }
  } finally { clock.mockRestore(); await f.close(); }
});

describe('read-only input probes', () => {
  it('uses display coordinates without posting a move, press or release', async () => {
    const f = await fixture();
    try {
      f.service.bounds = { originX: -1000, originY: 0, width: 1000, height: 800 };
      f.helper.request.mockClear();
      await f.service.dispatch({ kind: 'pointer', action: 'move', probe: true, x: .5, y: .5 });
      expect(f.helper.request.mock.calls).toEqual([[{ op: 'hit-test', x: -500, y: 400 }]]);
      expect(f.service.pointerDown).not.toBe(true);
    } finally { await f.close(); }
  });
});


describe('capture failure recovery', () => {
  const userStopped = () => Object.assign(new Error('The stream was stopped by the user'), {
    domain: 'com.apple.ScreenCaptureKit.SCStreamErrorDomain', code: -3817,
  });
  const captures = (f: Awaited<ReturnType<typeof fixture>>) => f.helper.request.mock.calls.filter(([cmd]: any[]) => cmd.op === 'capture').length;

  it('persists a user stop, releases capture, and resumes only after an explicit enable', async () => {
    const display = { start: vi.fn(async () => ({})), stop: vi.fn(async () => {}) };
    const f = await fixture({ platform: 'darwin', display });
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      f.helper.stop.mockClear();
      f.helper.request.mockRejectedValueOnce(userStopped());
      await f.service.tick();
      expect(await f.service.status()).toMatchObject({ enabled: false, online: false, viewerCount: 0, screen: true, accessibility: true });
      expect(f.service.error).toContain('用户停止');
      expect(f.helper.request).toHaveBeenCalledWith({ op: 'stop-capture' });
      expect(f.helper.stop).toHaveBeenCalledOnce();
      expect(display.stop).toHaveBeenCalledOnce();
      expect(JSON.parse(await readFile(join(f.dataDir, 'remote-authorization.json'), 'utf8'))).toEqual({ enabled: false });
      const count = captures(f);
      await f.service.action('recheck');
      expect((await f.service.status()).error).toContain('用户停止');
      await f.service.onEvent({ type: 'browser:state', session: { id: f.service.sessionId, viewerCount: 1 } });
      f.service.retryAt = 0;
      await f.service.tick(); await f.service.tick();
      expect(captures(f)).toBe(count);
      expect(f.registry.list(f.viewer)).toEqual([]);
      await f.service.action('enable'); await f.watch();
      expect(captures(f)).toBe(count + 1);
      expect(f.registry.list(f.viewer)[0].availability).toBe('ready');
      expect(f.service.error).toBeNull();
    } finally { await f.close(); }
  });

  it('bounds rapid stream failures even when a restart briefly produces a frame', async () => {
    const f = await fixture();
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      const request = f.helper.request.getMockImplementation();
      let failing = true;
      f.helper.request.mockImplementation(async (cmd: any) => {
        if (cmd.op === 'capture' && failing) throw new Error('capture connection interrupted');
        return request(cmd);
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        f.service.retryAt = 0;
        await f.service.tick();
        expect(f.service.captureFailures).toBe(attempt);
        if (attempt < 3) {
          const count = captures(f);
          await f.service.tick();
          expect(captures(f)).toBe(count);
          failing = false; f.service.retryAt = 0; await f.service.tick(); failing = true;
          expect(f.service.enabled).toBe(true);
        }
      }
      expect(f.service.enabled).toBe(false);
      expect(f.service.error).toContain('反复失败');
      const count = captures(f);
      f.service.retryAt = 0; await f.service.tick();
      expect(captures(f)).toBe(count);
      expect(f.helper.request).toHaveBeenCalledWith({ op: 'stop-capture' });
    } finally { await f.close(); }
  });

  it('renews the retry budget after sustained healthy capture and matches the native error domain', async () => {
    const f = await fixture();
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      f.helper.request.mockRejectedValueOnce(Object.assign(new Error('unrelated failure'), { code: -3817, domain: 'Other' }));
      await f.service.tick();
      expect(f.service.enabled).toBe(true);
      expect(f.service.captureFailures).toBe(1);
      f.service.retryAt = 0; await f.service.tick();
      expect(f.service.captureFailures).toBe(1);
      f.service.captureHealthySince = Date.now() - 30_001;
      await f.service.tick();
      expect(f.service.captureFailures).toBe(0);
      f.helper.request.mockRejectedValueOnce(new Error('new interruption'));
      await f.service.tick();
      expect(f.service.enabled).toBe(true);
      expect(f.service.captureFailures).toBe(1);
    } finally { await f.close(); }
  });

  it('closes the helper to unblock media teardown when capture is stopped by the user', async () => {
    const f = await fixture();
    try {
      f.grant(); await f.service.action('enable'); await f.watch();
      let finishMedia!: () => void;
      vi.spyOn(f.service.video, 'stop').mockImplementation(() => new Promise<void>(resolve => { finishMedia = resolve; }));
      f.helper.stop.mockImplementation(async () => { finishMedia(); });
      f.helper.request.mockRejectedValueOnce(userStopped());
      await f.service.tick();
      expect(f.service.enabled).toBe(false);
      expect(f.service.tickPromise).toBeNull();
    } finally { await f.close(); }
  });
});

it('waits for actual reliable native dispatch and rejects queued old-lease actions at execution', async () => {
  const f = await fixture();
  try {
    f.grant(); await f.service.action('enable'); const session = await f.watch();
    f.registry.takeOver(f.viewer, session.id); await f.service.inputQueue;
    const context = { controllerId: f.viewer.id, epoch: 1, stream: 'input-stream-1234567890', version: 2 };
    f.registry.enableDirectInput(f.service.peer, session.id, context); f.helper.request.mockClear();
    const first = f.registry.directReliableInput(f.service.peer, session.id, context, { stream: context.stream, index: 1, sequence: 1,
      input: { kind: 'key', action: 'down', text: '只执行一次' } });
    expect(await first).toMatchObject({ ok: true });
    const duplicate = await f.registry.input(f.viewer, session.id, { kind: 'key', action: 'down', text: '只执行一次',
      direct: { stream: context.stream, index: 1, sequence: 1 } });
    expect(duplicate).toEqual(await first); expect(f.helper.request.mock.calls.filter(([cmd]: any[]) => ['text', 'unicode_text'].includes(cmd.op))).toHaveLength(1);
    let unblock!: () => void; f.service.inputQueue = new Promise(resolve => { unblock = resolve; });
    const second = f.registry.directReliableInput(f.service.peer, session.id, context, { stream: context.stream, index: 2, sequence: 2,
      input: { kind: 'pointer', action: 'down', x: .2, y: .3 } });
    const rejection = expect(second).rejects.toMatchObject({ code: 'ESTALE' });
    f.registry.returnControl(f.viewer, session.id); unblock(); await f.service.inputQueue; await rejection;
    expect(f.helper.request.mock.calls.some(([cmd]: any[]) => cmd.op === 'down')).toBe(false);
  } finally { await f.close(); }
});

it.each(['darwin', 'win32'])('dispatches committed mixed text literally on %s', async platform => {
  const f = await fixture({ platform });
  try {
    await f.service.dispatch({ kind: 'key', text: ' 中文 A B 123 ', key: '', code: '' });
    expect(f.helper.request).toHaveBeenLastCalledWith({ op: platform === 'darwin' ? 'unicode_text' : 'text', text: ' 中文 A B 123 ' });
  } finally { await f.close(); }
});

describe("Mac password settings endpoint", () => {
  async function send(f: any, input?: any, allowed = true, local = false) {
    const { Readable } = await import("node:stream");
    const req: any = Readable.from(input === undefined ? [] : [JSON.stringify(input)]);
    Object.assign(req, {url: "/api/desktop-unlock", method: input === undefined ? "GET" : "POST",
      headers: {"x-agentroam-device-id": "paired-device", "content-type": "application/json"},
      desktopUnlockAllowed: allowed, desktopUnlockLocal: local });
    let status = 0; let body = "";
    const res = { writeHead: (code: number) => { status = code; }, end: (text: string) => { body = text; } };
    await f.service.handle(req, res);
    return { status, body: JSON.parse(body) };
  }
  it("saves paired remote settings without exposing the password in responses", async () => {
    const f = await fixture({platform: "darwin"});
    try {
      f.helper.request.mockResolvedValue({ok: true, configured: true});
      const result = await send(f, {action: "save", password: " fixture-secret "});
      expect(result.status).toBe(200); expect(JSON.stringify(result)).not.toContain("fixture-secret");
      expect(f.helper.request).toHaveBeenLastCalledWith({op: "unlock_save", password: " fixture-secret "});
      expect((await send(f)).body).toMatchObject({configured: true, ready: true});
      await send(f, {action: "remove"});
      expect(f.helper.request).toHaveBeenLastCalledWith({op: "unlock_remove"});
    } finally { await f.close(); }
  });
  it("rejects untrusted writes, remote unlock calls and unsupported passwords", async () => {
    const f = await fixture({platform: "darwin"});
    try {
      expect((await send(f, {action: "save", password: "secret"}, false)).status).toBe(403);
      expect((await send(f, {action: "unlock"})).status).toBe(403);
      expect((await send(f, {action: "save", password: ""})).status).toBe(400);
      expect((await send(f, {action: "save", password: "中文"})).status).toBe(400);
      expect(f.helper.request).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });
  it("toggles automatic unlock without forwarding credentials and reads back both settings", async () => {
    const f = await fixture({platform: "darwin"});
    let enabled = true;
    try {
      f.helper.request.mockImplementation(async (command: { op: string; enabled?: boolean }) => {
        if (command.op === "unlock_set_enabled") enabled = command.enabled === true;
        return { ok: true, configured: true, enabled };
      });
      expect((await send(f, {action: "set-enabled", enabled: false}, false)).status).toBe(403);
      expect((await send(f, {action: "set-enabled", enabled: "false"})).status).toBe(400);
      expect(f.helper.request).not.toHaveBeenCalled();
      expect(await send(f, {action: "set-enabled", enabled: false, password: "ignored"})).toEqual({status: 200, body: {enabled: false}});
      expect(f.helper.request).toHaveBeenLastCalledWith({op: "unlock_set_enabled", enabled: false});
      expect((await send(f)).body).toMatchObject({configured: true, enabled: false});
      expect(await send(f, {action: "set-enabled", enabled: true})).toEqual({status: 200, body: {enabled: true}});
      expect((await send(f)).body).toMatchObject({configured: true, enabled: true});
    } finally { await f.close(); }
  });
  it("redacts native errors that could contain sensitive text", async () => {
    const f = await fixture({platform: "darwin"});
    try {
      f.helper.request.mockRejectedValue(new Error("fixture-secret"));
      const result = await send(f, {action: "unlock"}, true, true);
      expect(result.status).toBe(400); expect(JSON.stringify(result)).not.toContain("fixture-secret");
    } finally { await f.close(); }
  });
  it("maps known structured unlock error codes to fixed explanations without leaking native text", async () => {
    const f = await fixture({platform: "darwin"});
    try {
      f.helper.request.mockRejectedValue(Object.assign(new Error("password-secret-or-raw"), { code: "keychain_locked" }));
      const locked = await send(f, {action: "unlock"}, true, true);
      expect(locked.status).toBe(400);
      expect(locked.body.error).toContain("登录钥匙串处于锁定状态");
      expect(JSON.stringify(locked)).not.toContain("password-secret-or-raw");
      f.helper.request.mockRejectedValue(Object.assign(new Error("raw"), { code: "keychain_read_denied" }));
      expect((await send(f, {action: "unlock"}, true, true)).body.error).toContain("重新保存一次解锁密码");
    } finally { await f.close(); }
  });
});

it('locks the Mac with the existing native helper and confirms state without observing or unlocking', async () => {
  const f = await fixture({platform: 'darwin'});
  let locked = false;
  f.helper.request.mockImplementation(async (command:any) => {
    if (command.op === 'key' && command.action === 'up') locked = true;
    return command.op === 'status' ? {ok:true,locked,accessibility:true} : {ok:true};
  });
  try {
    const { Readable } = await import('node:stream');
    const req:any = Readable.from([JSON.stringify({action:'lock'})]);
    Object.assign(req,{url:'/api/desktop-unlock',method:'POST',headers:{'x-agentroam-device-id':'desktop','content-type':'application/json'},desktopUnlockAllowed:true,desktopUnlockLocal:true});
    let code = 0; let result:any;
    await f.service.handle(req,{writeHead:(n:number)=>{code=n},end:(body:string)=>{result=JSON.parse(body)}});
    expect(code).toBe(200); expect(result).toEqual({locked:true});
    expect(f.helper.request.mock.calls.some(([cmd]:any[])=>cmd.op==='unlock_saved'||cmd.op==='capture')).toBe(false);
  } finally {await f.close()}
});
