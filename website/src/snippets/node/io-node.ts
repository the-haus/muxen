import { createWriteStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { pathToFileURL } from "node:url";
import { openFile, probe, transcode, type InputSource, type OutputTarget } from "@ffmpeg-bindings/node";
declare const req: IncomingMessage;
// ---cut---
// #region inputs
await probe("videos/in.mov");                          // a path
await probe(pathToFileURL("videos/in.mov"));          // a file: URL
await probe("https://cdn.example.com/in.mp4");        // read by range through fetch, else one streamed GET

// A FileHandle: random access, and you keep it open. (The engine takes it;
// the InputSource type doesn't list it yet, hence the cast.)
const handle = await openFile("videos/in.mov");
try {
  await probe(handle as unknown as InputSource);
  await transcode(handle as unknown as InputSource, { output: "out.mp4" });
} finally {
  await handle.close();
}

// A Node.js Readable: wrap it as { stream }. HTTP requests carry a `url`,
// fs streams a `path`, and a bare object with those is read as that path or URL.
await transcode({ stream: req, format: "mp4" }, { output: "upload.mp4" });
// #endregion inputs

// #region outputs
await transcode("in.mov", { output: "out.mp4" });                      // a path: format from the extension
await transcode("in.mov", { output: "out.webm" });                     // → WebM, VP9 + Opus
const { data } = await transcode("in.mov", { format: "mp4" });         // memory: result.data, index first
// A Node.js Writable, with backpressure (the OutputTarget type doesn't list it yet).
const writable = createWriteStream("out.mkv");
await transcode("in.mov", { output: writable as unknown as OutputTarget, format: "matroska" });
// #endregion outputs
console.log(data?.length);
