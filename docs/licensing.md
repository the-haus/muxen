# Licensing

The packages ship FFmpeg built under the **LGPL 2.1 (or later)**, and so are
LGPL themselves. What that means for you, in short (not legal advice):

- **Using it in your app is fine**, closed source included. Node.js and the
  browser load FFmpeg as a separate, replaceable module (the `.node` file, the
  `.wasm` file), which is what the LGPL asks.
- **Changing FFmpeg or these bindings** and distributing that: publish your
  changes to them under the LGPL.
- **React Native** links FFmpeg statically into your app binary. To honour the
  LGPL, make it possible for a user to relink: offer your app's object files
  on request, or ask for an LGPL-compatible build of your own. This is what
  every app shipping FFmpeg statically does; the App Store does not prevent it.

## The codecs in the default build

| Library | Use | License |
| --- | --- | --- |
| FFmpeg 9.1 | everything | LGPL 2.1+ |
| openh264 | H.264 encoding where no hardware encoder exists | BSD 2-clause (Cisco) |
| libvpx | VP8 / VP9 | BSD 3-clause |
| dav1d | AV1 decoding | BSD 2-clause |
| libopus | Opus | BSD 3-clause |
| libwebp | WebP | BSD 3-clause |
| LAME | MP3 encoding | LGPL 2+ |

No GPL code is in the default build: no x264, no x265. On macOS, iOS and
Android the hardware encoders (VideoToolbox, MediaCodec) make H.264 and HEVC
without them.

**Patents**: H.264, HEVC and AAC are patent-encumbered in some countries.
Hardware encoders are licensed through the device; for software H.264,
openh264's source build does not carry Cisco's patent licence (only Cisco's
own binaries do). If that matters for your product, use the hardware
encoders, or VP9 / AV1 / Opus.

## A GPL build

`node build/build.mjs <target> --license gpl` adds `--enable-gpl`, which turns on
FFmpeg's GPL-only filters. Anything shipping that build is GPL.
