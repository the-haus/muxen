# Changelog

All notable changes to Muxen.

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
