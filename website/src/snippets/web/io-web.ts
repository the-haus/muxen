import { probe, transcode } from "@ffmpeg-bindings/ffmpeg";
declare const picker: HTMLInputElement;
// ---cut---
// #region inputs
const picked = picker.files![0]!;
await probe(picked);                                      // a File or Blob: read in slices, never whole
await probe("/media/clip.mp4");                           // resolved against the page; by range if the server allows
await probe("https://cdn.example.com/clip.mp4");          // cross-origin: needs CORS (and range requests)
const res = await fetch("/media/clip.webm");
await probe(res.body!);                                   // a ReadableStream: gathered into a Blob first
// #endregion inputs

// #region outputs
// Memory: the bytes come back in result.data.
const out = await transcode(picked, { video: { codec: "h264", maxSize: 1280 } });
const url = URL.createObjectURL(new Blob([out.data! as BlobPart], { type: out.mimeType }));

// The Origin Private File System: written in place from the worker, seekable,
// a regular MP4 of any size without holding it in memory.
const root = await navigator.storage.getDirectory();
const handle = await root.getFileHandle("out.mp4", { create: true });
await transcode(picked, { output: handle });
const saved = await handle.getFile();                     // a File you can play, upload or keep

// A WritableStream: chunks as they're made (MP4 is written fragmented).
const parts: Uint8Array[] = [];
await transcode(picked, {
  format: "mp4",
  output: new WritableStream<Uint8Array>({ write: (chunk) => { parts.push(chunk); } }),
});
// #endregion outputs
console.log(url, saved.size, parts.length);
