import { probe, transcode, thumbnail, waveform } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
const info = await probe(input);                 // a path, URL, File/Blob, bytes or stream
console.log(info.duration, info.video?.width, info.video?.rotation);

const { data } = await transcode(input, {
  video: { codec: "h264", maxSize: 1280, quality: 70 },   // upright, scaled, hardware first
  audio: { codec: "aac" },
  onProgress: (p) => bar.value = p.ratio,
});

const poster = await thumbnail(input, { width: 640, format: "webp" });
const { peaks } = await waveform(input, { buckets: 200 });
void data; void poster; void peaks;
