# Changelog

All notable changes to Muxen.

## Unreleased

First release of Muxen: one FFmpeg API for web, React Native and Node.

- `muxen`: picks the engine for the platform it's bundled for.
- `@muxen/node`: Node.js, through a prebuilt Node-API addon
  (`@muxen/node-<os>-<arch>[-musl]`).
- `@muxen/web`: browsers, through WebAssembly in Web Workers, threaded on
  cross-origin isolated pages.
- `@muxen/react-native`: iOS and Android, through a Nitro module.
- `@muxen/core`: the shared TypeScript API, types and errors.

Licensed LGPL-2.1-or-later, like the FFmpeg it contains.
