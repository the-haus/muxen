import { remux, transcode, trim, thumbnail, frames } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// #region copy
// Nothing about the streams changes: copy them, no decoding or encoding.
await remux(input, { format: "mp4" });

// Keep the video, re-encode only the audio.
await transcode(input, { video: "copy", audio: { codec: "opus" }, format: "webm" });

// Cut at the keyframe before `start`: instant, no re-encode.
await trim(input, { start: 10, end: 20, exact: false });
// #endregion copy

// #region fast-encode
await transcode(input, {
  video: { codec: "h264", maxSize: 854, preset: "fastest", hardware: "prefer" },
  audio: { codec: "aac", bitrate: 64_000 },
});
// #endregion fast-encode

// #region scrub
// A quick poster: the keyframe before 30 s, no decoding up to the exact time.
const poster = await thumbnail(input, { at: 30, exact: false, maxSize: 320 });

// Scrubbing strip: keyframes only, small and grey.
for await (const f of frames(input, { keyframesOnly: true, width: 96, pixelFormat: "gray" })) {
  console.log(f.time, f.data.length);
}
// #endregion scrub
console.log(poster.width);
