import { configure } from "@ffmpeg-bindings/wasm";
// ---cut---
// The modules (ffb-mt.mjs, ffb-st.mjs and their .wasm) from a CDN or a public folder.
configure({ wasmBase: "https://cdn.example.com/ffmpeg-bindings/0.1.0/" });

// A bundler that doesn't follow new URL("./worker.js", import.meta.url): name the worker.
configure({
  wasmBase: "/ffmpeg/",
  worker: () => new Worker("/ffmpeg/worker.js", { type: "module" }),
});
