// Screenshots of the built site in light and dark: the home page, a guide, the
// API reference and the playground (after running the sample through it).
// Usage: node scripts/screenshots.mjs [path …]  → screenshots/*.png
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { serve } from "./serve.mjs";

const dist = join(import.meta.dirname, "../dist");
const out = join(import.meta.dirname, "../screenshots");
mkdirSync(out, { recursive: true });

const targets = process.argv.slice(2).length
  ? process.argv.slice(2).map((p) => ({ name: p.replace(/\W+/g, "-").replace(/^-|-$/g, "") || "home", path: p }))
  : [
      { name: "home", path: "/" },
      { name: "guide-transcoding", path: "/guides/transcoding/" },
      { name: "reference-transcode", path: "/reference/transcode/" },
      { name: "playground", path: "/playground/", playground: true },
    ];

const server = await serve({ dir: dist, isolated: true });
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
for (const theme of ["light", "dark"]) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: theme, deviceScaleFactor: 1 });
  await context.addInitScript((t) => localStorage.setItem("starlight-theme", t), theme);
  for (const t of targets) {
    const page = await context.newPage();
    await page.goto(origin + t.path, { waitUntil: "networkidle" });
    if (t.playground) {
      await page.waitForFunction(() => document.body.dataset.ready, null, { timeout: 60_000 });
      await page.click("#pg-sample");
      await page.waitForFunction(() => !document.querySelector("#pg-run-all")?.hasAttribute("disabled"));
      await page.click("#pg-run-all");
      await page.waitForFunction(() => document.body.dataset.transcode || document.body.dataset.error, null, { timeout: 120_000 });
      await page.waitForTimeout(500);
    }
    const file = join(out, `${t.name}-${theme}.png`);
    await page.screenshot({ path: file, fullPage: !!t.full || !!process.env.FULL });
    console.log(file);
    await page.close();
  }
  await context.close();
}
await browser.close();
server.close();
