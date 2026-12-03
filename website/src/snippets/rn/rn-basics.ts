import { capabilities, ffmpegVersion, probe, waveform } from "@ffmpeg-bindings/react-native";
// ---cut---
// Inputs: file:// URIs, absolute paths, http(s) URLs, or bytes.
const info = await probe(videoUri);
console.log(info.duration, info.video?.width, info.video?.rotation);

const { peaks } = await waveform(audioUri, { buckets: 120 });

console.log(ffmpegVersion());                     // the FFmpeg inside this build
const caps = await capabilities();
console.log(caps.encoders.filter((e) => e.hardware).map((e) => e.name)); // hardware encoders here
console.log(peaks.length);
