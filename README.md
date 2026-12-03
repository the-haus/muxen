<div align="center">

# Muxen

**One FFmpeg API for web, React Native and Node.**

Muxen gives JavaScript and TypeScript one typed API over FFmpeg.

Probe, transcode, trim, join, thumbnails, waveforms and raw frames and samples,
in-process and multi-threaded, with the device's hardware encoders where it
has them. No `ffmpeg` binary, no command lines, no temp files.

[![CI](https://github.com/the-haus/muxen/actions/workflows/ci.yml/badge.svg)](https://github.com/the-haus/muxen/actions/workflows/ci.yml) · [muxen.dev](https://muxen.dev)

<sub>FFmpeg 9.1 · C++ core · Node-API · WebAssembly (threads + SIMD) · Nitro Modules (iOS, Android) · LGPL</sub>

</div>

---

```ts
import { probe, transcode, thumbnail, waveform } from "@muxen/media";

const info = await probe(input);                 // a path, URL, File/Blob, bytes or stream
console.log(info.duration, info.video?.width, info.video?.rotation);

const { data } = await transcode(input, {
  video: { codec: "h264", maxSize: 1280, quality: 70 },   // upright, scaled, hardware first
  audio: { codec: "aac" },
  onProgress: (p) => bar.value = p.ratio,
});

const poster = await thumbnail(input, { width: 640, format: "webp" });
const { peaks } = await waveform(input, { buckets: 200 });
```

The same code runs everywhere. `@muxen/media` picks the engine:

| Where | Engine | Package |
| --- | --- | --- |
| Node.js 20+ | native addon (Node-API), a thread per job, VideoToolbox on macOS | `@muxen/node` |
| Browsers, Web Workers | WebAssembly in Web Workers: threads + SIMD on cross-origin isolated pages, single-threaded elsewhere | `@muxen/web` |
| React Native (iOS 15.1+, Android API 24+) | C++ through JSI (Nitro), VideoToolbox / MediaCodec | `@muxen/react-native` |

## Why

- **Typed, not stringly.** Options are objects with documentation on every
  field; results are objects. No argument order to get wrong, no stderr to parse.
- **Sensible by default.** Video comes out upright (rotation applied), sized
  by `maxSize`/`fit`, at a quality that suits the codec; MP4s get their index
  up front; streams are copied when nothing changes; several inputs are joined
  gaplessly, with silence where one has no audio.
- **Fast.** One process, no spawning: a probe takes ~2 ms in Node.js (the CLI
  ~33 ms). Decoding, filtering and encoding overlap on separate threads.
  Inputs are read as needed: a 4 GB `File` in a browser costs a few megabytes.
- **Safe with untrusted media.** Hostile and broken files fail with a typed
  error (`InvalidInputError`, `NoStreamError`, …), never a crash; `limits` cap
  duration, pixels and output size; everything takes an `AbortSignal`.
- **Tested the same way everywhere.** One conformance suite
  ([`conformance/suite.ts`](conformance/suite.ts), 71 tests over 43 media
  fixtures) runs against every engine: Node.js; WebAssembly under Node and in
  Chromium, Firefox and WebKit, threaded and not; React Native on the iOS
  simulator and an Android emulator.

## Install

```bash
npm install @muxen/media @muxen/node            # Node.js
npm install @muxen/media @muxen/web            # browsers
npm install @muxen/media @muxen/react-native react-native-nitro-modules   # React Native
```

Or depend on the engine package directly; they all export the same API. The
WebAssembly modules are ~4.9 MB gzipped each. Built and passing the conformance suite: Node.js on macOS (arm64, x64) and Linux
(x64 and arm64, glibc 2.35+ and musl); WebAssembly; React Native on iOS and
Android. Windows isn't built yet.

## What it does

| | |
| --- | --- |
| `probe(input)` | container, duration, every stream: codec, size, rotation, display size, frame rate, HDR, bit depth, languages, tags, chapters |
| `transcode(input, options)` | to MP4, MOV, WebM, MKV, MP3, M4A, Ogg/Opus, WAV, FLAC, GIF, …: scale (`maxSize`, `width`/`height`, `fit`), trim (`start`/`end`, frame-exact), frame rate, quality or bitrate, hardware or software, metadata keep/strip/set, limits, progress |
| `concat(inputs, options)` | join different files (sizes, codecs, rates) into one |
| `transcode({ inputs, graph, map })` | several inputs through one FFmpeg filter graph: overlays, mixes, cross-fades, speed, LUTs, still pictures looped into video ([below](#filter-graphs)) |
| `remux`, `trim`, `extractAudio` | the common jobs, named |
| `thumbnail(input, options)` / `thumbnails` | JPEG, PNG or WebP at a time (or a representative frame), several at once from one opening of the input |
| `waveform(input, { buckets })` | peaks and RMS per bucket, for drawing |
| `frames(input, options)` | async iterator of decoded frames (RGBA, RGB, gray, YUV), at a rate, scaled |
| `samples(input, options)` | async iterator of PCM (`Float32Array` or `Int16Array`), resampled, in chunks |
| `capabilities()`, `canEncode`, `canDecode` | what this build and device can do |

Inputs: a path, `file:`/`http(s):` URL (read by range), `Uint8Array`/`ArrayBuffer`,
`Blob`/`File`, a `ReadableStream` or async iterable, or a random-access source.
Outputs: memory (`result.data`), a path, a writable stream or callback (MP4 is
then fragmented), or a browser `FileSystemFileHandle`.

## Filter graphs

Pass one object to `transcode` to run several inputs through one FFmpeg
filter graph, in `-filter_complex` syntax:

```ts
const result = await transcode({
  inputs: [
    { input: clip, start: 2, end: 8 },                 // [0:v] [0:a], trimmed, upright
    { input: logo, loop: true, duration: 6, fps: 30 }, // a PNG repeated as video: [1:v]
    music,                                             // [2:a]
  ],
  graph:
    "[0:v]lut3d=file={looks/neon.cube}[g];" +
    "[g][1:v]overlay=W-w-24:24:enable='between(t,1,4)'[v];" +
    "[2:a]volume=0.3[m];[0:a][m]amix=inputs=2:duration=first[a]",
  map: { video: "[v]", audio: "[a]" },      // or an input's stream: "[0:a]"; false for none
  files: { "looks/neon.cube": cubeBytes },  // bytes, a Blob or a path: {looks/neon.cube} in the graph
  duration: 6,                              // cut here; progress is measured against it
  video: { codec: "h264", maxSize: 1280 },
  audio: { codec: "aac" },
  onProgress: (p) => (bar.value = p.ratio),
});
```

- Inputs are numbered from 0; every graph input needs a label: `[N:v]`,
  `[N:a]`, `[N:v:K]` (the K-th video stream) or `[N:K]` (stream K). Each
  stream arrives upright, with square pixels, deinterlaced, SDR, starting at 0
  after its input's `start`.
- `loop` (with `duration`) repeats an input: a still picture at `fps`
  (default 30), a clip from `start` again. Without `loop` a picture is one
  frame, which `zoompan=d=…` turns into many.
- `files` are written to a private temporary directory for the job (on the
  web, to the module's memory) and removed after: the same graph string works
  in Node.js, browsers and React Native.
- `video` and `audio` encode the mapped outputs as for one input (size,
  `fit`, `fps`, codec, quality…); streams can't be copied, and subtitles and
  chapters aren't written. Without `duration`, progress is estimated from how
  far the inputs are read.
- The `standard` build has the filters editors use (`overlay`, `amix`,
  `concat`, `xfade`, `acrossfade`, `zoompan`, `lut3d`, `curves`, `blend`,
  `colorchannelmixer`, `colorbalance`, `vignette`, `noise`, `unsharp`,
  `rotate`, `tpad`, `atempo`…); `capabilities().filters` lists them. `eq` is
  GPL-only: use `hue`, `curves`, `colorlevels` or `lutrgb` in LGPL builds.

## Performance

Node.js addon against the `ffmpeg`/`ffprobe` CLI (Homebrew FFmpeg 9.1, spawned per
job, as wrappers like fluent-ffmpeg do), M-series Mac, median of 9
([`bench/node.mjs`](bench/node.mjs)):

| job | Muxen | ffmpeg CLI | |
| --- | ---: | ---: | ---: |
| probe (mp4) | 2.4 ms | 32.5 ms | 13.5× |
| thumbnail (JPEG, 320 px) | 16.7 ms | 54.5 ms | 3.3× |
| remux MP4 (copy) | 2.9 ms | 34.2 ms | 11.8× |
| 5 s 720p → 360p H.264 (VideoToolbox) | 181 ms | 302 ms | 1.7× |
| 5 s 720p → 360p VP9 (libvpx, realtime) | 164 ms | 225 ms | 1.4× |
| 30 s 1080p → 720p H.264 (VideoToolbox) | 1410 ms | 1542 ms | 1.1× |
| 30 s 1080p → 720p VP9 (libvpx, realtime) | 2400 ms | 2619 ms | 1.1× |
| WAV → Opus | 37.5 ms | 83.3 ms | 2.2× |
| waveform (1000 buckets) | 2.3 ms | 32.9 ms | 14.5× |

Short jobs win by not starting a process; long encodes run at the same
codec speed, a little ahead because decoding and encoding overlap.

### In the browser, against ffmpeg.wasm

The WebAssembly engine against [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm)
0.12.10 (FFmpeg 5.1), same 5 s 720p clip, same page, Chromium on an M-series Mac,
median of 5 ([`bench/web`](bench/web)). ffmpeg.wasm's threaded core gets explicit
`-threads`, without which its video encodes never finish; its file-system copy in and
out is counted, as an app has to do it.

| job | threads: Muxen | ffmpeg.wasm | single thread: Muxen | ffmpeg.wasm |
| --- | ---: | ---: | ---: | ---: |
| load (compile + start) | 61 ms | 187 ms | 47 ms | 86 ms |
| thumbnail 320 px JPEG | 32 ms | 64 ms | 111 ms | 274 ms |
| remux to MP4 | 7 ms | 8 ms | 6 ms | 7 ms |
| → 360p H.264 + AAC (fastest)² | 239 ms | 313 ms | 880 ms | 1225 ms |
| → 360p VP9 + Opus (realtime) | 482 ms | crashes¹ | 1699 ms | crashes¹ |
| audio → Opus | 25 ms | 36 ms | 25 ms | 35 ms |

¹ `RuntimeError: memory access out of bounds` inside ffmpeg.wasm, with or without `-row-mt`.
² Each library's software H.264 encoder: OpenH264 here (LGPL build), x264 `ultrafast` in ffmpeg.wasm (GPL).

ffmpeg.wasm needs the whole input copied into its in-memory file system first;
here a `File` is read in slices as FFmpeg asks for them.

## Documentation

- [In the browser](docs/browser.md): threads and cross-origin isolation, how files are read, OPFS output, serving the `.wasm`
- [React Native](packages/react-native/README.md)
- [Licensing](docs/licensing.md): LGPL, the codec libraries, patents
- [Building from source](docs/building.md): targets, profiles, a GPL build
- API reference: the types in [`packages/shared/src/types.ts`](packages/shared/src/types.ts), documented field by field

## Trademarks

Muxen is an independent open-source project and is not affiliated with, endorsed by, or sponsored by the FFmpeg project or Mux, Inc. FFmpeg is a trademark of Fabrice Bellard.

## License

LGPL-2.1-or-later, as the FFmpeg it contains. See [docs/licensing.md](docs/licensing.md).
