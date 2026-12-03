import { frames } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// #region basics
const reader = frames(input, { fps: 5, width: 320 });   // RGBA by default, 5 per second, 320 wide
const info = await reader.info();                        // opens the input: size, rate, rotation, duration
console.log(info.width, info.height, info.pixelFormat, info.frameRate, info.duration);

for await (const frame of reader) {
  // frame.data: width × height × 4 bytes, rows packed with no padding
  console.log(frame.time.toFixed(2), frame.keyframe, frame.data.length);
}
// #endregion basics

// #region early
// Stop whenever you like: leaving the loop closes the reader and frees the decoder.
for await (const frame of frames(input, { start: 30, pixelFormat: "gray", width: 64 })) {
  if (frame.time > 31) break;
}

// Or keep the reader and close it yourself.
const r = frames(input, { width: 64 });
const first = await r.next();
await r.close();
// #endregion early

// #region keyframes
// Keyframes only: a quick, coarse pass over a long file (scrubbing previews, shot lists).
const marks: number[] = [];
for await (const f of frames(input, { keyframesOnly: true, maxSize: 160 })) marks.push(f.time);
// #endregion keyframes
console.log(first, marks);
