import { frames, samples } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// #region frames
const reader = frames(input, { fps: 2, maxSize: 224, pixelFormat: "rgb24" });
const info = await reader.info();               // { width, height, pixelFormat, frameRate, … }
for await (const frame of reader) {
  console.log(frame.time, frame.width, frame.height, frame.data.length); // width × height × 3 bytes
  if (frame.time > 10) break;                   // stops and frees the decoder
}
// #endregion frames

// #region samples
let total = 0;
for await (const chunk of samples(input, { sampleRate: 16_000, channels: 1, chunkSize: 16_000 })) {
  const pcm = chunk.data as Float32Array;      // one second of mono 16 kHz audio per chunk
  total += chunk.samples;
  void pcm;
}
// #endregion samples
void info; void total;
