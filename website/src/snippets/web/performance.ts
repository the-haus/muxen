import { configure, preload, transcode } from "@ffmpeg-bindings/wasm";
declare const picker: HTMLInputElement;
// ---cut---
// #region preload
// Before the first job (configure only takes effect before it).
configure({ threadsPerJob: 4, maxWorkers: 2 });

// Compile the module and start the worker while the user is still choosing a file.
void preload();
picker.addEventListener("change", async () => {
  const f = picker.files![0]!;
  await transcode(f, { video: { codec: "h264", maxSize: 1280 } });
});
// #endregion preload

// #region opfs
// Large outputs: write into the Origin Private File System instead of memory.
const root = await navigator.storage.getDirectory();
const handle = await root.getFileHandle("out.mp4", { create: true });
await transcode(file, { output: handle, video: { codec: "h264", maxSize: 1920 } });
const result = await handle.getFile(); // a File backed by disk, ready to upload
// #endregion opfs
console.log(result.size);
