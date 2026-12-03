// The production build, in real browsers: served with and without cross-origin
// isolation (threaded and single-threaded builds), the sample clip run through
// probe, thumbnail, waveform and transcode.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { chromium, firefox, webkit } from "playwright";

const dist = join(import.meta.dirname, "dist");
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".mp4": "video/mp4" };

function serve(isolated) {
  const server = createServer((req, res) => {
    let p = join(dist, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!existsSync(p) || statSync(p).isDirectory()) p = join(dist, "index.html");
    res.setHeader("Content-Type", types[extname(p)] ?? "application/octet-stream");
    if (isolated) {
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    }
    createReadStream(p).pipe(res);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

const engines = { chromium, firefox, webkit };
const wanted = (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",");
let failed = 0;
for (const isolated of [true, false]) {
  const server = await serve(isolated);
  const url = `http://127.0.0.1:${server.address().port}/`;
  for (const name of wanted) {
    const browser = await engines[name].launch();
    const page = await browser.newPage({ viewport: { width: 820, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url);
    await page.waitForFunction(() => document.getElementById("env").textContent.length > 0, null, { timeout: 30_000 });
    await page.click("#sample");
    await page.waitForFunction(() => document.body.dataset.done || document.body.dataset.error, null, { timeout: 120_000 });
    const state = await page.evaluate(() => ({
      env: document.getElementById("env").textContent,
      error: document.body.dataset.error,
      log: document.getElementById("log").textContent,
      thumb: document.getElementById("thumb").naturalWidth,
      video: new Promise((r) => {
        const v = document.getElementById("out");
        if (v.readyState >= 1) r(`${v.videoWidth}×${v.videoHeight} ${v.duration.toFixed(2)} s`);
        else v.onloadedmetadata = () => r(`${v.videoWidth}×${v.videoHeight} ${v.duration.toFixed(2)} s`);
        v.onerror = () => r(`error ${v.error?.code}`);
      }),
    }));
    state.video = await page.evaluate(() => new Promise((r) => {
      const v = document.getElementById("out");
      const done = () => r(`${v.videoWidth}×${v.videoHeight} ${v.duration.toFixed(2)} s`);
      if (v.readyState >= 1) done(); else { v.onloadedmetadata = done; v.onerror = () => r(`error ${v.error?.code}`); setTimeout(() => r("no metadata"), 10_000); }
    }));
    const ok = !state.error && state.thumb === 640 && /^640×360/.test(state.video) && errors.length === 0 &&
      state.env.includes(isolated ? "threads on" : "single-threaded");
    if (!ok) failed++;
    console.log(`${ok ? "✓" : "✗"} ${name} ${isolated ? "isolated" : "not isolated"} · ${state.env} · thumb ${state.thumb} · video ${state.video}`);
    console.log("   " + state.log.trim().split("\n").join("\n   "));
    if (errors.length) console.log("   page errors:", errors);
    await page.screenshot({ path: join(import.meta.dirname, `../../.build/web-${name}-${isolated ? "mt" : "st"}.png`) });
    await browser.close();
  }
  server.close();
}
process.exit(failed ? 1 : 0);
