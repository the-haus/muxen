// Small, idempotent source fixes to vendored libraries, applied before a build.
//
// Each patch replaces an exact string and records nothing: running it twice
// is a no-op because the replacement no longer matches. A patch whose anchor
// is gone (the library moved on) fails loudly, so an upgrade can't silently
// drop a fix.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./targets.mjs";

const PATCHES = [
  {
    lib: "openh264",
    file: "meson.build",
    why: "openh264's meson knows no emscripten system; build it as plain C/C++ with no assembly.",
    find: "elif system == 'windows'\n  if cpu_family == 'x86'",
    replace: "elif system == 'emscripten'\n  asm_format = 'none'\nelif system == 'windows'\n  if cpu_family == 'x86'",
    done: "elif system == 'emscripten'",
  },
  ...["codec/common", "codec/decoder", "codec/encoder", "codec/processing"].map((dir) => ({
    lib: "openh264",
    file: `${dir}/meson.build`,
    why: "No SIMD sources for wasm32: take the plain C++ path riscv64 takes.",
    find: "elif cpu_family == 'riscv64'",
    replace: "elif cpu_family in ['riscv64', 'wasm32']",
    done: "elif cpu_family in ['riscv64', 'wasm32']",
  })),
  {
    lib: "openh264",
    file: "meson.build",
    why: "The single-threaded wasm build must not link pthreads (meson's threads dependency adds -pthread on emscripten).",
    find: "deps = [dependency('threads')]",
    replace: "deps = meson.get_external_property('ffb_threads', true) ? [dependency('threads')] : []",
    done: "meson.get_external_property('ffb_threads', true)",
  },
  {
    lib: "dav1d",
    file: "meson.build",
    why: "As for openh264: no -pthread in the single-threaded wasm build. dav1d with one thread never starts one.",
    find: "    thread_dependency = dependency('threads')",
    replace: "    thread_dependency = meson.get_external_property('ffb_threads', true) ? dependency('threads') : declare_dependency()",
    done: "meson.get_external_property('ffb_threads', true)",
  },
  {
    lib: "openh264",
    file: "codec/meson.build",
    why: "Its console tools need sem_timedwait, which single-threaded emscripten lacks; only the library is wanted.",
    find: "if not ['android', 'ios'].contains(system)",
    replace: "if not ['android', 'ios', 'emscripten'].contains(system)",
    done: "'emscripten'].contains(system)",
  },
  {
    lib: "ffmpeg",
    file: "libswscale/cms.c",
    why: "Tone mapping (HDR to SDR) builds its lookup table on slice threads and fails with ENOSYS where there are none (single-threaded wasm); the rest of swscale falls back to one thread, so do the same here.",
    find: `    ret = avpriv_slicethread_create2(&slicethread, &ctx, generate_slice, NULL, 0);
    if (ret < 0)
        return ret;`,
    replace: `    ret = avpriv_slicethread_create2(&slicethread, &ctx, generate_slice, NULL, 0);
    if (ret == AVERROR(ENOSYS)) {
        /* No threads in this build: one slice, on this thread. */
        ctx.slice_size = ctx.size_input;
        generate_slice(&ctx, 0, 0, 1, 1);
        return 0;
    }
    if (ret < 0)
        return ret;`,
    done: "/* No threads in this build: one slice, on this thread. */",
  },
  {
    lib: "ffmpeg",
    file: "libavcodec/mediacodecdec_common.c",
    why: "MediaCodec decodes 10-bit video (HDR from phones) to P010 buffers; FFmpeg knows no such colour format and fails the stream. Map it to P010LE.",
    find: "    COLOR_FormatYUV420SemiPlanar                          = 0x15,\n",
    replace: "    COLOR_FormatYUV420SemiPlanar                          = 0x15,\n    COLOR_FormatYUVP010                                   = 0x36, /* muxen: 10-bit semi-planar */\n",
    done: "COLOR_FormatYUVP010                                   = 0x36,",
  },
  {
    lib: "ffmpeg",
    file: "libavcodec/mediacodecdec_common.c",
    why: "As above: the table entry.",
    find: "    { COLOR_FormatYUV420SemiPlanar,                          AV_PIX_FMT_NV12    },\n",
    replace: "    { COLOR_FormatYUV420SemiPlanar,                          AV_PIX_FMT_NV12    },\n    { COLOR_FormatYUVP010,                                   AV_PIX_FMT_P010LE  },\n",
    done: "{ COLOR_FormatYUVP010,",
  },
  {
    lib: "ffmpeg",
    file: "libavcodec/mediacodecdec_common.c",
    why: "As above: P010 is copied like NV12, two bytes a sample.",
    find: "    case COLOR_FormatYUV420SemiPlanar:\n    case COLOR_QCOM_FormatYUV420SemiPlanar:\n",
    replace: "    case COLOR_FormatYUV420SemiPlanar:\n    case COLOR_FormatYUVP010:\n    case COLOR_QCOM_FormatYUV420SemiPlanar:\n",
    done: "    case COLOR_FormatYUVP010:\n",
  },
  {
    lib: "ffmpeg",
    file: "libavcodec/mediacodecdec.c",
    why: "A codec that neither frees an input buffer nor gives a frame (the Android emulator's goldfish decoders, a broken device codec) made receive_frame spin forever, past every cancel. Give up after 500 ms with EAGAIN: the caller decides (Muxen falls back to software).",
    find: `                if (ff_AMediaCodec_infoTryAgainLater(s->ctx->codec, index) &&
                    ret == AVERROR(EAGAIN))
                    continue;`,
    replace: `                if (ff_AMediaCodec_infoTryAgainLater(s->ctx->codec, index) &&
                    ret == AVERROR(EAGAIN)) {
                    /* muxen: not forever */
                    if (!stuck_since)
                        stuck_since = av_gettime_relative();
                    else if (av_gettime_relative() - stuck_since > 500000)
                        return AVERROR(EAGAIN);
                    continue;
                }`,
    done: "/* muxen: not forever */",
  },
  {
    lib: "ffmpeg",
    file: "libavcodec/mediacodecdec.c",
    why: "As above: the clock and the variable.",
    find: `static int mediacodec_receive_frame(AVCodecContext *avctx, AVFrame *frame)
{
    MediaCodecContext *s = avctx->priv_data;
    int ret;
    ssize_t index;
`,
    replace: `static int mediacodec_receive_frame(AVCodecContext *avctx, AVFrame *frame)
{
    MediaCodecContext *s = avctx->priv_data;
    int ret;
    ssize_t index;
    int64_t stuck_since = 0; /* muxen */
`,
    done: "int64_t stuck_since = 0; /* muxen */",
  },
  {
    lib: "ffmpeg",
    file: "libavcodec/mediacodecdec.c",
    why: "As above: av_gettime_relative().",
    find: '#include "libavutil/pixfmt.h"\n',
    replace: '#include "libavutil/pixfmt.h"\n#include "libavutil/time.h" /* muxen */\n',
    done: '#include "libavutil/time.h" /* muxen */',
  },
  {
    lib: "ffmpeg",
    file: "libavcodec/mediacodec_sw_buffer.c",
    why: "As above: crop and row widths in bytes for two-byte samples (P010).",
    find: `            src += s->slice_height * s->stride;
            src += s->crop_top * s->stride;
            src += s->crop_left;
        }

        if (frame->linesize[i] == s->stride) {
            memcpy(frame->data[i], src, height * s->stride);
        } else {
            int j, width;
            uint8_t *dst = frame->data[i];

            if (i == 0) {
                width = avctx->width;
            } else if (i == 1) {
                width = FFMIN(frame->linesize[i], FFALIGN(avctx->width, 2));
            }`,
    replace: `            src += s->slice_height * s->stride;
            src += s->crop_top * s->stride;
            src += s->crop_left;
        }
        if (frame->format == AV_PIX_FMT_P010LE) /* muxen: two bytes a sample */
            src += s->crop_left;

        if (frame->linesize[i] == s->stride) {
            memcpy(frame->data[i], src, height * s->stride);
        } else {
            int j, width;
            int bps = frame->format == AV_PIX_FMT_P010LE ? 2 : 1;
            uint8_t *dst = frame->data[i];

            if (i == 0) {
                width = avctx->width * bps;
            } else if (i == 1) {
                width = FFMIN(frame->linesize[i], FFALIGN(avctx->width, 2) * bps);
            }`,
    done: "/* muxen: two bytes a sample */",
  },
];

export function applyPatches(lib) {
  for (const p of PATCHES.filter((x) => x.lib === lib)) {
    const path = join(ROOT, "vendor", p.lib, p.file);
    const src = readFileSync(path, "utf8");
    if (src.includes(p.done)) continue;
    if (!src.includes(p.find)) throw new Error(`Patch anchor missing in ${p.lib}/${p.file}: ${p.why}`);
    writeFileSync(path, src.replace(p.find, p.replace));
  }
}
