import { configure } from "@muxen/web";
// ---cut---
// The modules (muxen-mt.mjs, muxen-st.mjs and their .wasm) from a CDN or a public folder.
configure({ wasmBase: "https://cdn.example.com/muxen/0.1.0/" });

// A bundler that doesn't follow new URL("./worker.js", import.meta.url): name the worker.
configure({
  wasmBase: "/ffmpeg/",
  worker: () => new Worker("/ffmpeg/worker.js", { type: "module" }),
});
