# Changelog

All notable changes to Muxen.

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
