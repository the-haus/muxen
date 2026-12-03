import { thumbnail, thumbnails } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// #region thumbnail
// One frame: by default 10 % in (at most 10 s), upright, as JPEG.
const poster = await thumbnail(input, { maxSize: 640, format: "webp", quality: 75 });
console.log(poster.width, poster.height, poster.time, poster.mimeType);

// The most typical frame from 2 s on, skipping black and blurred ones.
const best = await thumbnail(input, { at: 2, representative: true, width: 480 });
// #endregion thumbnail

// #region thumbnails
// Eight evenly spaced stills (5 % to 95 % of the duration), or at exact times.
const strip = await thumbnails(input, { count: 8, width: 160 });
const marks = await thumbnails(input, { times: [1, "0:30", "1:15.5"], width: 320, exact: false });
// #endregion thumbnails
void best; void strip; void marks;
