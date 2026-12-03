import { readdir } from "node:fs/promises";
import { join, parse } from "node:path";
import { presets, transcode } from "@ffmpeg-bindings/node";
// ---cut---
// Every video in a folder, made web-ready, a few at a time: each job runs on its own thread.
const dir = process.argv[2] ?? ".";
const files = (await readdir(dir)).filter((f) => /\.(mov|mkv|avi|mp4)$/i.test(f));
const queue = [...files];
await Promise.all(
  Array.from({ length: 3 }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const r = await transcode(join(dir, f), { ...presets.web, output: join(dir, `${parse(f).name}.web.mp4`) });
      console.log(f, "→", `${r.video?.width}×${r.video?.height}`, `${(r.size / 1e6).toFixed(1)} MB`, `${r.speed.toFixed(1)}×`);
    }
  }),
);
