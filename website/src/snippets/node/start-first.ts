import { probe, transcode, thumbnail } from "@ffmpeg-bindings/ffmpeg";
import { writeFile } from "node:fs/promises";
// ---cut---
const info = await probe("in.mov");
console.log(info.format.name, info.duration, info.video?.codec, info.video?.displayWidth, info.video?.displayHeight);

// A path as output writes the file; MP4 gets its index up front.
const result = await transcode("in.mov", {
  output: "out.mp4",
  video: { codec: "h264", maxSize: 1280 },
  onProgress: (p) => process.stdout.write(`\r${Math.round(p.ratio * 100)} %`),
});
console.log(`\n${result.video?.encoder} ${result.video?.width}×${result.video?.height}, ${result.size} bytes in ${result.elapsed.toFixed(2)} s`);

// No output: the bytes come back in `data`.
const poster = await thumbnail("in.mov", { at: 1, width: 480, format: "webp" });
await writeFile("poster.webp", poster.data);
