// After `astro build` with BASE_PATH=/sub/path/: Astro prefixes its own URLs
// (assets, sidebar, search), but links written in the content as "/guides/…"
// don't know the base. This prefixes every root-relative href and src in dist/.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const base = (process.env.BASE_PATH ?? "/").replace(/\/?$/, "/");
if (base === "/") process.exit(0);
const prefix = base.slice(0, -1);
const dist = join(import.meta.dirname, "../dist");
let changed = 0;
const walk = (dir) => {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith(".html")) {
      const html = readFileSync(p, "utf8");
      const next = html.replace(/(\s(?:href|src)=")\/(?!\/)/g, (m, attr, offset) =>
        html.startsWith(prefix + "/", offset + attr.length) ? m : `${attr}${prefix}/`);
      if (next !== html) { writeFileSync(p, next); changed++; }
    }
  }
};
walk(dist);
console.log(`rebase: links under ${base} in ${changed} page(s)`);
