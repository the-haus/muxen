// The wasm engine under Node (same V8 as Chromium): load, first job, then medians.
import { pathToFileURL } from "node:url";
// Usage: node bench/wasm.mjs [mt|st] [runs=5] [json]
// WASM_DIR=<dir with ffb-*.mjs/.wasm> compares another build.
import * as ff from "@ffmpeg-bindings/wasm";
import { join } from "node:path";
import { median } from "./jobs.mjs";
const [variant = "mt", runsArg = "5", mode] = process.argv.slice(2);
const runs = Number(runsArg);
const media = join(import.meta.dirname, "../fixtures/media");
const f = (n) => join(media, n);
ff.configure({ threads: variant === "mt", ...(process.env.WASM_DIR ? { wasmBase: pathToFileURL(process.env.WASM_DIR.replace(/\/?$/, "/")).href } : {}) });
const keep = setInterval(() => {}, 1000);
const res = {};
let t = performance.now();
await ff.preload();
res.load = performance.now() - t;
t = performance.now();
await ff.thumbnail(f("h264-aac.mp4"), { at: 2, width: 320 });
res["first thumbnail"] = performance.now() - t;
const jobs = {
  probe: () => ff.probe(f("h264-aac.mp4")),
  thumbnail: () => ff.thumbnail(f("h264-aac.mp4"), { at: 2, width: 320 }),
  "remux mp4": () => ff.remux(f("moov-at-end.mp4"), { format: "mp4" }),
  "720p→360p VP9+Opus": () => ff.transcode(f("h264-aac.mp4"), { format: "webm", video: { codec: "vp9", maxSize: 640, preset: "fast" }, audio: { codec: "opus" } }),
  "720p→360p H.264+AAC": () => ff.transcode(f("h264-aac.mp4"), { video: { codec: "h264", maxSize: 640, preset: "fastest" }, audio: { codec: "aac" } }),
  "wav→opus": () => ff.transcode(f("stereo.wav"), { format: "ogg", audio: { codec: "opus" } }),
  waveform: () => ff.waveform(f("voice.m4a"), { buckets: 1000 }),
};
for (const [name, fn] of Object.entries(jobs)) {
  if (process.env.JOB && !name.includes(process.env.JOB)) continue;
  await fn();
  const a = [];
  for (let i = 0; i < runs; i++) { const s = performance.now(); await fn(); a.push(performance.now() - s); }
  res[name] = median(a);
}
ff.terminate();
clearInterval(keep);
if (mode === "json") console.log(JSON.stringify(res));
else for (const [k, v] of Object.entries(res)) console.log(`${k.padEnd(24)} ${v.toFixed(1)} ms`);
