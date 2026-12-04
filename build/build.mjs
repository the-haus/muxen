#!/usr/bin/env node
// Builds FFmpeg and its codec libraries as static libraries for one target.
//
//   node build/build.mjs <target> [--profile standard|min|full] [--license lgpl|gpl]
//                                 [--only deps|ffmpeg] [--clean] [--jobs N]
//
// Output: .build/<target>/prefix (codec libs, shared by every profile) and
// .build/<target>/ffmpeg-<profile>[-gpl] (FFmpeg's libs and headers). The
// bindings' CMake reads the latter through FFMPEG_ROOT.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, statSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { applyPatches } from "./patches.mjs";
import { ROOT, TOOLS, target as getTarget, emsdk } from "./targets.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    profile: { type: "string", default: "standard" },
    license: { type: "string", default: "lgpl" },
    only: { type: "string" },
    clean: { type: "boolean", default: false },
    jobs: { type: "string", default: String(cpus().length) },
    verbose: { type: "boolean", short: "v", default: false },
  },
});

const [targetName] = positionals;
if (!targetName) {
  console.error("usage: node build/build.mjs <target> [--profile standard|min|full] [--license lgpl|gpl]");
  process.exit(2);
}
const T = getTarget(targetName);
const JOBS = values.jobs;
const OUT = join(ROOT, ".build", T.name);
const PREFIX = join(OUT, "prefix");
const VENDOR = join(ROOT, "vendor");
const gpl = values.license === "gpl";
const FF_PREFIX = join(OUT, `ffmpeg-${values.profile}${gpl ? "-gpl" : ""}`);

// ---------------------------------------------------------------------------

const PATH = [join(TOOLS, "py/bin"), process.env.PATH].join(":");
/** A build tool: from the local venv (.tools/py) if there is one, else from PATH. */
const tool = (name) => (existsSync(join(TOOLS, "py/bin", name)) ? join(TOOLS, "py/bin", name) : name);

function env(extra = {}) {
  const e = {
    ...process.env,
    PATH,
    CC: T.cc,
    CXX: T.cxx,
    AR: T.ar,
    RANLIB: T.ranlib,
    NM: T.nm,
    STRIP: T.strip,
    CFLAGS: [...T.cflags, `-I${PREFIX}/include`].join(" "),
    CXXFLAGS: [...T.cflags, `-I${PREFIX}/include`].join(" "),
    LDFLAGS: [...T.ldflags, `-L${PREFIX}/lib`].join(" "),
    PKG_CONFIG_PATH: "",
    PKG_CONFIG_LIBDIR: join(PREFIX, "lib/pkgconfig"),
    ...extra,
  };
  if (T.native) {
    for (const k of ["CC", "CXX", "AR", "RANLIB", "NM", "STRIP"]) if (!process.env[k]) delete e[k];
  }
  if (T.family === "wasm") {
    const { root } = emsdk();
    e.EMSDK = root;
    e.EM_CONFIG = join(root, ".emscripten");
  }
  return e;
}

function run(cmd, args, opts = {}) {
  const label = `${cmd.split("/").at(-1)} ${args.join(" ")}`;
  console.log(`\n$ ${label.length > 400 ? label.slice(0, 400) + " …" : label}`);
  const r = spawnSync(cmd, args, { stdio: values.verbose ? "inherit" : ["ignore", "pipe", "pipe"], env: env(opts.env), cwd: opts.cwd, maxBuffer: 1 << 30 });
  if (r.status !== 0) {
    if (!values.verbose) {
      process.stdout.write(String(r.stdout ?? "").slice(-8000));
      process.stderr.write(String(r.stderr ?? "").slice(-8000));
    }
    throw new Error(`${label.slice(0, 200)} failed (${r.status ?? r.signal})`);
  }
  return String(r.stdout ?? "");
}

