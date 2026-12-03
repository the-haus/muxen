import { canDecode, canEncode, capabilities } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
const caps = await capabilities();
console.log(caps.engine, caps.ffmpeg, caps.license);
console.log(caps.encoders.filter((e) => e.hardware).map((e) => e.name)); // e.g. ["h264_videotoolbox", …]
console.log(caps.threads, caps.webCodecs);                                // web only

const codec = (await canEncode("hevc")) ? "hevc" : "h264";
if (!(await canDecode("av1"))) console.log("this build can't read AV1");
void codec;
