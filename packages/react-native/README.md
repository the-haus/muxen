# @ffmpeg-bindings/react-native

FFmpeg for React Native on iOS and Android: probe, transcode, trim, concat,
thumbnails, waveforms, and frame and sample readers. It has the same typed API
as `@ffmpeg-bindings/node` and `@ffmpeg-bindings/wasm`.

- **Native threads.** Every job runs on its own C++ thread; the JS thread only starts it and receives the result. It is built as a [Nitro module](https://nitro.margelo.com), so calls go straight to C++ through JSI, without the bridge.
- **Hardware encoders.** H.264 and HEVC go through VideoToolbox on iOS and MediaCodec on Android. When the hardware can't, it falls back to software (OpenH264, libvpx, libopus, LAME).
- **One C++ core** shared with Node.js and the browser, so results are the same on every platform.

## Install

```sh
npm install @ffmpeg-bindings/react-native react-native-nitro-modules
cd ios && pod install
```

**Expo:** works with a development build (`npx expo prebuild`, or EAS Build). It needs no config plugin and doesn't run in Expo Go.

Requirements:

| | Minimum |
|---|---|
| iOS | 15.1 |
| Android | API 24 |
| React Native | 0.78 (new architecture) |

## Use

```ts
import { File, Paths } from "expo-file-system";
import { probe, transcode, thumbnail, waveform } from "@ffmpeg-bindings/react-native";

// Inputs: file:// URIs, absolute paths, http(s) URLs, or bytes (Uint8Array / ArrayBuffer).
const info = await probe(videoUri);
console.log(info.duration, info.video?.width, info.video?.rotation);

// Write a file: pass a path or file:// URI as output.
const out = new File(Paths.cache, "upload.mp4").uri;
await transcode(videoUri, {
  output: out,
  video: { codec: "h264", maxSize: 1280, quality: 70 },
  audio: { codec: "aac", bitrate: 128_000 },
  onProgress: (p) => setProgress(p.ratio),
});

// Or keep it in memory: the result's `data` is a Uint8Array.
const { data, width, height } = await thumbnail(videoUri, { at: 1, width: 480, format: "webp" });

const { peaks } = await waveform(audioUri, { buckets: 120 });
```

Cancel with an `AbortSignal`:

```ts
const ac = new AbortController();
const job = transcode(videoUri, { output: out, signal: ac.signal });
ac.abort(); // job rejects with AbortError; the native thread stops at its next frame
```

The complete option reference is in the main README and in the TypeScript types.

## Platform notes

- **`content://` URIs** (Android picker results) can't be opened by path. Copy the file to the cache directory first (`await new File(uri).copy(new File(Paths.cache, "pick.mp4"))`), or pass its bytes.
- **Large files:** pass a path, not bytes. Bytes are copied into native memory once; a path is read as FFmpeg needs it.
- **Output:** a path writes a file (MP4 gets `faststart`); no output keeps the result in memory. A stream or `{ write }` sink receives bytes while the job runs, as fragmented MP4 for MP4.
- **Hardware encoders** don't exist in the iOS simulator or the Android emulator. There you get software encoding, and `video.hardware` in the result says which one was used.

## Building from source

The package ships prebuilt static libraries. To build them yourself:

```sh
node build/build.mjs ios-arm64 && node build/build.mjs ios-sim-arm64 && node build/build.mjs ios-sim-x64
node build/build.mjs android-arm64 && node build/build.mjs android-arm && node build/build.mjs android-x64 && node build/build.mjs android-x86
cd packages/react-native
npm run codegen     # nitrogen: regenerate the native bindings from src/specs
npm run prebuilt    # → prebuilt/FFmpegBindingsCore.xcframework, prebuilt/android/<abi>/
```

## License

LGPL-2.1-or-later, like the FFmpeg build inside it. The default build contains no GPL components. Linking statically in an app has obligations under the LGPL; the main README explains them.
