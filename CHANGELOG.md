# Changelog

All notable changes to Muxen.

## 0.3.2 (2026-12-05)

- React Native (iOS): `MuxenCore` no longer exports FFmpeg's or its codec
  libraries' symbols. The slice was a plain merge of static libraries, so an
  app that also links one of those libraries got ours in its place: with
  SDWebImageAVIFCoder (expo-image) the app's libavif called our dav1d 1.5.5
  with structs sized for its own libdav1d 1.2.0, and every AVIF decode could
  abort the app (`__stack_chk_fail` in `dav1dCodecGetNextImage`). Each slice
  is now pre-linked into one object whose only exports are the core's
  (`ffb::`), and the build fails if anything else is left public. Android
  already linked its library with `--exclude-libs,ALL`.

## 0.3.1 (2026-12-04)

- React Native (Android): the library no longer warns at build time that
  `initialize` is deprecated; it registers its HybridObjects with
  `registerAllNatives()` inside `facebook::jni::initialize`, as nitrogen 0.37
  asks.

## 0.3.0 (2026-12-04)

- Web: H.264 through WebCodecs. With `video: { hardware: "prefer" }` (or
  `"require"`), `@muxen/web` encodes H.264 into MP4/MOV/Matroska with the
  browser's `VideoEncoder` (hardware where there is one): the frames come out
  of the WebAssembly decoders and filter graphs, the packets go back into the
  WebAssembly muxer (faststart, audio, metadata as before). Same timestamps,
  frame count and keyframe interval as the WebAssembly encoder, BT.709 colour
  tags; an encoder that reorders frames (B-frames, as Firefox's can) gets
  decode timestamps from the core. `"prefer"` falls back to the WebAssembly encoder where
  WebCodecs is missing or can't encode the size; `result.video.encoder` is
  `"webcodecs"` when it did the work. Threaded and single-threaded builds,
  from a page or a Worker; frames wait on `encodeQueueSize`, an `AbortSignal`
  stops the encoder. `configure({ webCodecs: false })` turns it off. In
  headless Chromium (software encoder) the reference edit plan (1080×1920,
  8.8 s) takes 19.3 s threaded and 54.1 s single-threaded, against 17.5 s and
  51.0 s with the WebAssembly encoder (18.9 s and 53.9 s on 0.2.0): the filter
  graph dominates.
- `hardware: "require"` now fails with `UnsupportedError` when no hardware
  encoder can be had, as documented, instead of falling back to software for
  codecs the hardware table lists.
- Web: once the WebAssembly heap grew past 2 GB (many concurrent jobs), reads
  from bytes, Blobs and URLs failed with `IoError` ("can't open the input")
  and results could be read from the wrong place: pointers reached JavaScript
  as negative numbers. This was the abort storm test's rare failure.
- Core: transcodes run step by step (`ffb::openTranscode`, a
  `TranscodeSession`), so an engine can encode the video outside the core.

- Hardware video decoding: `decode: { hardware: "prefer" | "require" | "off" }`
  on `transcode()` (single input and filter graphs) and `frames()`, default
  `"prefer"`. VideoToolbox on iOS and macOS (FFmpeg's hwaccel; frames copied to
  NV12/P010 for the filters), MediaCodec on Android, for 8- and 10-bit 4:2:0
  video. A platform decoder that fails, at the start or mid-stream, gives way
  to software from the last keyframe with the frames already delivered
  dropped: same frames, same timestamps. `result.decoders` and
  `framesInfo.decoder` say what decoded each stream; `capabilities().hardwareDecoders`
  lists the codecs covered. A platform decoder that stalls (takes packets and
  gives no frames for 2 s, as the Android emulator's do) or ends the stream
  short is replaced the same way; FFmpeg's MediaCodec wrapper no longer waits
  forever for such a codec, and a decoder that stalled is skipped for streams
  like it for the rest of the process. Rebuild FFmpeg for Apple and Android targets.
- MediaCodec 10-bit output (P010) is read instead of failing the stream.
- Android: `content://` URIs (pickers, MediaStore, the Storage Access
  Framework) are read through the ContentResolver's file descriptor, with no
  copy, seekable when the provider gives a file. They used to be rejected.
- Progress has `stage` (`"decode"`, `"graph"`, `"encode"`, `"mux"`, only
  forward, each change reported at once) and `etaMs`. `ratio` never goes down
  and is 1 only in the last report.

## 0.2.0 (2026-12-03)

- The main package is `@muxen/media` (npm refused the unscoped name `muxen`,
  so 0.1.0 shipped without it). It picks the engine for the platform, as before.
- `transcode({ inputs, graph, map, files, duration })`: several inputs through
  one FFmpeg filter graph (`-filter_complex`) into one output: overlays,
  mixes, concat of trimmed and filtered segments, speed changes, cross-fades,
  LUTs. Each input can be trimmed (`start`/`end`/`duration`) and looped
  (`loop` + `duration`: a still picture becomes video at `fps`). The graph's
  outputs, or an input's streams, are chosen with `map`; `video`/`audio`
  encode them as for a single input. Progress is measured against `duration`
  when given, else estimated from how far the inputs are read.
- `files`: files a graph's filters read (a `lut3d` `.cube`…) passed as bytes,
  a `Blob` or a path and named `{name}` in the graph, so one graph string works
  on every engine. Each job writes them to a private temporary directory (on
  the web, the module's memory file system) and removes them after.
- `thumbnails()` opens the input once: one demuxer and decoder, times taken in
  order of time, decoding on instead of seeking when the next time is near.
  1.4–3× faster than one `thumbnail()` per time in Node.js, 1.5–4.3× in WebAssembly.
- `frames()` and `samples()` readers have `seek(time)`: the next frame is the
  first at or after `time`, forward, back, or after the end (scrubbing). The
  input is opened again there, so it works on every engine but not on one-shot
  streams.
- The `standard` profile adds the `colorbalance`, `colorlevels`,
  `colortemperature`, `vibrance` and `mix` filters (rebuild FFmpeg:
  `node build/build.mjs <target> --only ffmpeg --clean`). `eq` stays out: it
  is GPL-only.
- Filter graphs no longer warn "Changing video frame properties on the fly"
  for every input whose decoder tags a chroma location.

## 0.1.0 (2026-12-03)

First release of Muxen: one FFmpeg API for web, React Native and Node.

- `@muxen/media`: picks the engine for the platform it's bundled for.
- `@muxen/node`: Node.js, through a prebuilt Node-API addon
  (`@muxen/node-<os>-<arch>[-musl]`) for macOS arm64 and x64, and Linux x64
  and arm64 on glibc 2.35+ and musl. Windows isn't built yet.
- `@muxen/web`: browsers, through WebAssembly in Web Workers, threaded on
  cross-origin isolated pages.
- `@muxen/react-native`: iOS and Android, through a Nitro module.
- `@muxen/core`: the shared TypeScript API, types and errors.

Licensed LGPL-2.1-or-later, like the FFmpeg it contains.
