import { transcode } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// #region progress
await transcode(input, {
  video: { codec: "h264", maxSize: 1280 },
  progressInterval: 250, // ms between calls; default 100
  onProgress: (p) => {
    if (p.ratio >= 0) bar.value = p.ratio;           // -1 while the duration is unknown
    console.log(`${p.time.toFixed(1)} / ${p.duration.toFixed(1)} s · ${p.fps.toFixed(0)} fps · ${p.speed.toFixed(1)}× · ${p.bytes} bytes`);
  },
});
// #endregion progress

// #region log
const lines: string[] = [];
await transcode(input, {
  logLevel: "info",                                   // this level or worse; default "warning"
  onLog: ({ level, message }) => lines.push(`[${level}] ${message.trim()}`),
});
// #endregion log
