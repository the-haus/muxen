import { configure, preload } from "@ffmpeg-bindings/wasm";
// ---cut---
// Serving the modules yourself (a CDN, a public folder): copy node_modules/@ffmpeg-bindings/wasm/wasm/* there.
configure({ wasmBase: "/vendor/ffmpeg-bindings/" });

// Compile the module while the user is still picking a file.
void preload();
