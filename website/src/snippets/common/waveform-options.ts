import { waveform } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
const whole = await waveform(input);                                  // 512 buckets, all channels mixed
const left = await waveform(input, { channel: 0, buckets: 200 });     // one channel
const chorus = await waveform(input, { start: "1:05", end: "1:35", buckets: 300 }); // a part
const second = await waveform(input, { stream: 2 });                  // another audio track, by index

console.log(whole.peaks.length, whole.duration, whole.sampleRate, whole.channels);
console.log(left, chorus, second);
