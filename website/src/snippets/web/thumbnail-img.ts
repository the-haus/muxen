import { thumbnail, thumbnails } from "@ffmpeg-bindings/ffmpeg";
declare const strip: HTMLCanvasElement;
// ---cut---
// #region img
const t = await thumbnail(file, { width: 640, format: "webp" });
img.src = URL.createObjectURL(new Blob([t.data as BlobPart], { type: t.mimeType }));
img.width = t.width;
img.height = t.height;
// Revoke the URL when the image goes away: URL.revokeObjectURL(img.src)
// #endregion img

// #region poster
video.poster = URL.createObjectURL(new Blob([t.data as BlobPart], { type: t.mimeType }));
video.src = URL.createObjectURL(file);
// #endregion poster

// #region strip
// A scrubbing strip: ten frames side by side on one canvas.
const frames = await thumbnails(file, { count: 10, height: 90, format: "jpeg", exact: false });
strip.width = frames.reduce((w, f) => w + f.width, 0);
strip.height = 90;
const g = strip.getContext("2d")!;
let x = 0;
for (const f of frames) {
  const bitmap = await createImageBitmap(new Blob([f.data as BlobPart], { type: f.mimeType }));
  g.drawImage(bitmap, x, 0);
  x += f.width;
  bitmap.close();
}
// #endregion strip
