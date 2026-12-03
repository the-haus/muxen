import * as ff from "./dist/index.js";
ff.configure({ threads: process.argv[2] !== "st" });
const t0 = performance.now();
const step = async (name, p) => { const r = await Promise.race([p, new Promise((_, j) => setTimeout(() => j(new Error("timeout")), 15000))]); console.log(name, (performance.now() - t0).toFixed(0), "ms", String(JSON.stringify(r)).slice(0, 150)); };
try {
  await step("preload", ff.preload());
  await step("caps", ff.capabilities().then((c) => c.ffmpeg));
  await step("probe", ff.probe("../../fixtures/media/h264-aac.mp4").then((r) => r.duration));
  await step("thumb", ff.thumbnail("../../fixtures/media/h264-aac.mp4", { width: 64 }).then((r) => r.width));
  await step("transcode", ff.transcode("../../fixtures/media/h264-aac.mp4", { video: { maxSize: 320 } }).then((r) => [r.video, r.duration]));
} catch (e) { console.log("FAIL", e.message); }
ff.terminate();
