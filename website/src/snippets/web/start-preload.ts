import { configure, preload } from "@muxen/web";
// ---cut---
// Serving the modules yourself (a CDN, a public folder): copy node_modules/@muxen/web/wasm/* there.
configure({ wasmBase: "/vendor/ffmpeg-bindings/" });

// Compile the module while the user is still picking a file.
void preload();
