// Serves the built page (with and without cross-origin isolation) and reads the timings.
// Usage: pnpm bench (BROWSERS=chromium,firefox,webkit)
import { cpSync, createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join } from "node:path";
import { createRequire } from "node:module";
import { chromium, firefox, webkit } from "playwright";

const here = import.meta.dirname;
const require = createRequire(import.meta.url);
const dist = join(here, "dist");
for (const [pkg, dir] of [["@ffmpeg/core", "core"], ["@ffmpeg/core-mt", "core-mt"]]) {
  const src = join(here, "node_modules", pkg, "dist/esm");
  mkdirSync(join(dist, dir), { recursive: true });
  cpSync(src, join(dist, dir), { recursive: true });
}
cpSync(join(here, "../../.build/bench/long-1080p.mp4"), join(dist, "clip-long.mp4"));
cpSync(join(here, "../../fixtures/media/h264-aac.mp4"), join(dist, "clip.mp4"));

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".mp4": "video/mp4" };
const serve = (isolated) => new Promise((r) => {
  const s = createServer((req, res) => {
    let p = join(dist, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!existsSync(p) || statSync(p).isDirectory()) p = join(dist, "index.html");
    res.setHeader("Content-Type", types[extname(p)] ?? "application/octet-stream");
    if (isolated) { res.setHeader("Cross-Origin-Opener-Policy", "same-origin"); res.setHeader("Cross-Origin-Embedder-Policy", "require-corp"); }
    createReadStream(p).pipe(res);
  });
  s.listen(0, "127.0.0.1", () => r(s));
});

const engines = { chromium, firefox, webkit };
for (const name of (process.env.BROWSERS ?? "chromium").split(",")) {
  for (const isolated of (process.env.ISOLATED ? [process.env.ISOLATED === "1"] : [true, false])) {
    const server = await serve(isolated);
    const browser = await engines[name].launch();
    const page = await browser.newPage();
    page.on("console", (m) => process.env.VERBOSE && console.log("  [page]", m.text()));
    page.on("pageerror", (e) => console.log("  [page error]", e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/${process.env.JOB ? "?job=" + encodeURIComponent(process.env.JOB) : ""}`);
    const res = await page.waitForFunction(() => window.result, null, { timeout: Number(process.env.TIMEOUT ?? 600_000) }).then((h) => h.jsonValue());
    console.log(`\n### ${name}, ${isolated ? "threads (cross-origin isolated)" : "single thread"}\n`);
    if (res.error) console.log("error:", res.error);
    else {
      console.log("| job | ffmpeg-bindings | ffmpeg.wasm | |\n| --- | ---: | ---: | ---: |");
      for (const [job, a, b] of res.rows) console.log(`| ${job} | ${a.toFixed(0)} ms | ${typeof b === "string" ? b : b.toFixed(0) + " ms"} | ${typeof b === "string" ? "" : (b / a).toFixed(1) + "×"} |`);
    }
    await browser.close();
    server.close();
  }
}
