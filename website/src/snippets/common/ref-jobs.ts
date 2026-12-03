import { seconds, transcode } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// #region job
const controller = new AbortController();
await transcode(input, {
  video: { codec: "vp9" },
  signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
  onProgress: ({ ratio, fps, speed }) => console.log(ratio, fps, speed),
  progressInterval: 250,
  onLog: ({ level, message }) => console.log(`[${level}] ${message}`),
  logLevel: "info",
  threads: 2,
});
// #endregion job

// #region time
seconds(12.5);            // 12.5
seconds("1:02.5");        // 62.5
seconds("01:02:03.250");  // 3723.25
seconds("1500ms");        // 1.5
// #endregion time
