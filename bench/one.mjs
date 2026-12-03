// Times one bench job: node bench/one.mjs "<name substring>" [runs] [json|cpu]
// "cpu": the process's CPU time per run (user + system, every thread), which
// other processes' load disturbs less than wall time.
import * as ff from "@ffmpeg-bindings/node";
import { JOBS, median } from "./jobs.mjs";
const [needle, runsArg, mode] = process.argv.slice(2);
const runs = Number(runsArg ?? 5);
const job = JOBS.find((j) => j.name.includes(needle));
if (!job) throw new Error("no job " + needle);
const keep = setInterval(() => {}, 1000); // a pending reader alone doesn't hold the event loop open
await job.api(ff);
const a = [];
for (let i = 0; i < runs; i++) {
  const t = performance.now(), c = process.cpuUsage();
  await job.api(ff);
  const u = process.cpuUsage(c);
  a.push(mode === "cpu" ? (u.user + u.system) / 1000 : performance.now() - t);
}
if (mode === "json" || mode === "cpu") console.log(JSON.stringify(a));
else console.log(job.name, "median", median(a).toFixed(1), "ms", a.map((x) => x.toFixed(0)).join(" "));
clearInterval(keep);
