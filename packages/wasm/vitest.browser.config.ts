import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

// The conformance suite in real browsers. Every response carries the
// cross-origin isolation headers, so the threaded build can run.
const isolation = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };
const browsers = (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",");

export default defineConfig({
  publicDir: "../../fixtures/media",
  server: { headers: isolation, fs: { allow: ["../.."] } },
  preview: { headers: isolation },
  optimizeDeps: { exclude: ["@ffmpeg-bindings/shared"] },
  test: {
    include: ["test/browser/*.test.ts"],
    testTimeout: 120_000,
    fileParallelism: false,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: browsers.map((browser) => ({ browser: browser as "chromium" | "firefox" | "webkit" })),
    },
  },
});
