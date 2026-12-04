import { transcode } from "@muxen/web";
declare const file: File;
// ---cut---
const r = await transcode(file, { video: { codec: "h264", hardware: "prefer" } });
r.video?.encoder; // "webcodecs", or the WebAssembly encoder's name where WebCodecs can't
r.video?.hardware; // true when the browser said it had a hardware encoder
