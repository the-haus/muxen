// Runs one bench job for N seconds (for a profiler): node bench/loop.mjs "<name>" [seconds]
import * as ff from "@ffmpeg-bindings/node";
import { JOBS } from "./jobs.mjs";
const [needle, secs] = process.argv.slice(2);
const job = JOBS.find((j) => j.name.includes(needle));
const end = performance.now() + Number(secs ?? 10) * 1000;
let n = 0;
while (performance.now() < end) { await job.api(ff); n++; }
console.log(job.name, n, "runs");
