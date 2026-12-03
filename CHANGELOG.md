# Changelog

All notable changes to Muxen. Muxen was called `ffmpeg-bindings` before the
release that renamed it.

## Unreleased

### Renamed to Muxen

`ffmpeg-bindings` is now **Muxen**: one FFmpeg API for web, React Native and
Node. See [MIGRATION.md](MIGRATION.md) for the steps.

- Packages: `@ffmpeg-bindings/ffmpeg` → `muxen`; `@ffmpeg-bindings/wasm` →
  `@muxen/web`; `@ffmpeg-bindings/shared` → `@muxen/core`;
  `@ffmpeg-bindings/{node,react-native}` → `@muxen/{node,react-native}`.
- React Native: the native module is `Muxen` (pod, `libMuxen.so`,
  `com.margelo.nitro.muxen`). Rebuild the app after upgrading.
- `MUXEN_ADDON` replaces `FFMPEG_BINDINGS_ADDON`, which still works with a
  deprecation warning.
- Artifacts: `muxen.node`; `muxen-mt` / `muxen-st` WebAssembly modules; the
  log lines Muxen adds start with `[muxen]`.
- Docs at [muxen.dev](https://muxen.dev); code at
  [github.com/muxen-dev/muxen](https://github.com/muxen-dev/muxen).
- Every package now ships the LGPL-2.1 licence text.

The API itself is unchanged.
