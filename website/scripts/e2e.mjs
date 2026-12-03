// End-to-end checks of the built site (dist/) in Chromium:
// - every page loads without console errors or failed requests;
// - the playground runs probe, thumbnail, waveform and transcode on the sample,
//   cross-origin isolated (headers), isolated through coi-serviceworker, and not isolated.
// Usage: node scripts/e2e.mjs [--only playground|pages] (after `pnpm build`)
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { chromium } from "playwright";
import { serve } from "./serve.mjs";

const dist = join(import.meta.dirname, "../dist");
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
let failures = 0;
const fail = (msg) => { failures++; console.log(`  ✗ ${msg}`); };
const pass = (msg) => console.log(`  ✓ ${msg}`);

function pages(dir = dist) {
  const out = [];
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) { if (f !== "_astro" && f !== "pagefind") out.push(...pages(p)); }
    else if (f === "index.html") out.push("/" + relative(dist, dir).split("\\").join("/") + (dir === dist ? "" : "/"));
  }
  return out.map((p) => p.replace(/^\/\/$/, "/").replace(/^\/$/, "/"));
}

const browser = await chromium.launch();

async function checkPages() {
  console.log("Pages: no console errors, no failed requests");
  const server = await serve({ dir: dist, isolated: true });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const all = pages().sort();
  const context = await browser.newContext();
  for (const path of all) {
    if (path.startsWith("/playground")) continue; // checked below, with the engine running
    const page = await context.newPage();
    const errors = [];
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("requestfailed", (r) => errors.push(`request failed: ${r.url()}`));
    page.on("response", (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`); });
    await page.goto(origin + path, { waitUntil: "load" });
    await page.waitForTimeout(150);
    if (errors.length) fail(`${path}: ${errors.join(" | ")}`); else pass(path);
    await page.close();
  }
  await context.close();
  server.close();
  return all.length;
}

/** @param {{ label: string, isolated: boolean, query: string, expectThreads: boolean, expectIsolated?: boolean, viaWorker?: boolean }} mode */
async function checkPlayground(mode) {
  console.log(`Playground: ${mode.label}`);
  const server = await serve({ dir: dist, isolated: mode.isolated });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto(`${origin}/playground/${mode.query}`);
    // coi-serviceworker registers, then reloads the page once it controls it.
    await page.waitForFunction(() => document.body.dataset.ready || document.body.dataset.error, null, { timeout: 60_000 });
    const env = await page.evaluate(() => ({
      isolated: crossOriginIsolated,
      sw: !!navigator.serviceWorker?.controller,
      threads: document.body.dataset.threads,
      error: document.body.dataset.error,
      text: document.getElementById("pg-env")?.textContent,
    }));
    if (env.error) throw new Error(`engine: ${env.error}`);
    if (env.isolated !== (mode.expectIsolated ?? mode.expectThreads)) fail(`crossOriginIsolated is ${env.isolated}`);
    if ((env.threads === "true") !== mode.expectThreads) fail(`threads: ${env.threads}`); else pass(`threads ${mode.expectThreads ? "on" : "off"}: ${env.text}`);
    if (mode.viaWorker && !env.sw) fail("coi-serviceworker isn't controlling the page");

    await page.click("#pg-sample");
    await page.waitForFunction(() => !document.querySelector("#pg-run-probe")?.hasAttribute("disabled"));

    await page.click("#pg-run-probe");
    await page.waitForFunction(() => document.body.dataset.probe || document.body.dataset.error, null, { timeout: 30_000 });
    const probe = JSON.parse(await page.textContent("#pg-probe-out"));
    if (probe.video?.codec === "h264" && probe.video.width === 1280 && probe.audio?.codec === "aac" && Math.abs(probe.duration - 5) < 0.1)
      pass(`probe: ${await page.textContent("#pg-probe-sum")}`);
    else fail(`probe: ${JSON.stringify(probe).slice(0, 200)}`);

    await page.click("#pg-run-thumb");
    await page.waitForFunction(() => document.body.dataset.thumbnail || document.body.dataset.error, null, { timeout: 30_000 });
    const thumb = await page.evaluate(async () => {
      const img = document.getElementById("pg-thumb");
      await img.decode();
      return { natural: `${img.naturalWidth}x${img.naturalHeight}`, state: document.body.dataset.thumbnail };
    });
    if (thumb.natural === "640x360" && thumb.state === "640x360") pass(`thumbnail: ${await page.textContent("#pg-thumb-meta")}`);
    else fail(`thumbnail: ${JSON.stringify(thumb)}`);

    await page.click("#pg-run-wave");
    await page.waitForFunction(() => document.body.dataset.waveform || document.body.dataset.error, null, { timeout: 30_000 });
    const wave = await page.evaluate(() => {
      const c = document.getElementById("pg-wave");
      const px = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let painted = 0;
      for (let i = 3; i < px.length; i += 4) if (px[i] > 0) painted++;
      return { buckets: Number(document.body.dataset.waveform), painted: painted / (c.width * c.height) };
    });
    if (wave.buckets > 16 && wave.painted > 0.02) pass(`waveform: ${await page.textContent("#pg-wave-meta")} (${(wave.painted * 100).toFixed(0)} % of the canvas painted)`);
    else fail(`waveform: ${JSON.stringify(wave)}`);

    await page.click("#pg-run-transcode");
    await page.waitForFunction(() => document.body.dataset.transcode || document.body.dataset.error, null, { timeout: 120_000 });
    const out = await page.evaluate(() => new Promise((resolve) => {
      const v = document.getElementById("pg-result-media");
      const done = () => resolve({ state: document.body.dataset.transcode, size: `${v.videoWidth}x${v.videoHeight}`, duration: v.duration, progress: document.getElementById("pg-progress").value, download: document.getElementById("pg-download").getAttribute("download") });
      if (v.readyState >= 1) done(); else { v.onloadedmetadata = done; v.onerror = () => resolve({ error: v.error?.code }); }
    }));
    if (out.size === "640x360" && Math.abs(out.duration - 5) < 0.2 && out.progress === 1 && out.download?.endsWith(".mp4"))
      pass(`transcode: ${await page.textContent("#pg-out-meta")}`);
    else fail(`transcode: ${JSON.stringify(out)}`);
    const err = await page.evaluate(() => document.body.dataset.error);
    if (err) fail(`playground error: ${err}`);
  } catch (e) {
    fail(String(e));
  }
  if (errors.length) fail(`console errors: ${errors.join(" | ")}`); else pass("no console errors");
  await context.close();
  server.close();
}

if (only !== "playground") await checkPages();
if (only !== "pages") {
  await checkPlayground({ label: "cross-origin isolated by response headers", isolated: true, query: "", expectThreads: true });
  await checkPlayground({ label: "no headers, isolated by coi-serviceworker", isolated: false, query: "", expectThreads: true, viaWorker: true });
  await checkPlayground({ label: "no headers, no service worker (single-threaded)", isolated: false, query: "?coi=0", expectThreads: false });
  await checkPlayground({ label: "isolated, threads turned off (?threads=0)", isolated: true, query: "?threads=0", expectThreads: false, expectIsolated: true });
}
await browser.close();
console.log(failures ? `\n${failures} failure(s)` : "\nAll good.");
process.exit(failures ? 1 : 0);
