// Screenshots of the built site in light and dark, at desktop, tablet and phone widths:
// the home page, a guide, the API reference and the playground (after running the
// sample through it). The home page is also captured full length.
// Usage: node scripts/screenshots.mjs [path …]   → screenshots/*.png
//   SIZES=desktop,phone   only some widths      THEMES=dark   only one scheme    FULL=1  full length
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { serve } from "./serve.mjs";

const dist = join(import.meta.dirname, "../dist");
const out = join(import.meta.dirname, "../screenshots");
mkdirSync(out, { recursive: true });

const SIZES = { desktop: [1440, 900], tablet: [820, 1100], phone: [390, 844] };
const sizes = (process.env.SIZES ?? "desktop,tablet,phone").split(",").filter((s) => s in SIZES);
const themes = (process.env.THEMES ?? "light,dark").split(",");

const targets = process.argv.slice(2).length
  ? process.argv.slice(2).map((p) => ({ name: p.replace(/\W+/g, "-").replace(/^-|-$/g, "") || "home", path: p, full: !!process.env.FULL, playground: p.startsWith("/playground") }))
  : [
      { name: "home", path: "/" },
      { name: "home-full", path: "/", full: true },
      { name: "guide-transcoding", path: "/guides/transcoding/" },
      { name: "reference-transcode", path: "/reference/transcode/" },
      { name: "playground", path: "/playground/", playground: true },
    ];

const server = await serve({ dir: dist, isolated: true });
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
for (const theme of themes) {
  for (const size of sizes) {
    const [width, height] = SIZES[size];
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1 });
    await context.addInitScript((t) => localStorage.setItem("starlight-theme", t), theme);
    for (const t of targets) {
      const page = await context.newPage();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(origin + t.path, { waitUntil: "networkidle" });
      if (t.playground) {
        await page.waitForFunction(() => document.body.dataset.ready, null, { timeout: 60_000 });
        await page.click("#pg-sample");
        await page.waitForFunction(() => !document.querySelector("#pg-run-all")?.hasAttribute("disabled"));
        await page.click("#pg-run-all");
        await page.waitForFunction(() => document.body.dataset.transcode || document.body.dataset.error, null, { timeout: 120_000 });
        await page.evaluate(() => {
          const v = document.querySelector("#pg-result video");
          if (v instanceof HTMLVideoElement) { v.pause(); v.currentTime = 1; }
        });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(600);
      }
      const file = join(out, `${t.name}-${theme}-${size}.png`);
      await page.screenshot({ path: file, fullPage: !!t.full || !!t.playground });
      console.log(file);
      await page.close();
    }
    await context.close();
  }
}
await browser.close();
server.close();
