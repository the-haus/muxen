import { probe, thumbnail, transcode } from "@ffmpeg-bindings/ffmpeg";
declare const picker: HTMLInputElement;
declare const progress: HTMLProgressElement;
// ---cut---
picker.addEventListener("change", async () => {
  const file = picker.files?.[0];
  if (!file) return;

  // Reads only the header: cheap even for a 4 GB file.
  const info = await probe(file);
  console.log(info.duration, info.video?.codec, info.video?.displayWidth, info.video?.displayHeight);

  const poster = await thumbnail(file, { maxSize: 640, format: "webp" });
  img.src = URL.createObjectURL(new Blob([poster.data as BlobPart], { type: poster.mimeType }));

  const out = await transcode(file, {
    video: { codec: "h264", maxSize: 1280 },
    audio: { codec: "aac" },
    onProgress: (p) => (progress.value = p.ratio),
  });
  video.src = URL.createObjectURL(new Blob([out.data as BlobPart], { type: out.mimeType }));
});
