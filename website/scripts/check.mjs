// `pnpm docs:check`: what keeps the documentation honest.
//
// 1. Every code sample typechecks against the real package sources (src/snippets,
//    under the Node.js, browser and React Native configurations), and so does the playground.
// 2. Pages show code only through <Snippet>: no TypeScript/JavaScript fences in the content.
// 3. Every <Snippet file region> exists, and every snippet file is shown somewhere.
// 4. Every exported name of the packages is documented in the API reference, under a heading of its own name.
// 5. The fallback field notes (src/lib/api-notes.mjs) name real, still-undocumented fields.
// 6. Every benchmark-looking figure in the content ("2.4 ms", "13.5×") appears in the published sources.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { apiModel, publicNames, repoRoot } from "../src/lib/api-model.mjs";
import { NOTES } from "../src/lib/api-notes.mjs";
import { anchorOf, referenceRegistry } from "../src/lib/render.mjs";

const site = join(import.meta.dirname, "..");
const root = repoRoot(site);
const content = join(site, "src/content/docs");
const snippets = join(site, "src/snippets");
let failed = 0;
const fail = (msg) => { failed++; console.log(`  ✗ ${msg}`); };
const ok = (msg) => console.log(`  ✓ ${msg}`);

function walk(dir, test) {
  const out = [];
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) out.push(...walk(p, test));
    else if (test(p)) out.push(p);
  }
  return out;
}
const pages = walk(content, (p) => /\.mdx?$/.test(p)).concat(walk(join(site, "src/pages"), (p) => p.endsWith(".astro")));
const text = new Map(pages.map((p) => [p, readFileSync(p, "utf8")]));

// 1 ---------------------------------------------------------------------------
console.log("Code samples typecheck against the package sources");
const tsc = join(site, "node_modules/.bin/tsc");
for (const cfg of ["node", "web", "rn"]) {
  try {
    execFileSync(tsc, ["-p", join(snippets, `tsconfig.${cfg}.json`)], { stdio: "pipe" });
    ok(`tsconfig.${cfg}.json`);
  } catch (e) {
    fail(`tsconfig.${cfg}.json:\n${String(e.stdout)}${String(e.stderr)}`);
  }
}

// 2 ---------------------------------------------------------------------------
console.log("No unchecked code in the pages");
for (const [p, t] of text) {
  if (!/\.mdx?$/.test(p)) continue;
  for (const m of t.matchAll(/^\s*```(ts|tsx|typescript|js|jsx|javascript|mjs|cjs)\b/gm)) {
    fail(`${relative(site, p)}: a \`\`\`${m[1]} block; put it in src/snippets/ and use <Snippet>`);
  }
}
if (!failed) ok("all TypeScript and JavaScript comes from src/snippets/");

// 3 ---------------------------------------------------------------------------
console.log("Snippets exist and are used");
const used = new Set();
for (const [p, t] of text) {
  for (const m of t.matchAll(/<Snippet\b([^>]*)\/>/g)) {
    const file = /file="([^"]+)"/.exec(m[1])?.[1];
    const region = /region="([^"]+)"/.exec(m[1])?.[1];
    if (!file) { fail(`${relative(site, p)}: <Snippet> without file`); continue; }
    used.add(file);
    const path = join(snippets, file);
    if (!existsSync(path)) { fail(`${relative(site, p)}: no snippet ${file}`); continue; }
    if (region) {
      const src = readFileSync(path, "utf8");
      if (!src.includes(`// #region ${region}\n`) || !src.includes(`// #endregion ${region}`)) fail(`${relative(site, p)}: no region "${region}" in ${file}`);
    }
  }
}
const files = walk(snippets, (p) => !/tsconfig|globals\.d\.ts$/.test(p)).map((p) => relative(snippets, p));
const orphans = files.filter((f) => !used.has(f));
for (const f of orphans) fail(`src/snippets/${f} isn't shown on any page`);
if (!orphans.length) ok(`${used.size} snippets, all shown`);

// 4 ---------------------------------------------------------------------------
console.log("Every export is documented in the API reference");
const registry = referenceRegistry(root);
const names = publicNames(root);
let missing = 0;
for (const n of names) {
  if (!registry.has(n)) { missing++; fail(`${n} is exported but not in the reference (<TypeTable name="${n}"> or <ApiFn>)`); }
}
const refDir = join(content, "reference");
for (const [n, to] of registry) {
  const page = to.split("#")[0].replace(/^reference\/?/, "").replace(/\/$/, "") || "index";
  const file = [join(refDir, `${page}.mdx`), join(refDir, `${page}.md`)].find(existsSync);
  const src = file ? readFileSync(file, "utf8") : "";
  const headings = [...src.matchAll(/^#{2,4}\s+`?([^`\n]+?)`?\s*$/gm)].map((m) => anchorOf(m[1]));
  if (!headings.includes(anchorOf(n))) { missing++; fail(`reference/${page}: <TypeTable name="${n}"> needs a heading "### ${n}" (links point at #${anchorOf(n)})`); }
}
if (!missing) ok(`${names.length} exported names, each under its own heading`);

// 5 ---------------------------------------------------------------------------
console.log("Field notes match the sources");
const model = apiModel(root);
let stale = 0;
for (const key of Object.keys(NOTES)) {
  const [owner, field] = key.split(".");
  const d = model.get(owner);
  const m = d?.members.find((x) => x.name === field);
  if (!m) { stale++; fail(`api-notes: ${key} is no longer a field`); }
  else if (m.doc) { stale++; fail(`api-notes: ${key} has a comment in the source now; drop the note`); }
}
if (!stale) ok(`${Object.keys(NOTES).length} notes, all for real fields without a source comment`);

// 6 ---------------------------------------------------------------------------
console.log("Figures come from the published sources");
const sources = [
  "README.md", "docs/browser.md", "docs/building.md", "docs/licensing.md",
  "packages/shared/src/types.ts", "packages/shared/src/presets.ts", "packages/wasm/src/index.ts",
  "packages/react-native/README.md", "packages/node/README.md", "bench/jobs.mjs",
].map((f) => readFileSync(join(root, f), "utf8")).join("\n");
const norm = (s) => s.replace(/\s+/g, " ");
const corpus = norm(sources);
// Figures the pages work out themselves, not measurements.
const COMPUTED = new Set(["20 ms"]); // 960 samples at 48 kHz (guides/frames-samples)
let figures = 0, unknown = 0;
for (const [p, t] of text) {
  if (!/\.mdx?$/.test(p)) continue;
  // Skip code and the import lines; check prose and tables.
  const prose = t.replace(/```[\s\S]*?```/g, "").replace(/^import .*$/gm, "");
  // "2.4 ms", "13.5×"; not sizes like "1280×720".
  for (const m of prose.matchAll(/\b(\d+(?:\.\d+)?)\s?(ms\b|×(?!\s?\d))/g)) {
    figures++;
    const fig = norm(m[0]);
    const alt = fig.includes(" ") ? fig.replace(" ", "") : fig.replace(/(\d)(ms)/, "$1 $2");
    const documentedDefault = m[2] === "ms" && corpus.includes(`Default ${m[1]}.`);
    if (!corpus.includes(fig) && !corpus.includes(alt) && !documentedDefault && !COMPUTED.has(fig)) { unknown++; fail(`${relative(site, p)}: "${m[0]}" isn't in the README, docs or sources`); }
  }
}
if (!unknown) ok(`${figures} figures, all found in the sources`);

console.log(failed ? `\n${failed} problem(s).` : "\ndocs:check passed.");
process.exit(failed ? 1 : 0);
