import { concat, transcode } from "@ffmpeg-bindings/ffmpeg";
declare const a: string, b: string, c: string;
// ---cut---
// #region upload
// ffmpeg -i in.mov -vf scale=-2:720 -c:v libx264 -crf 23 -preset fast \
//        -c:a aac -b:a 128k -movflags +faststart -map_metadata -1 out.mp4
await transcode(input, {
  output: "out.mp4",
  video: { codec: "h264", maxHeight: 720, preset: "fast" },   // quality: 0–100 instead of crf
  audio: { codec: "aac", bitrate: 128_000 },
  metadata: "strip",                                          // faststart is on by default
});
// #endregion upload

// #region concat
// ffmpeg -i a.mp4 -i b.webm -i c.mp4 -filter_complex "…scale,pad,concat=n=3:v=1:a=1…" out.mp4
await concat([a, b, c], {
  output: "out.mp4",
  video: { codec: "h264", width: 1280, height: 720, fit: "contain" },
});
// #endregion concat
