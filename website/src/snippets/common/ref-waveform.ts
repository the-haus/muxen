import { waveform } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
const { peaks, rms, duration } = await waveform(input, { buckets: 800 });
// peaks[i] and rms[i] are 0–1 for the i-th slice of `duration / 800` seconds.
const loudest = peaks.reduce((m, p) => Math.max(m, p), 0);
console.log(duration, loudest, rms[0]);
