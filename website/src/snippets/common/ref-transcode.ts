import { concat, extractAudio, remux, transcode, trim } from "@muxen/media";
declare const a: string, b: string, c: string, logo: string, music: string, neon: Uint8Array;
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

// #region graph
// A logo in the corner for seconds 1 to 3, music mixed under the sound, a colour look.
const edited = await transcode({
  inputs: [input, { input: logo, loop: true, duration: 30 }, { input: music, start: 12 }],
  graph:
    "[0:v][1:v]overlay=W-w-20:20:enable='between(t,1,3)',lut3d=file={looks/neon.cube}[v];" +
    "[0:a][2:a]amix=inputs=2:duration=first[a]",
  map: { video: "[v]", audio: "[a]" },
  files: { "looks/neon.cube": neon },
  format: "mp4",
  video: { codec: "h264", quality: 70 },
  duration: 30,
});
// #endregion graph
void clip; void edited; void quick; void joined;
