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
