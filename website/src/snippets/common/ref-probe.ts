import { probe } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
const info = await probe(input);

console.log(info.format.name, info.duration);           // "mov,mp4,m4a,3gp,3g2,mj2" 5.0
if (info.video) {
  const v = info.video;
  // Coded size, and the size it's shown at (rotation and pixel aspect applied).
  console.log(v.codec, v.width, v.height, v.displayWidth, v.displayHeight, v.rotation);
  console.log(v.frameRate, v.hdr, v.bitDepth);
}
for (const s of info.streams) {
  if (s.type === "audio") console.log(s.index, s.codec, s.language, s.channelLayout);
}
