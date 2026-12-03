import { defineConfig } from "vite";

// Cross-origin isolation turns on the threaded build.
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  server: { headers },
  preview: { headers },
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@ffmpeg-bindings/ffmpeg", "@ffmpeg-bindings/wasm"] },
});
