import { preload, transcode } from "@ffmpeg-bindings/wasm";
// ---cut---
// ffmpeg.wasm:
//   await ffmpeg.load();
//   await ffmpeg.writeFile("in.mp4", await fetchFile(file));
//   await ffmpeg.exec(["-i", "in.mp4", "-vf", "scale=-2:360", "-c:v", "libx264", "out.mp4"]);
//   const data = await ffmpeg.readFile("out.mp4");
await preload(); // optional: the first job starts the worker anyway

const { data, mimeType } = await transcode(file, {   // the File is read in slices, never copied in
  video: { codec: "h264", maxHeight: 360 },
});
video.src = URL.createObjectURL(new Blob([data as BlobPart], { type: mimeType }));
