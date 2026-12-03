import { writeFile } from "node:fs/promises";
import { probe, thumbnail, thumbnails } from "@ffmpeg-bindings/node";
// ---cut---
// #region write
const poster = await thumbnail("talk.mp4", { representative: true, maxSize: 1280, format: "webp" });
await writeFile("talk.webp", poster.data);

// Cover art: an audio file's picture comes back with time null.
const cover = await thumbnail("album/track01.mp3", { maxSize: 600 });
if (cover.time === null) await writeFile("cover.jpg", cover.data);

// A preview every 10 seconds, for a seek bar.
const info = await probe("talk.mp4");
const times = Array.from({ length: Math.floor((info.duration ?? 0) / 10) }, (_, i) => i * 10);
const shots = await thumbnails("talk.mp4", { times, width: 160, exact: false });
await Promise.all(shots.map((s, i) => writeFile(`seek-${String(i).padStart(3, "0")}.jpg`, s.data)));
// #endregion write
