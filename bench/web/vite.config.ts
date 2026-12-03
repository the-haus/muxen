import { defineConfig } from "vite";
export default defineConfig({
  publicDir: "public",
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@ffmpeg/ffmpeg", "@muxen/web"] },
});
