# Migrating from ffmpeg-bindings to Muxen

`ffmpeg-bindings` is now **Muxen**: one FFmpeg API for web, React Native and Node.
Documentation lives at [muxen.dev](https://muxen.dev), the code at
[github.com/muxen-dev/muxen](https://github.com/muxen-dev/muxen).

The API is unchanged: every function, option, result and error class keeps its
name and behaviour. What changes is where you import it from, a few artifact
names and the React Native module's native name.

## 1. Packages

| Before | After |
| --- | --- |
| `@ffmpeg-bindings/ffmpeg` | `muxen` |
| `@ffmpeg-bindings/node` | `@muxen/node` |
| `@ffmpeg-bindings/wasm` | `@muxen/web` |
| `@ffmpeg-bindings/react-native` | `@muxen/react-native` |
| `@ffmpeg-bindings/shared` | `@muxen/core` |
| `@ffmpeg-bindings/node-<os>-<arch>[-musl]` | `@muxen/node-<os>-<arch>[-musl]` (installed for you) |

```bash
# Node.js
npm uninstall @ffmpeg-bindings/ffmpeg @ffmpeg-bindings/node
npm install muxen @muxen/node

# Browsers
npm uninstall @ffmpeg-bindings/ffmpeg @ffmpeg-bindings/wasm
npm install muxen @muxen/web

# React Native
npm uninstall @ffmpeg-bindings/ffmpeg @ffmpeg-bindings/react-native
npm install muxen @muxen/react-native react-native-nitro-modules
```

Then update the imports:

```ts
// Before
import { probe, transcode } from "@ffmpeg-bindings/ffmpeg";
import { configure } from "@ffmpeg-bindings/wasm";
import type { TranscodeOptions } from "@ffmpeg-bindings/shared";

// After
import { probe, transcode } from "muxen";
import { configure } from "@muxen/web";
import type { TranscodeOptions } from "@muxen/core";
```

A search and replace does it:

| Find | Replace |
| --- | --- |
| `@ffmpeg-bindings/ffmpeg` | `muxen` |
| `@ffmpeg-bindings/wasm` | `@muxen/web` |
| `@ffmpeg-bindings/shared` | `@muxen/core` |
| `@ffmpeg-bindings/` | `@muxen/` |

## 2. APIs

No public function, type or error class contained the old name, so none was
renamed and no deprecated aliases are needed. `FFmpegError` and its subclasses
(`InvalidInputError`, `AbortError`, …), `ffmpegVersion()` and
`capabilities().ffmpeg` keep their names: they describe FFmpeg itself.

## 3. Environment variables

| Before | After |
| --- | --- |
| `FFMPEG_BINDINGS_ADDON` | `MUXEN_ADDON` |

`FFMPEG_BINDINGS_ADDON` still works for now and prints a `DeprecationWarning`
(code `MUXEN_DEP_ADDON_ENV`). It will be removed in a later major version.

## 4. Files and names you may refer to

| What | Before | After |
| --- | --- | --- |
| Node.js addon | `ffb_node.node` | `muxen.node` |
| WebAssembly modules | `ffb-mt.mjs`, `ffb-mt.wasm`, `ffb-st.mjs`, `ffb-st.wasm` | `muxen-mt.*`, `muxen-st.*` |
| Web Worker name (devtools) | `ffmpeg-bindings` | `muxen` |
| Prefix of the log lines Muxen adds to FFmpeg's | `ffb:` | `[muxen]` |

If you serve the WebAssembly modules yourself (`configure({ wasmBase })`, for
example from a CDN or a public folder), copy the new `muxen-*` files from
`node_modules/@muxen/web/wasm/` and remove the old `ffb-*` ones. If you filter
`onLog` lines by prefix, match `[muxen]`.

## 5. React Native: rebuild the native app

The native module was renamed, so the app must be rebuilt; a JavaScript reload
isn't enough.

| | Before | After |
| --- | --- | --- |
| CocoaPods pod | `FFmpegBindings` | `Muxen` |
| Android library | `libFFmpegBindings.so` | `libMuxen.so` |
| Android package | `com.margelo.nitro.ffmpegbindings` | `com.margelo.nitro.muxen` |
| ReactPackage | `FFmpegBindingsPackage` | `MuxenPackage` |
| Nitro hybrid object | `"FFmpeg"` | `"Muxen"` |
| Gradle properties | `FFmpegBindings_minSdkVersion`, … | `Muxen_minSdkVersion`, … |

Autolinking picks up the new names. After switching packages:

```bash
# Expo (prebuild)
npx expo prebuild --clean

# Bare React Native
cd ios && pod install && cd ..
cd android && ./gradlew clean && cd ..
```

Then rebuild (`npx expo run:ios` / `run:android`, or from Xcode and Android
Studio). If you set `FFmpegBindings_*` properties in `android/gradle.properties`,
rename them to `Muxen_*`. Code that called
`NitroModules.createHybridObject("FFmpeg")` directly (rather than through the
package) must use `"Muxen"`.

## 6. Nothing else

- Behaviour, defaults, results and errors are the same.
- Licence: still LGPL-2.1-or-later. The packages now ship the licence text.
- The old `@ffmpeg-bindings/*` packages are deprecated on npm and point here.
