import { samples, type AudioChunk } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
/** Decodes any file FFmpeg reads (Opus in MP4, FLAC, AC-3…) into a Web Audio buffer. */
async function decodeToAudioBuffer(source: File, ctx: AudioContext): Promise<AudioBuffer> {
  const reader = samples(source, { sampleRate: ctx.sampleRate, format: "f32" });
  const { channels } = await reader.info();
  const chunks: AudioChunk[] = [];
  let length = 0;
  for await (const c of reader) {
    chunks.push(c);
    length += c.samples;                     // samples per channel
  }
  const buffer = ctx.createBuffer(channels, length, ctx.sampleRate);
  const outs = Array.from({ length: channels }, (_, ch) => buffer.getChannelData(ch));
  let at = 0;
  for (const c of chunks) {
    const data = c.data as Float32Array;     // interleaved: L R L R …
    for (let i = 0; i < c.samples; i++) {
      for (let ch = 0; ch < channels; ch++) outs[ch]![at + i] = data[i * channels + ch]!;
    }
    at += c.samples;
  }
  return buffer;
}

const ctx = new AudioContext();
const node = ctx.createBufferSource();
node.buffer = await decodeToAudioBuffer(file, ctx);
node.connect(ctx.destination);
node.start();
