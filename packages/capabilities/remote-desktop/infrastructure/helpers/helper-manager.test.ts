import { it, expect, vi } from 'vitest';
import { connect } from 'node:net';
import { createVideoFrameReader, decodeVideoFrames, encodeVideoFrame, MAX_VIDEO_FRAME_BYTES, RemoteHelper } from './helper-manager.mjs';

function connectHelperSockets(controlPath:string, videoPath:string) {
  return { control: connect(controlPath), video: connect(videoPath) };
}

it('uses the connected managed app to check permissions before forwarding the native prompt', async () => {
  const events: string[] = [], appPath = '/fixed/AgentRoam Remote Desktop.app';
  const application = {
    appPath, available: async () => true,
    withPreparedApp: (use: (path: string, hash: string) => Promise<void>) => use(appPath, 'installed-bundle'),
    beforePermissionPrompt: async (hash: string, permission: string, probe: () => Promise<{screen: boolean}>) => {
      expect(hash).toBe('installed-bundle');
      expect((await probe()).screen).toBe(false);
      events.push('reset-' + permission);
      return true;
    },
  };
  let clients: ReturnType<typeof connectHelperSockets>;
  const helper = new RemoteHelper({ application, launch: async (control: string, video: string) => {
    clients = connectHelperSockets(control, video);
    clients.control.setEncoding('utf8');
    clients.control.on('data', (chunk: string) => {
      for (const line of chunk.trim().split('\n')) {
        const cmd = JSON.parse(line); events.push(cmd.op);
        clients.control.write(JSON.stringify({ id: cmd.id, ok: true, screen: false, locked: false }) + '\n');
      }
    });
  }});
  try {
    await helper.start();
    await helper.request({ op: 'status' });
    await helper.request({ op: 'authorize', permission: 'screen' });
    expect(events).toEqual(['status', 'status', 'reset-screen', 'authorize']);
  } finally { clients!.control.destroy(); clients!.video.destroy(); await helper.stop(); }
});

it('launches the installed component while holding its update lock until sockets connect', async () => {
  const phases: string[] = [];
  let clients: ReturnType<typeof connectHelperSockets>;
  const application = { appPath: '/fixed/AgentRoam Remote Desktop.app', available: async () => true,
    withPreparedApp: async (use: () => Promise<void>) => { phases.push('install'); try { await use(); } finally { phases.push('unlock'); } },
    describe: async () => ({ path: '/fixed/AgentRoam Remote Desktop.app', version: '0.2.0-preview.54' }),
  };
  const helper = new RemoteHelper({ application, launch: async (controlPath: string, videoPath: string) => {
    phases.push('launch'); clients = connectHelperSockets(controlPath, videoPath);
  } });
  try {
    await helper.start();
    expect(helper.appPath).toBe(application.appPath);
    expect(phases).toEqual(['install', 'launch', 'unlock']);
    expect(helper.socket.destroyed).toBe(false);
    expect(helper.videoSocket.destroyed).toBe(false);
    expect(await helper.describe()).toMatchObject({ path: application.appPath });
  } finally { clients!.control.destroy(); clients!.video.destroy(); await helper.stop(); }
});

it.each([true, false])('accepts legacy hit-test replies with editable=%s and no ok flag', async (editable) => {
  let clients: ReturnType<typeof connectHelperSockets>;
  const helper = new RemoteHelper({ launch: async (controlPath: string, videoPath: string) => {
    clients = connectHelperSockets(controlPath, videoPath);
    clients.control.setEncoding('utf8');
    clients.control.on('data', (chunk: string) => {
      for (const line of chunk.trim().split('\n')) {
        const command = JSON.parse(line);
        clients.control.write(JSON.stringify({ id: command.id, editable }) + '\n');
      }
    });
  } });
  helper.available = async () => true;
  try {
    await helper.start();
    await expect(helper.request({ op: 'hit-test', x: 100, y: 100 })).resolves.toMatchObject({ ok: true, editable });
    // The compatibility rule must not turn malformed input/status replies into success.
    await expect(helper.request({ op: 'up', x: 100, y: 100 })).rejects.toThrow('本机组件请求失败');
  } finally {
    clients!.control.destroy(); clients!.video.destroy(); await helper.stop();
  }
});

