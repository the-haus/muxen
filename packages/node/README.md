# @ffmpeg-bindings/node

FFmpeg 9.1 for Node.js as a native addon: probe, transcode, trim, concat,
thumbnails, waveforms and frame/sample readers, in-process. Every job runs on
its own thread (never the libuv pool); on macOS, H.264 and HEVC are encoded
with VideoToolbox. No `ffmpeg` binary needed.

```ts
import { probe, transcode, thumbnail } from "@ffmpeg-bindings/node";

const info = await probe("in.mov");
await transcode("in.mov", { output: "out.mp4", video: { codec: "h264", maxSize: 1280 } });
const { data } = await thumbnail("in.mov", { at: 1, width: 480, format: "webp" });
```

Inputs: paths, `file:`/`http(s):` URLs (read by range), bytes, `FileHandle`s,
Node streams and async iterables. Outputs: a path, memory, or a `Writable`
(with backpressure). Node.js 20+, ESM and CommonJS.

The binary comes from an optional dependency for your platform
(`@ffmpeg-bindings/node-<platform>-<arch>`); set `FFMPEG_BINDINGS_ADDON` to
use your own build. See the [main README](../../README.md) for the full API,
benchmarks and licensing.
