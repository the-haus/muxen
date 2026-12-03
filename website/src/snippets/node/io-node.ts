import { createWriteStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { pathToFileURL } from "node:url";
import { openFile, probe, transcode } from "@ffmpeg-bindings/node";
declare const req: IncomingMessage;
// ---cut---
// #region inputs
await probe("videos/in.mov");                          // a path
await probe(pathToFileURL("videos/in.mov"));          // a file: URL
await probe("https://cdn.example.com/in.mp4");        // read by range through fetch, else one streamed GET

// A FileHandle: random access, and you keep it open.
const handle = await openFile("videos/in.mov");
try {
  await probe(handle);
  await transcode(handle, { output: "out.mp4" });
} finally {
  await handle.close();
}

// A Node.js Readable, such as an upload: read as a stream, front to back.
await transcode(req, { output: "upload.mp4" });
// #endregion inputs

// #region outputs
await transcode("in.mov", { output: "out.mp4" });                      // a path: format from the extension
await transcode("in.mov", { output: "out.webm" });                     // → WebM, VP9 + Opus
const { data } = await transcode("in.mov", { format: "mp4" });         // memory: result.data, index first
// A Node.js Writable, with backpressure.
const writable = createWriteStream("out.mkv");
await transcode("in.mov", { output: writable, format: "matroska" });
// #endregion outputs
console.log(data?.length);
