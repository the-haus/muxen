// The benchmark tables, read from the repository README at build time, so the
// site shows exactly the published numbers and never a copy that drifts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./api-model.mjs";

function tableAfter(md, heading) {
  const at = md.indexOf(heading);
  if (at < 0) throw new Error(`readme: no "${heading}" section in README.md`);
  const lines = md.slice(at).split("\n");
  const start = lines.findIndex((l) => l.startsWith("|"));
  const rows = [];
  for (let i = start; i < lines.length && lines[i].startsWith("|"); i++) {
    rows.push(lines[i].replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  }
  const [head, , ...body] = rows;
  if (!head || body.length === 0) throw new Error(`readme: no table under "${heading}"`);
  return { head, rows: body };
}

export function benchmarks(root = repoRoot()) {
  const md = readFileSync(join(root, "README.md"), "utf8");
  const node = tableAfter(md, "## Performance");
  const web = tableAfter(md, "### In the browser, against ffmpeg.wasm");
  const footnotes = md
    .slice(md.indexOf("### In the browser, against ffmpeg.wasm"))
    .split("\n")
    .filter((l) => /^[¹²³]/.test(l));
  return { node, web, footnotes };
}

/** A row by the start of its job name. */
export function row(table, startsWith) {
  const r = table.rows.find((x) => x[0].startsWith(startsWith));
  if (!r) throw new Error(`readme: no benchmark row starting "${startsWith}"`);
  return r;
}

/** "2.4 ms" → 2.4 */
export function ms(cell) {
  const m = /([\d.]+)\s*ms/.exec(cell);
  return m ? Number(m[1]) : NaN;
}
