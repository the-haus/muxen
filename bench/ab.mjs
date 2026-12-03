// Interleaved A/B of two option sets on one input: node bench/ab.mjs <runs> <input> '<jsonA>' '<jsonB>'
import * as ff from "@ffmpeg-bindings/node";
import { median } from "./jobs.mjs";
const [runs, input, a, b] = process.argv.slice(2);
const opts = [JSON.parse(a), JSON.parse(b)];
const fn = (o) => (o.$fn ? ff[o.$fn](input, o.args) : ff.transcode(input, o));
for (const o of opts) await fn(o);
const t = [[], []];
for (let i = 0; i < Number(runs); i++) for (const k of [0, 1]) { const s = performance.now(); await fn(opts[k]); t[k].push(performance.now() - s); }
console.log("A", median(t[0]).toFixed(1), "B", median(t[1]).toFixed(1), "ms (median of", runs + ")", "A:", t[0].map((x) => x.toFixed(0)).join(" "), "B:", t[1].map((x) => x.toFixed(0)).join(" "));
