import { File, Paths } from "expo-file-system";
import { thumbnail, transcode } from "@ffmpeg-bindings/react-native";
// ---cut---
// #region file
// A path or file:// URI: written to disk (MP4 gets its index up front).
const out = new File(Paths.cache, "upload.mp4");
const r = await transcode(videoUri, {
  output: out.uri,
  video: { codec: "h264", maxSize: 1280, quality: 70 },
  audio: { codec: "aac", bitrate: 128_000 },
});
console.log(r.video?.encoder, r.video?.hardware); // e.g. a VideoToolbox / MediaCodec encoder, true
// #endregion file

// #region memory
// No output: the bytes come back in `data`.
const { data, mimeType } = await thumbnail(videoUri, { at: 1, width: 480, format: "webp" });
// #endregion memory

// #region sink
// A sink gets the bytes while the job runs; MP4 is written fragmented.
let sent = 0;
await transcode(videoUri, {
  format: "mp4",
  video: { codec: "h264", maxSize: 720 },
  output: { write: async (chunk) => { sent += chunk.length; /* send it on */ } },
});
// #endregion sink
console.log(data.length, mimeType, sent);
