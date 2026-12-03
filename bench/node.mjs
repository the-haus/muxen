// Node.js addon vs the ffmpeg CLI (spawned per job, as fluent-ffmpeg and friends do).
// Usage: node bench/node.mjs [runs=9]
import { spawnSync } from "node:child_process";
import * as ff from "@ffmpeg-bindings/node";
import { JOBS, median } from "./jobs.mjs";

const runs = Number(process.argv[2] ?? 9);
const hasCli = spawnSync("ffmpeg", ["-version"]).status === 0;
console.log(`FFmpeg ${ff.ffmpegVersion()} · Node ${process.version} · ${process.platform}-${process.arch} · median of ${runs}\n`);
const keep = setInterval(() => {}, 1000); // a pending reader alone doesn't hold the event loop open
console.log("| job | bindings | ffmpeg CLI | |\n| --- | ---: | ---: | ---: |");
for (const job of JOBS.filter((j) => !j.platform || j.platform === process.platform)) {
  await job.api(ff); // warm
  const n = job.long ? Math.min(runs, 3) : runs;
  const a = [];
  for (let i = 0; i < n; i++) { const t = performance.now(); await job.api(ff); a.push(performance.now() - t); }
  let c;
  if (hasCli) {
    const ts = [];
    for (let i = 0; i < n; i++) { const t = performance.now(); const r = spawnSync(job.cli[0], job.cli.slice(1)); if (r.status) throw new Error(r.stderr.toString()); ts.push(performance.now() - t); }
    c = median(ts);
  }
  const m = median(a);
  console.log(`| ${job.name} | ${m.toFixed(1)} ms | ${c ? c.toFixed(1) + " ms" : "–"} | ${c ? (c / m).toFixed(1) + "×" : ""} |`);
}
clearInterval(keep);
