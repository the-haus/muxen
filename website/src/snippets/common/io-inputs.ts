import { probe, type RandomAccessSource } from "@ffmpeg-bindings/ffmpeg";
declare const bytes: Uint8Array;
declare const chunks: AsyncIterable<Uint8Array>;
declare function readRange(offset: number, length: number): Promise<Uint8Array>;
declare const totalSize: number;
// ---cut---
// #region kinds
await probe("https://example.com/clip.mp4");            // a URL: read by range when the server allows it
await probe(new URL("https://example.com/clip.mp4"));   // the same, as a URL object
await probe(bytes);                                      // Uint8Array, ArrayBuffer, any typed array or DataView
await probe(chunks);                                     // an async iterable (or ReadableStream) of Uint8Array
// #endregion kinds

// #region descriptor
// Spelled out, with the container named when it can't be detected:
await probe({ data: bytes, format: "aac" });             // raw ADTS AAC has no header to recognise
await probe({ stream: chunks, size: 48_000_000 });       // a stream whose length you know
await probe({ url: "https://example.com/live", format: "mpegts" });
// #endregion descriptor

// #region random
// Random access through your own reader: a database blob, an object store, a custom protocol.
const source: RandomAccessSource = {
  size: totalSize,
  read: (offset, length) => readRange(offset, length), // fewer than `length` bytes only at the end
};
const info = await probe(source);
// #endregion random
console.log(info);
