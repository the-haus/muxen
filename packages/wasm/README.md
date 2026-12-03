# @ffmpeg-bindings/wasm

FFmpeg 9.1 compiled to WebAssembly, for browsers: probe, transcode, trim,
concat, thumbnails, waveforms and frame/sample readers, in Web Workers.
Multi-threaded (and SIMD) on cross-origin isolated pages, single-threaded
everywhere else, the same API either way.

```ts
import { probe, transcode } from "@ffmpeg-bindings/wasm";

const file = input.files[0];       // read in slices as needed, never copied whole
const info = await probe(file);
const { data } = await transcode(file, { video: { codec: "h264", maxSize: 1280 } });
```

Works with bundlers that follow `new URL(…, import.meta.url)` (Vite, webpack 5,
Parcel); or serve `wasm/*` yourself and call `configure({ wasmBase })`. Tested in
Chromium, Firefox and WebKit. See [In the browser](../../docs/browser.md) for
cross-origin isolation, OPFS output and limits.
