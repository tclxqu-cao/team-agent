

export function encodePcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(index * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x2000));
  }
  return btoa(binary);
}

export function decodePcm16Base64(data: string, channels: number) {
  const binary = atob(data);
  const frameCount = Math.floor(binary.length / 2 / channels);
  const output = Array.from({ length: channels }, () => new Float32Array(frameCount));
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const offset = (frame * channels + channel) * 2;
      const value = binary.charCodeAt(offset) | (binary.charCodeAt(offset + 1) << 8);
      output[channel][frame] = (value & 0x8000 ? value - 0x10000 : value) / 0x8000;
    }
  }
  return output;
}

/** Own pending media locally until the caller can adopt an uncancelled start. */
export async function prepareVoiceAudio(signal: AbortSignal) {
  const cleanups: Array<() => void> = [];
  const dispose = () => { for (const cleanup of cleanups.splice(0)) cleanup(); };
  let prepared = false;
  signal.addEventListener("abort", dispose);
  try {
    if (signal.aborted) return null;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    cleanups.push(() => { for (const track of stream.getTracks()) track.stop(); });
    if (signal.aborted) return null;
    const AudioContextClass = window.AudioContext;
    const microphoneContext = new AudioContextClass({ latencyHint: "interactive" });
    cleanups.push(() => { void microphoneContext.close().catch(() => undefined); });
    const remoteContext = new AudioContextClass({ latencyHint: "interactive" });
    cleanups.push(() => { void remoteContext.close().catch(() => undefined); });
    await Promise.all([microphoneContext.resume(), remoteContext.resume()]);
    if (signal.aborted) return null;
    const remoteGain = remoteContext.createGain();
    remoteGain.connect(remoteContext.destination);
    const source = microphoneContext.createMediaStreamSource(stream);
    const processor = microphoneContext.createScriptProcessor(2048, 1, 1);
    const sink = microphoneContext.createGain();
    sink.gain.value = 0;
    source.connect(processor);
    processor.connect(sink);
    sink.connect(microphoneContext.destination);
    prepared = true;
    return { stream, microphoneContext, remoteContext, remoteGain, source, processor, sink, dispose };
  } finally {
    signal.removeEventListener("abort", dispose);
    if (!prepared) dispose();
  }
}
