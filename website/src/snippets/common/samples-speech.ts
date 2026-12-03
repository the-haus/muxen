import { samples, type InputSource } from "@ffmpeg-bindings/ffmpeg";
declare function transcribe(pcm: Float32Array): Promise<string>;
declare function send(pcm: Int16Array): void;
// ---cut---
// #region speech
// 16 kHz mono float PCM: what speech models (Whisper and friends) take.
async function pcm16k(source: InputSource): Promise<Float32Array> {
  const parts: Float32Array[] = [];
  let total = 0;
  for await (const c of samples(source, { sampleRate: 16_000, channels: 1 })) {
    parts.push(c.data as Float32Array);
    total += c.data.length;
  }
  const out = new Float32Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

console.log(await transcribe(await pcm16k(input)));
// #endregion speech

// #region s16
// 16-bit integers in fixed chunks of 20 ms: for a codec, a network protocol or a WAV writer.
for await (const c of samples(input, { format: "s16", sampleRate: 48_000, channels: 1, chunkSize: 960 })) {
  send(c.data as Int16Array);
}
// #endregion s16
