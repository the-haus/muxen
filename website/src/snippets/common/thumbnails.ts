import { thumbnail, thumbnails } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
// #region basics
const poster = await thumbnail(input);                                   // JPEG, 10 % in (at most 10 s)
const at2 = await thumbnail(input, { at: 2, width: 640, format: "webp" });
const fast = await thumbnail(input, { at: "1:30", exact: false, maxSize: 320 }); // the keyframe before 1:30
const best = await thumbnail(input, { representative: true, maxSize: 1280, quality: 85 });
console.log(poster.width, poster.height, poster.time, poster.mimeType);
// #endregion basics

// #region several
const strip = await thumbnails(input, { count: 10, height: 90, format: "jpeg" }); // 5 % … 95 % of the duration
const chosen = await thumbnails(input, { times: [0.5, "0:10", "1:00"], width: 320 });
// #endregion several
console.log(at2, fast, best, strip, chosen);