it('gives permission dialogs two minutes while ordinary commands still time out after twelve seconds', async () => {
  const helper = new RemoteHelper();
  helper.socket = {destroyed:false,write:vi.fn()};
  vi.useFakeTimers();
  try {
    const authorization = helper.request({op:'authorize',permission:'screen'});
    const rejected = expect(authorization).rejects.toThrow('响应超时');
    await vi.advanceTimersByTimeAsync(12001);
    expect(helper.pending.size).toBe(1);
    await vi.advanceTimersByTimeAsync(108000);
    await rejected;
    expect(helper.pending.size).toBe(0);
    const status = helper.request({op:'status'});
    const statusRejected = expect(status).rejects.toThrow('响应超时');
    await vi.advanceTimersByTimeAsync(12000);
    await statusRejected;
  } finally { helper.rejectPending(); vi.useRealTimers(); }
});

it('assembles arbitrary splits and coalesced frames without retaining the input chunks', () => {
  const frames = [1, 2, 3].map(timestamp => ({ timestamp, key: timestamp === 1, nals: [Buffer.alloc(97, timestamp), Buffer.from([1,2])] }));
  const wire = Buffer.concat(frames.map(encodeVideoFrame));
  for (const width of [1, 2, 3, 4, 67, 128, wire.length]) {
    const got: unknown[] = [];
    const receive = createVideoFrameReader((frame: unknown) => got.push(frame));
    for (let i = 0; i < wire.length; i += width) {
      const chunk = Buffer.from(wire.subarray(i, i + width));
      receive(chunk);
      chunk.fill(0);
    }
    expect(got).toEqual(frames);
  }
  const read = createVideoFrameReader(vi.fn());
  read(Buffer.from([255,255]));
  expect(() => read(Buffer.from([255,255]))).toThrow('length');
});

it('round-trips fragmented binary video frames without Base64 expansion',()=>{
 const first=encodeVideoFrame({timestamp:1.25,key:true,nals:[Buffer.from([0x67,1]),Buffer.from([0x65,2,3])]});
 const second=encodeVideoFrame({timestamp:2,key:false,nals:[Buffer.from([0x41,4])]});
 const partial=decodeVideoFrames(Buffer.concat([first,second.subarray(0,7)]));
 expect(partial.frames).toEqual([{timestamp:1.25,key:true,nals:[Buffer.from([0x67,1]),Buffer.from([0x65,2,3])]}]);
 expect(partial.remaining).toEqual(second.subarray(0,7));
 expect(decodeVideoFrames(Buffer.concat([partial.remaining,second.subarray(7)])).frames[0]).toEqual({timestamp:2,key:false,nals:[Buffer.from([0x41,4])]});
});

it('rejects malformed or oversized binary video frames',()=>{
 const oversized=Buffer.alloc(4);oversized.writeUInt32BE(MAX_VIDEO_FRAME_BYTES+1);
 expect(()=>decodeVideoFrames(oversized)).toThrow('length');
 const trailing=encodeVideoFrame({timestamp:1,nals:[Buffer.from([1])]});trailing.writeUInt32BE(trailing.readUInt32BE(0)+1,0);
 expect(()=>decodeVideoFrames(Buffer.concat([trailing,Buffer.from([0])]))).toThrow('trailing');
});

it('cancels a pending native launch immediately and permits retry', async () => {
  const launch = vi.fn(async()=>{});
  const helper = new RemoteHelper({launch});
  helper.available = async()=>true;
  const start = helper.start();
  const cancelled = expect(start).rejects.toThrow('取消');
  await vi.waitFor(()=>expect(launch).toHaveBeenCalledOnce());
  await helper.stop(); await cancelled;
  expect(helper.starting).toBeNull(); expect(helper.directory).toBeNull();
});