const stamp = (name) => join(OUT, `.done-${name}`);
function once(name, fn) {
  if (existsSync(stamp(name)) && !values.clean) {
    console.log(`✓ ${name} (cached)`);
    return;
  }
  const t0 = Date.now();
  console.log(`\n▶ ${name} for ${T.name}`);
  fn();
  writeFileSync(stamp(name), new Date().toISOString());
  console.log(`✓ ${name} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}

function freshDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cmake(lib, args) {
  const dir = freshDir(join(OUT, lib));
  const cmakeFlags = T.family === "apple" ? "-O3" : T.cflags.join(" ");
  const base = [
    "-G", "Ninja",
    `-DCMAKE_INSTALL_PREFIX=${PREFIX}`,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DBUILD_SHARED_LIBS=OFF",
    "-DCMAKE_POSITION_INDEPENDENT_CODE=ON",
    "-DCMAKE_INSTALL_LIBDIR=lib",
    // The toolchain (CMAKE_OSX_*, the NDK's, Emscripten's) carries arch and sysroot.
    `-DCMAKE_C_FLAGS=${cmakeFlags}`,
    `-DCMAKE_CXX_FLAGS=${cmakeFlags}`,
    `-DCMAKE_MAKE_PROGRAM=${tool("ninja")}`,
    ...T.cmake,
    ...args,
  ];
  run("cmake", ["-S", join(VENDOR, lib), "-B", dir, ...base], { env: { CFLAGS: "", CXXFLAGS: "", LDFLAGS: "" } });
  run("cmake", ["--build", dir, "-j", JOBS], { env: { CFLAGS: "", CXXFLAGS: "", LDFLAGS: "" } });
  run("cmake", ["--install", dir], { env: { CFLAGS: "", CXXFLAGS: "", LDFLAGS: "" } });
}

function mesonCrossFile() {
  const m = T.meson;
  const q = (v) => `'${v}'`;
  const list = (a) => `[${a.map(q).join(", ")}]`;
  const split = (cmd) => cmd.split(" ");
  const text = `[binaries]
c = ${list(split(T.cc))}
cpp = ${list(split(T.cxx))}
ar = ${q(T.ar)}
strip = ${q(T.strip)}
nasm = 'nasm'
pkg-config = 'pkg-config'

[built-in options]
c_args = ${list(T.cflags)}
cpp_args = ${list(T.cflags)}
c_link_args = ${list(T.ldflags)}
cpp_link_args = ${list(T.ldflags)}

[host_machine]
system = ${q(m.system)}
cpu_family = ${q(m.cpu_family)}
cpu = ${q(m.cpu)}
endian = ${q(m.endian)}

[properties]
ffb_threads = ${T.family === "wasm" && !T.threads ? "false" : "true"}
`;
  const path = join(OUT, "meson-cross.txt");
  writeFileSync(path, text);
  return path;
}

function meson(lib, args) {
  const dir = freshDir(join(OUT, lib));
  const cross = T.meson ? ["--cross-file", mesonCrossFile()] : [];
  run(tool("meson"), [
    "setup", dir, join(VENDOR, lib),
    `--prefix=${PREFIX}`, "--libdir=lib", "--buildtype=release", "--default-library=static", "-Db_staticpic=true",
    ...cross, ...args,
  ], { env: { CFLAGS: "", CXXFLAGS: "", LDFLAGS: "" } });
  run(tool("ninja"), ["-C", dir, "-j", JOBS]);
  run(tool("meson"), ["install", "-C", dir]);
}

// ---------------------------------------------------------------------------
// Codec libraries. Each enables the FFmpeg components named in `provides`.

const DEPS = {
  opus: {
    license: "BSD-3-Clause",
    provides: ["libopus"],
    build() {
      cmake("opus", ["-DOPUS_BUILD_PROGRAMS=OFF", "-DOPUS_BUILD_TESTING=OFF", "-DOPUS_INSTALL_PKG_CONFIG_MODULE=ON", "-DOPUS_STACK_PROTECTOR=OFF", "-DOPUS_FORTIFY_SOURCE=OFF"]);
    },
    ffmpeg: ["--enable-libopus"],
  },
  libwebp: {
    license: "BSD-3-Clause",
    provides: ["libwebp", "libwebp_anim"],
    build() {
      cmake("libwebp", [
        "-DWEBP_BUILD_ANIM_UTILS=OFF", "-DWEBP_BUILD_CWEBP=OFF", "-DWEBP_BUILD_DWEBP=OFF", "-DWEBP_BUILD_GIF2WEBP=OFF",
        "-DWEBP_BUILD_IMG2WEBP=OFF", "-DWEBP_BUILD_VWEBP=OFF", "-DWEBP_BUILD_WEBPINFO=OFF", "-DWEBP_BUILD_WEBPMUX=OFF",
        "-DWEBP_BUILD_EXTRAS=OFF", "-DWEBP_BUILD_LIBWEBPMUX=ON", "-DWEBP_USE_THREAD=" + (T.family === "wasm" && !T.threads ? "OFF" : "ON"),
        // NDK clang folds libwebp's pow() probe, so its .pc would drop -lm a static link needs.
        ...(T.family === "android" ? ["-DHAVE_MATH_LIBRARY=OFF"] : []),
      ]);
    },
    ffmpeg: ["--enable-libwebp"],
  },
  dav1d: {
    license: "BSD-2-Clause",
    provides: ["libdav1d"],
    build() {
      applyPatches("dav1d");
      meson("dav1d", ["-Denable_tools=false", "-Denable_tests=false", "-Denable_examples=false", ...(T.family === "wasm" ? ["-Denable_asm=false"] : [])]);
    },
    ffmpeg: ["--enable-libdav1d"],
  },
  openh264: {
    license: "BSD-2-Clause",
    provides: ["libopenh264"],
    build() {
      applyPatches("openh264");
      meson("openh264", ["-Dtests=disabled"]);
      // A static openh264 is C++: say so in its .pc, or FFmpeg's link test fails.
      const pc = join(PREFIX, "lib/pkgconfig/openh264.pc");
      const cxx = { apple: "-lc++", android: "-lc++_static -lc++abi", wasm: "", linux: "-lstdc++", windows: "" }[T.family] ?? "-lstdc++";
      const text = readFileSync(pc, "utf8");
      if (cxx && !text.includes(cxx)) writeFileSync(pc, text.replace(/^Libs: (.*)$/m, `Libs: $1 ${cxx}`));
    },
    ffmpeg: ["--enable-libopenh264"],
  },
  libvpx: {
    license: "BSD-3-Clause",
    provides: ["libvpx_vp8", "libvpx_vp9"],
    build() {
      const dir = freshDir(join(OUT, "libvpx"));
      const args = [
        `--prefix=${PREFIX}`, "--disable-examples", "--disable-tools", "--disable-docs", "--disable-unit-tests",
        "--enable-static", "--disable-shared", "--enable-pic", "--enable-vp8", "--enable-vp9", "--disable-webm-io",
        "--disable-libyuv", "--enable-realtime-only=no", "--as=auto",
      ].filter((a) => a !== "--enable-realtime-only=no");
      if (T.vpx) args.push(`--target=${T.vpx}`);
      if (T.family === "wasm") args.push("--disable-multithread", "--disable-runtime-cpu-detect");
      if (T.family === "wasm" && T.threads) args.splice(args.indexOf("--disable-multithread"), 1);
      const extraCflags = T.family === "android" ? { CROSS: "", } : {};
      // libvpx's darwin targets add their own -arch/-isysroot; generic-gnu (the
      // arm64 simulator, which libvpx has no target for) needs ours.
      const vpxOwnsFlags = T.family === "apple" && T.vpx !== "generic-gnu";
      // Its nasm alignment check runs `readelf`, which macOS lacks: use the NDK's.
      let pathEnv = {};
      if (T.family === "android") {
        const shim = join(OUT, "bin");
        mkdirSync(shim, { recursive: true });
        const readelf = join(dirname(T.ar), "llvm-readelf");
        if (!existsSync(join(shim, "readelf"))) symlinkSync(readelf, join(shim, "readelf"));
        pathEnv = { PATH: `${shim}:${process.env.PATH}` };
      }
      run(join(VENDOR, "libvpx/configure"), args, {
        cwd: dir,
        env: {
          ...extraCflags,
          ...pathEnv,
          CFLAGS: vpxOwnsFlags ? `-O3 -fPIC ${T.cflags.find((f) => f.startsWith("-m")) ?? ""}` : [...T.cflags].join(" "),
          CXXFLAGS: vpxOwnsFlags ? `-O3 -fPIC ${T.cflags.find((f) => f.startsWith("-m")) ?? ""}` : [...T.cflags].join(" "),
          LDFLAGS: vpxOwnsFlags ? "" : T.ldflags.join(" "),
          ...(T.family === "apple" ? { CC: "clang", CXX: "clang++", AR: "ar", LD: "clang" } : {}),
          ...(T.family === "android" ? { LD: T.cc, AS: T.arch.startsWith("x86") ? "nasm" : T.cc } : {}),
          ...(T.family === "wasm" ? { LD: T.cc } : {}),
        },
      });
      run("make", ["-j", JOBS], { cwd: dir });
      run("make", ["install"], { cwd: dir });
    },
    ffmpeg: ["--enable-libvpx"],
  },
  lame: {
    license: "LGPL-2.0-or-later",
    provides: ["libmp3lame"],
    build() {
      const dir = freshDir(join(OUT, "lame"));
      const host = T.family === "wasm" ? "i686-pc-linux-gnu" : T.host;
      run(join(VENDOR, "lame/configure"), [
        `--prefix=${PREFIX}`, "--disable-shared", "--enable-static", "--disable-frontend", "--disable-decoder",
        "--disable-gtktest", "--disable-dependency-tracking", "--with-pic", ...(host ? [`--host=${host}`] : []),
      ], {
        cwd: dir,
        // lame's 2017 configure misdetects STDC_HEADERS under modern clang and
        // falls back to bcopy; it has no declaration of it any more.
        // On i686 it adds -mtune=native, the build machine's CPU; ours come after it and win.
        env: { CFLAGS: [...T.cflags, "-DSTDC_HEADERS=1", "-Wno-implicit-function-declaration", ...(T.family === "android" && T.arch === "x86_32" ? ["-mtune=generic"] : [])].join(" ") },
      });
      run("make", ["-j", JOBS], { cwd: dir });
      run("make", ["install"], { cwd: dir });
    },
    ffmpeg: ["--enable-libmp3lame"],
  },
};

// ---------------------------------------------------------------------------
// Profiles: which FFmpeg components to compile.

const KINDS = { demuxers: "demuxer", muxers: "muxer", decoders: "decoder", encoders: "encoder", filters: "filter", parsers: "parser", bsfs: "bsf", protocols: "protocol", hwaccels: "hwaccel" };

function available(kind) {
  const cacheFile = join(ROOT, ".build", `components-${kind}.txt`);
  if (!existsSync(cacheFile)) {
    mkdirSync(join(ROOT, ".build"), { recursive: true });
    const r = spawnSync(join(VENDOR, "ffmpeg/configure"), [`--list-${kind}`], { encoding: "utf8", cwd: join(VENDOR, "ffmpeg") });
    writeFileSync(cacheFile, r.stdout);
  }
  return new Set(readFileSync(cacheFile, "utf8").split(/\s+/).filter(Boolean));
}

function platformAllows(name) {
  if (/_videotoolbox$|_at$/.test(name)) return T.family === "apple";
  if (/_mediacodec$/.test(name)) return T.family === "android";
  return true;
}

function profile() {
  if (values.profile === "full") return { full: true, deps: Object.keys(DEPS) };
  const p = JSON.parse(readFileSync(join(ROOT, "build/profiles", `${values.profile}.json`), "utf8"));
  const wanted = new Set([...(p.decoders ?? []), ...(p.encoders ?? [])]);
  const deps = Object.entries(DEPS).filter(([, d]) => d.provides.some((x) => wanted.has(x))).map(([k]) => k);
  return { ...p, deps };
}

function depOk(name, deps) {
  for (const [k, d] of Object.entries(DEPS)) if (d.provides.includes(name)) return deps.includes(k);
  return true;
}

function ffmpegArgs(prof) {
  const a = [
    `--prefix=${FF_PREFIX}`,
    "--enable-static", "--disable-shared", "--enable-pic",
    "--disable-programs", "--disable-doc", "--disable-debug",
    "--disable-autodetect", "--enable-zlib",
    "--pkg-config=pkg-config", "--pkg-config-flags=--static",
  ];
  if (!T.native) {
    a.push("--enable-cross-compile", `--cc=${T.cc}`, `--cxx=${T.cxx}`, `--ar=${T.ar}`, `--ranlib=${T.ranlib}`, `--nm=${T.nm}`, `--strip=${T.strip}`);
    if (T.sysroot) a.push(`--sysroot=${T.sysroot}`);
  }
  const zlib = T.family === "wasm" ? ["-sUSE_ZLIB=1"] : [];
  a.push(`--extra-cflags=${[...T.cflags, ...zlib, `-I${PREFIX}/include`].join(" ")}`);
  a.push(`--extra-ldflags=${[...T.ldflags, ...zlib, `-L${PREFIX}/lib`].join(" ")}`);
  a.push(...T.ffmpeg);
  if (T.family === "wasm") a.push("--disable-network");
  if (T.family === "apple" && T.os === "macos") a.push("--enable-securetransport");

  for (const dep of prof.deps) a.push(...DEPS[dep].ffmpeg);
  if (gpl) a.push("--enable-gpl");

  if (prof.full) return a;
  a.push("--disable-everything");
  const unknown = [];
  for (const [kind, flag] of Object.entries(KINDS)) {
    const have = available(kind);
    for (const name of prof[kind] ?? []) {
      if (!have.has(name)) unknown.push(`${flag}:${name}`);
      else if (platformAllows(name) && depOk(name, prof.deps)) a.push(`--enable-${flag}=${name}`);
    }
  }
  if (T.family === "wasm") {
    // No sockets in a browser: the network protocols can't link.
    for (const p of ["http", "https", "tcp", "tls", "hls"]) a.push(`--disable-protocol=${p}`);
    a.push("--disable-demuxer=hls", "--disable-muxer=hls");
  }
  if (unknown.length) console.warn(`! profile names FFmpeg 9 doesn't have: ${unknown.join(", ")}`);
  return a;
}

function buildFfmpeg(prof) {
  applyPatches("ffmpeg");
  const dir = freshDir(join(OUT, `ffmpeg-build-${values.profile}${gpl ? "-gpl" : ""}`));
  const args = ffmpegArgs(prof);
  run(join(VENDOR, "ffmpeg/configure"), args, { cwd: dir, env: { CFLAGS: "", CXXFLAGS: "", LDFLAGS: "" } });
  run("make", ["-j", JOBS], { cwd: dir });
  rmSync(FF_PREFIX, { recursive: true, force: true });
  run("make", ["install"], { cwd: dir });
  // What this build can do, for capabilities() and the docs.
  writeFileSync(join(FF_PREFIX, "build.json"), JSON.stringify({
    target: T.name, profile: values.profile, license: gpl ? "GPL-2.0-or-later" : "LGPL-2.1-or-later",
    ffmpeg: readFileSync(join(VENDOR, "ffmpeg/RELEASE"), "utf8").trim(),
    deps: Object.fromEntries(prof.deps.map((d) => [d, DEPS[d].license])),
    configure: args.filter((x) => !x.startsWith("--extra-") && !x.startsWith("--prefix") && !/^--(cc|cxx|ar|ranlib|nm|strip|sysroot)=/.test(x)),
    builtAt: new Date().toISOString(),
  }, null, 2));
}

// ---------------------------------------------------------------------------

mkdirSync(OUT, { recursive: true });
const prof = profile();
const t0 = Date.now();
if (values.only !== "ffmpeg") for (const dep of prof.deps) once(dep, () => DEPS[dep].build());
if (values.only !== "deps") {
  const key = `ffmpeg-${values.profile}${gpl ? "-gpl" : ""}`;
  if (values.clean) rmSync(stamp(key), { force: true });
  once(key, () => buildFfmpeg(prof));
}
const size = (f) => (existsSync(f) ? (statSync(f).size / 1e6).toFixed(1) + " MB" : "-");
console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s → ${FF_PREFIX} (libavcodec.a ${size(join(FF_PREFIX, "lib/libavcodec.a"))})`);
