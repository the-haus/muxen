import { FFmpegError, presets, probe, transcode } from "@ffmpeg-bindings/ffmpeg";
declare const progress: HTMLProgressElement;
// ---cut---
/** Compress a picked video on the device before uploading it: smaller, faster, no GPS tags. */
async function uploadVideo(picked: File, signal: AbortSignal): Promise<Response> {
  const info = await probe(picked, { signal });          // reads the header only
  if (!info.video) throw new Error("Pick a video.");
  if ((info.duration ?? 0) > 600) throw new Error("Videos can be at most 10 minutes.");

  const out = await transcode(picked, {
    ...presets.upload,                                     // 720p H.264 + AAC, metadata stripped
    limits: { maxDuration: 600, maxOutputBytes: 300 * 1024 ** 2 },
    signal,
    onProgress: (p) => { progress.value = Math.max(0, p.ratio); },
  });

  const body = new Blob([out.data! as BlobPart], { type: out.mimeType });
  return fetch("/upload", { method: "POST", body, signal });
}

try {
  await uploadVideo(file, AbortSignal.timeout(10 * 60_000));
} catch (e) {
  if (e instanceof FFmpegError && e.code === "INVALID_INPUT") alert("That file isn't a video we can read.");
  else throw e;
}
