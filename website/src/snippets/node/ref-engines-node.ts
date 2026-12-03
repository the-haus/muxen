import ffmpeg, { ffmpegVersion, openFile, probe } from "@ffmpeg-bindings/node";
// ---cut---
console.log(ffmpegVersion(), ffmpeg.engine);  // e.g. "n9.1" "node"

// Keep a file handle open and read through it, by random access.
const handle = await openFile("in.mov");
try {
  const info = await probe(handle);
  console.log(info.duration);
} finally {
  await handle.close();
}
