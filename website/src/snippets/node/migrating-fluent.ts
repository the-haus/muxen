import { probe, thumbnails, transcode } from "@ffmpeg-bindings/node";
// ---cut---
// fluent-ffmpeg:
//   ffmpeg("in.mov").size("?x720").videoCodec("libx264").audioCodec("aac")
//     .setStartTime(5).setDuration(10)
//     .on("progress", (p) => …).on("end", …).on("error", …)
//     .save("out.mp4");
const ac = new AbortController(); // command.kill() → ac.abort()

const result = await transcode("in.mov", {
  output: "out.mp4",
  video: { codec: "h264", maxHeight: 720 },
  audio: { codec: "aac" },
  start: 5,
  duration: 10,
  onProgress: (p) => console.log(`${Math.round(p.ratio * 100)} %`),
  signal: ac.signal,
}); // "end" is the promise resolving; "error" is it rejecting with a typed error

// ffmpeg.ffprobe("in.mov", (err, data) => …)
const info = await probe("in.mov");

// ffmpeg("in.mov").screenshots({ count: 4, size: "320x?" })
const shots = await thumbnails("in.mov", { count: 4, width: 320 });

console.log(result.video?.encoder, info.streams.length, shots.length);
