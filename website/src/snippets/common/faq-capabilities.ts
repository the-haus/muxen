import { canEncode, capabilities, transcode } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
const caps = await capabilities();
console.log(caps.engine, caps.ffmpeg, caps.license);
console.log(caps.encoders.filter((e) => e.codec === "h264").map((e) => e.name));

// Pick a codec this build and device can write.
const codec = (await canEncode("hevc")) ? "hevc" : "h264";
await transcode(input, { video: { codec } });
