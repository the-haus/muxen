import ffmpeg, { ffmpegVersion, openFile, probe, type InputSource } from "@ffmpeg-bindings/node";
// ---cut---
console.log(ffmpegVersion(), ffmpeg.engine);  // e.g. "n9.1" "node"

// Keep a file handle open and read through it, by random access.
// (FileHandle isn't part of the InputSource type yet, hence the cast.)
const handle = await openFile("in.mov");
try {
  const info = await probe(handle as unknown as InputSource);
  console.log(info.duration);
} finally {
  await handle.close();
}
