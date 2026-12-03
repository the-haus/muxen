import { probe, transcode, type ByteSink, type RandomAccessSource } from "@ffmpeg-bindings/ffmpeg";
declare const db: { blobSize(id: string): Promise<number>; readRange(id: string, offset: number, length: number): Promise<Uint8Array> };
// ---cut---
// #region random
// Media in a database, read only where FFmpeg asks.
const source: RandomAccessSource = {
  size: await db.blobSize("video-42"),
  read: (offset, length) => db.readRange("video-42", offset, length),
};
const info = await probe(source);
// #endregion random

// #region descriptor
// Raw streams and odd extensions: name the container.
await probe({ data: new Uint8Array(await (await fetch("/clip.h264")).arrayBuffer()), format: "h264" });
// #endregion descriptor

// #region sink
const parts: Uint8Array[] = [];
const sink: ByteSink = {
  write(chunk) { parts.push(chunk); },   // return a promise to slow the encoder down
  close() { console.log("done", parts.length, "chunks"); },
};
// No `seek`: MP4 comes out fragmented, which players and MSE accept.
await transcode(input, { output: sink, format: "mp4", video: { maxSize: 720 } });
// #endregion sink
void info;