it('receives an original-quality binary keyframe larger than 2 MB without disconnecting',async()=>{
 let clients:any;
 const helper=new RemoteHelper({launch:async(controlPath:string,videoPath:string)=>{clients=connectHelperSockets(controlPath,videoPath);}});helper.available=async()=>true;
 const receive=vi.fn();helper.onVideo(receive);
 try{
  await helper.start();
  const nal=Buffer.alloc(2_500_000,7);
  await new Promise<void>((resolve,reject)=>clients.video.write(
   encodeVideoFrame({timestamp:1,key:true,nals:[nal]}),
   (error?:Error|null)=>error?reject(error):resolve(),
  ));
  await vi.waitFor(()=>expect(receive).toHaveBeenCalledOnce(),{timeout:10_000});
  const { nals, ...metadata } = receive.mock.calls[0][0];
  expect(metadata).toEqual({ timestamp: 1, key: true });
  expect(nals).toHaveLength(1);
  expect(nals[0].equals(nal)).toBe(true);
  expect(helper.videoSocket.destroyed).toBe(false);
 }finally{clients?.control.destroy();clients?.video.destroy();await helper.stop();}
},15_000);

it('restarts the owned helper when the binary video socket disconnects',async()=>{
 const launches:any[]=[];
 const helper=new RemoteHelper({stopTimeoutMs:10,launch:async(controlPath:string,videoPath:string)=>{
  const clients=connectHelperSockets(controlPath,videoPath);launches.push(clients);
 }});helper.available=async()=>true;
 const receive=vi.fn();helper.onVideo(receive);
 try{
  await helper.start();launches[0].video.destroy();
  await vi.waitFor(()=>expect(helper.videoSocket).toBeNull());
  expect(receive).toHaveBeenCalledWith({error:'远程视频通道已断开'});
  await helper.start();expect(launches).toHaveLength(2);expect(helper.videoSocket?.destroyed).toBe(false);
 }finally{for(const clients of launches){clients.control.destroy();clients.video.destroy();}await helper.stop();}
});

it('dispatches coalesced control records across chunk and UTF-8 boundaries', async () => {
  let clients: any;
  const helper = new RemoteHelper({ launch: async (controlPath: string, videoPath: string) => {
    clients = connectHelperSockets(controlPath, videoPath);
  } });
  helper.available = async () => true;
  const receive = vi.fn();
  helper.onVideo(receive);
  try {
    await helper.start();
    const message = Buffer.from('{"event":"video","error":"断开"}\n{"event":"video","error":"恢复"}\n');
    const split = message.indexOf('断') + 1;
    clients.control.write(message.subarray(0, split));
    clients.control.write(message.subarray(split));
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(2));
    expect(receive.mock.calls.map(([event]) => event.error)).toEqual(['断开', '恢复']);
  } finally { clients?.control.destroy(); clients?.video.destroy(); await helper.stop(); }
});

it('rejects an oversized unfinished helper message',async()=>{
 const {MAX_HELPER_MESSAGE_CHARS}=await import('./helper-manager.mjs');let clients:any;
 const helper=new RemoteHelper({launch:async(controlPath:string,videoPath:string)=>{clients=connectHelperSockets(controlPath,videoPath);clients.control.on('error',()=>{});}});helper.available=async()=>true;
 try{
  await helper.start();clients.control.write('A'.repeat(MAX_HELPER_MESSAGE_CHARS+1));
  // Avoid formatting the full live socket (including its pending buffers) on each poll.
  await vi.waitFor(() => expect(helper.socket === null).toBe(true), { timeout: 5_000 });
 }finally{clients?.control.destroy();clients?.video.destroy();await helper.stop();}
});

it('asks only its connected helper to quit and waits for the owned socket to close',async()=>{
 let clients:any;let command:any;
 const helper=new RemoteHelper({stopTimeoutMs:100,launch:async(controlPath:string,videoPath:string)=>{
  clients=connectHelperSockets(controlPath,videoPath);clients.control.setEncoding('utf8');clients.control.once('data',(chunk:string)=>{command=JSON.parse(chunk.trim());clients.control.end();clients.video.end();});
 }});helper.available=async()=>true;
 await helper.start();await helper.stop();
 expect(command).toMatchObject({op:'quit'});expect(helper.socket).toBeNull();expect(helper.directory).toBeNull();
});

