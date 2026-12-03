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
