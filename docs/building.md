# Building from source

Prebuilt packages cover the usual platforms. Build yourself to change the
codec set (a *profile*), to make a GPL build, or to work on the bindings.

## Once

```bash
node scripts/fetch-vendor.mjs        # FFmpeg and the codec libraries, at the pinned commits (build/sources.json)
corepack enable && pnpm install
```

Tools: CMake ≥ 3.20, Ninja and Meson (`python3 -m venv .tools/py && .tools/py/bin/pip install meson ninja`),
nasm (x86 targets), pkg-config. For WebAssembly, emsdk 7.0.1 in `.tools/emsdk`
(`git clone https://github.com/emscripten-core/emsdk .tools/emsdk && .tools/emsdk/emsdk install 7.0.1 && .tools/emsdk/emsdk activate 7.0.1`)
or wherever `$EMSDK` points; for
Android, the NDK in `~/Library/Android/sdk/ndk` or `$ANDROID_NDK_HOME`; for
Apple targets, Xcode.

## FFmpeg and the codecs, per target

```bash
node build/build.mjs <target> [--profile standard|min|full] [--license lgpl|gpl] [--clean] [--jobs N]
```

| Targets | |
| --- | --- |
| `macos-arm64` `macos-x64` | VideoToolbox, AudioToolbox |
| `ios-arm64` `ios-sim-arm64` `ios-sim-x64` | VideoToolbox |
| `android-arm64` `android-arm` `android-x64` `android-x86` | MediaCodec, API 24+ |
| `wasm-mt` `wasm-st` | threaded / single-threaded WebAssembly, SIMD128 |
| `linux-x64` `linux-arm64` `win-x64` | built on that platform |

Output goes to `.build/<target>/`: the codec libraries in `prefix/`, FFmpeg in
`ffmpeg-<profile>[-gpl]/`, with a `build.json` recording versions and flags
(it ends up in `capabilities().build`). Finished steps are cached; `--clean`
starts over.

### Profiles

`build/profiles/*.json` list the demuxers, muxers, decoders, encoders,
filters, parsers, bitstream filters and protocols to compile in. `standard`
is what the packages ship; `min` is a small audio-and-H.264 build; `full`
enables everything FFmpeg and the codec libraries offer.

## The bindings

```bash
cd packages/node && pnpm build:native && pnpm build && pnpm test     # Node.js addon
cd packages/wasm && pnpm build:native && pnpm build && pnpm test     # WebAssembly, both variants
```

The C++ core also builds a small CLI for poking at it:

```bash
cmake -S core -B .build/core-macos -G Ninja -DCMAKE_BUILD_TYPE=Release && ninja -C .build/core-macos
.build/core-macos/ffb probe fixtures/media/h264-aac.mp4
.build/core-macos/ffb transcode in.mov -o out.mp4 --opts '{"video":{"codec":"h264","maxSize":1280}}'
```

## Linux, in Docker

`scripts/linux-docker.sh [glibc|musl]` builds FFmpeg and the addon in a Node.js
container for this machine's architecture, runs the conformance suite there and
copies the addon into `packages/node/npm/linux-<arch>[-musl]/`.

## Tests

`conformance/suite.ts` is one suite every engine runs against the media in
`fixtures/media` (regenerate with `fixtures/generate.sh`, which needs an
`ffmpeg` CLI). The Node.js engine runs it with vitest; the WebAssembly engine
runs it under Node for both builds and in real browsers.
