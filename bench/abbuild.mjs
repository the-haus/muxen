// Interleaved A/B of two addon builds, one child process per round (A,B,B,A,…):
// node bench/abbuild.mjs <a.node> <b.node> "<job name substring>" [rounds=6] [runsPerRound=5]
// METRIC=cpu compares CPU time instead of wall time.
// Prints the pooled medians and the median of the per-round B/A ratios (robust to load drift).
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { median } from "./jobs.mjs";
const [a, b, needle, rounds = 6, per = 5] = process.argv.slice(2);
const one = join(import.meta.dirname, "one.mjs");
const all = { A: [], B: [] };
const ratios = [];
const run = (addon) => {
  const p = spawnSync(process.execPath, [one, needle, String(per), process.env.METRIC === "cpu" ? "cpu" : "json"], { env: { ...process.env, FFMPEG_BINDINGS_ADDON: addon }, encoding: "utf8" });
  if (p.status) throw new Error(p.stderr);
  return JSON.parse(p.stdout.trim().split("\n").pop());
};
for (let r = 0; r < Number(rounds); r++) {
  const order = r % 2 ? [["B", b], ["A", a]] : [["A", a], ["B", b]];
  const m = {};
  for (const [k, addon] of order) { const xs = run(addon); all[k].push(...xs); m[k] = median(xs); }
  ratios.push(m.B / m.A);
}
const ma = median(all.A), mb = median(all.B);
console.log(`${needle}: A ${ma.toFixed(2)} ms  B ${mb.toFixed(2)} ms  pooled ${((mb / ma - 1) * 100).toFixed(1)}%  paired ${((median(ratios) - 1) * 100).toFixed(1)}%  (n=${all.A.length} each; ratios ${ratios.map((x) => x.toFixed(2)).join(" ")})`);
