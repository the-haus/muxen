import { frames } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// RGBA frames straight onto a canvas: no <video> element, no codec support needed in the browser.
const reader = frames(file, { fps: 10, maxSize: 480 });
const { width, height } = await reader.info();
canvas.width = width;
canvas.height = height;
const g = canvas.getContext("2d")!;

for await (const f of reader) {
  g.putImageData(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height), 0, 0);
  await new Promise((r) => setTimeout(r, f.duration * 1000)); // roughly real time
}
