import { probe, thumbnail, waveform } from "@ffmpeg-bindings/ffmpeg";
declare const inputs: string[];
// ---cut---
// Jobs are independent: start them together and await them together.
const [infos, posters, wave] = await Promise.all([
  Promise.all(inputs.map((i) => probe(i))),
  Promise.all(inputs.map((i) => thumbnail(i, { width: 320, format: "webp" }))),
  waveform(inputs[0]!, { buckets: 800 }),
]);

// Fewer progress callbacks, less work on the main thread.
console.log(infos.length, posters.length, wave.peaks.length);
