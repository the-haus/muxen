import { concat, extractAudio, remux, transcode, trim } from "@ffmpeg-bindings/ffmpeg";
declare const a: string, b: string, c: string;
// ---cut---
// #region transcode
const result = await transcode(input, {
  format: "mp4",
  video: { codec: "h264", maxSize: 1280, quality: 70 },
  audio: { codec: "aac", bitrate: 128_000 },
  start: "0:05",
  duration: 30,
  metadata: "strip",
  onProgress: (p) => console.log(`${Math.round(p.ratio * 100)} %`),
});
console.log(result.video?.encoder, result.video?.hardware, result.size, result.mimeType);
// #endregion transcode

// #region remux
// .mov → .mp4 without re-encoding: streams copied, index moved to the front.
const mp4 = await remux(input, { format: "mp4" });
console.log(mp4.video?.copied); // true
// #endregion remux

// #region trim
// Frame-exact (re-encodes the video):
const clip = await trim(input, { start: 10, end: 20 });
// Instant (copies the streams; starts at the keyframe before 10 s):
const quick = await trim(input, { start: 10, end: 20, exact: false });
// #endregion trim

// #region extractAudio
// An MP4's AAC is copied into M4A; anything else is encoded to fit the container.
const audio = await extractAudio(input);
console.log(audio.mimeType); // "audio/mp4"
// #endregion extractAudio

// #region concat
// Different sizes, codecs and rates: later inputs are scaled and resampled to match.
const joined = await concat([a, b, c], {
  video: { codec: "h264", width: 1280, height: 720, fit: "contain" },
  segments: [{ start: 2 }, {}, { end: 8 }],
});
// #endregion concat
void clip; void quick; void joined;