it('routes native encoder error events without consuming pending command replies',async()=>{
 let clients:any;
 const helper=new RemoteHelper({launch:async(controlPath:string,videoPath:string)=>{
  clients=connectHelperSockets(controlPath,videoPath);clients.control.setEncoding('utf8');
 }});helper.available=async()=>true;
 const receive=vi.fn();helper.onVideo(receive);
 try{
  await helper.start();
  clients.control.write(JSON.stringify({event:'video',error:'High profile unavailable'})+'\n');
  await vi.waitFor(()=>expect(receive).toHaveBeenCalledWith({event:'video',error:'High profile unavailable'}));
  expect(helper.pending.size).toBe(0);
 }finally{clients?.control.destroy();clients?.video.destroy();await helper.stop();}
});

it('routes native audio frames independently from command replies',async()=>{
 let clients:any;
 const helper=new RemoteHelper({launch:async(controlPath:string,videoPath:string)=>{clients=connectHelperSockets(controlPath,videoPath);}});helper.available=async()=>true;
 const receive=vi.fn();helper.onAudio(receive);
 try{
  await helper.start();clients.control.write(JSON.stringify({event:'audio',sequence:1,sampleRate:48000,channels:2,data:'AAE='})+'\n');
  await vi.waitFor(()=>expect(receive).toHaveBeenCalledWith({event:'audio',sequence:1,sampleRate:48000,channels:2,data:'AAE='}));
  expect(helper.pending.size).toBe(0);
 }finally{clients?.control.destroy();clients?.video.destroy();await helper.stop();}
});


it('preserves native capture error codes and domains across the helper socket', async () => {
  let clients: ReturnType<typeof connectHelperSockets>;
  const helper = new RemoteHelper({ launch: async (controlPath: string, videoPath: string) => {
    clients = connectHelperSockets(controlPath, videoPath);
    clients.control.setEncoding('utf8');
    let buffer = '';
    clients.control.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const command = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        clients.control.write(JSON.stringify({ id: command.id, ok: false, error: 'User stopped capture', errorCode: -3817, errorDomain: 'com.apple.ScreenCaptureKit.SCStreamErrorDomain' }) + '\n');
      }
    });
  } });
  helper.available = async () => true;
  try {
    await helper.start();
    await expect(helper.request({ op: 'capture' })).rejects.toMatchObject({
      message: 'User stopped capture', code: -3817, domain: 'com.apple.ScreenCaptureKit.SCStreamErrorDomain',
    });
  } finally { clients!.control.destroy(); clients!.video.destroy(); await helper.stop(); }
});


it('keeps unsolicited compound metadata separate from sample request receipts', async () => {
  let clients: ReturnType<typeof connectHelperSockets>;
  const events: any[] = [];
  const helper = new RemoteHelper({ launch: async (controlPath: string, videoPath: string) => {
    clients = connectHelperSockets(controlPath, videoPath);
    clients.control.setEncoding('utf8');
    clients.control.on('data', (chunk: string) => {
      for (const line of chunk.trim().split('\n')) {
        const command = JSON.parse(line);
        clients.control.write(JSON.stringify({ event: 'compound', kind: 'frame', timestamp: 1 }) + '\n');
        clients.control.write(JSON.stringify({ id: command.id, ok: true, event: 'compound', kind: 'sample', tiles: [] }) + '\n');
      }
    });
  } });
  helper.available = async () => true;
  const unsubscribe = helper.onCompound((event: any) => events.push(event));
  try {
    await helper.start();
    await expect(helper.request({ op: 'compound-sample' })).resolves.toMatchObject({ ok: true, kind: 'sample' });
    expect(events).toHaveLength(1);
    unsubscribe();
  } finally { clients!.control.destroy(); clients!.video.destroy(); await helper.stop(); }
});
