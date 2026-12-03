import { presets, transcode } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// As is:
await transcode(input, { ...presets.web });
// With overrides: spread the nested options too.
await transcode(input, { ...presets.web, video: { ...presets.web.video, maxSize: 720 } });
await transcode(input, { ...presets.voice, onProgress: (p) => (bar.value = p.ratio) });
