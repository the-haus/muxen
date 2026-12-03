// Every platform the library ships for, and how to cross-compile C for it.
//
// A target is a plain description: the compilers and flags, plus how each of
// the build systems the vendored libraries use (FFmpeg's configure, autotools,
// CMake, meson, libvpx's configure) names that platform. build.mjs reads it
// and never branches on a platform name itself.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(new URL("..", import.meta.url).pathname);
export const TOOLS = join(ROOT, ".tools");

const xcrun = (sdk, what) =>
  execFileSync("xcrun", ["--sdk", sdk, what === "sdk" ? "--show-sdk-path" : "--find", ...(what === "sdk" ? [] : [what])], {
    encoding: "utf8",
  }).trim();

function androidNdk() {
  const env = process.env.ANDROID_NDK_HOME || process.env.ANDROID_NDK_ROOT;
  if (env && existsSync(env)) return env;
  const base = join(process.env.HOME, "Library/Android/sdk/ndk");
  const alt = join(process.env.HOME, "Android/Sdk/ndk");
  for (const dir of [base, alt]) {
    if (!existsSync(dir)) continue;
    const versions = readdirSync(dir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (versions.length) return join(dir, versions.at(-1));
  }
  throw new Error("No Android NDK: set ANDROID_NDK_HOME");
}

/** The Emscripten SDK in .tools/emsdk (or EMSDK in the environment). */
export function emsdk() {
  const root = process.env.EMSDK || join(TOOLS, "emsdk");
  const em = join(root, "upstream/emscripten");
  if (!existsSync(join(em, "emcc"))) throw new Error(`No Emscripten at ${em}: install emsdk 7.0.1 in .tools/emsdk or set EMSDK (see docs/building.md)`);
  return { root, em, node: process.execPath };
}

// --- Apple -----------------------------------------------------------------

function apple({ name, sdk, arch, minFlag, mesonSystem = "darwin", ffOs = "darwin", vpx, simulator = false }) {
  return () => {
    const sysroot = xcrun(sdk, "sdk");
    const cc = xcrun(sdk, "clang");
    const cxx = xcrun(sdk, "clang++");
    const clangArch = arch === "aarch64" ? "arm64" : arch;
    const base = [`-arch`, clangArch, `-isysroot`, sysroot, minFlag];
    const triple = `${clangArch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`;
    return {
      name,
      family: "apple",
      os: sdk === "macosx" ? "macos" : "ios",
      arch,
      simulator,
      cc,
      cxx,
      ar: xcrun(sdk, "ar"),
      ranlib: xcrun(sdk, "ranlib"),
      nm: xcrun(sdk, "nm"),
      strip: xcrun(sdk, "strip"),
      sysroot,
      cflags: [...base, "-O3", "-fPIC"],
      ldflags: [...base],
      host: triple,
      cmake: [
        `-DCMAKE_SYSTEM_NAME=${sdk === "macosx" ? "Darwin" : "iOS"}`,
        `-DCMAKE_OSX_ARCHITECTURES=${clangArch}`,
        `-DCMAKE_OSX_SYSROOT=${sysroot}`,
        `-DCMAKE_OSX_DEPLOYMENT_TARGET=${minFlag.split("=")[1]}`,
      ],
      meson: { system: mesonSystem, cpu_family: arch, cpu: arch === "aarch64" ? "arm64" : arch, endian: "little" },
      ffmpeg: [
        `--target-os=${ffOs}`,
        `--arch=${arch}`,
        "--enable-videotoolbox",
        "--enable-audiotoolbox",
        ...(sdk === "macosx" ? [] : ["--disable-appkit", "--disable-avfoundation", "--disable-coreimage"]),
      ],
      vpx,
      openh264: { OS: sdk === "macosx" ? "darwin" : "ios", ARCH: clangArch },
    };
  };
}

// --- Android ---------------------------------------------------------------

const ANDROID_API = 24;
function android({ name, abi, arch, clangTriple, vpx }) {
  return () => {
    const ndk = androidNdk();
    const host = readdirSync(join(ndk, "toolchains/llvm/prebuilt"))[0];
    const bin = join(ndk, "toolchains/llvm/prebuilt", host, "bin");
    const sysroot = join(ndk, "toolchains/llvm/prebuilt", host, "sysroot");
    const cc = join(bin, `${clangTriple}${ANDROID_API}-clang`);
    return {
      name,
      family: "android",
      os: "android",
      arch,
      abi,
      ndk,
      cc,
      cxx: `${cc}++`,
      ar: join(bin, "llvm-ar"),
      ranlib: join(bin, "llvm-ranlib"),
      nm: join(bin, "llvm-nm"),
      strip: join(bin, "llvm-strip"),
      sysroot,
      cflags: ["-O3", "-fPIC", ...(arch === "arm" ? ["-mfpu=neon", "-mfloat-abi=softfp"] : [])],
      ldflags: [],
      host: clangTriple.replace("armv7a", "arm").replace("eabi", "eabi"),
      cmake: [
        `-DCMAKE_TOOLCHAIN_FILE=${join(ndk, "build/cmake/android.toolchain.cmake")}`,
        `-DANDROID_ABI=${abi}`,
        `-DANDROID_PLATFORM=android-${ANDROID_API}`,
      ],
      meson: {
        system: "android",
        cpu_family: arch === "x86_32" ? "x86" : arch,
        cpu: arch === "x86_32" ? "i686" : arch,
        endian: "little",
      },
      ffmpeg: [
        "--target-os=android",
        `--arch=${arch === "x86_32" ? "x86" : arch}`,
        "--enable-jni",
        "--enable-mediacodec",
        // NDK clang can't assemble FFmpeg's x86 inline asm for PIC; keep NASM-free.
        ...(arch.startsWith("x86") ? ["--disable-asm"] : []),
      ],
      vpx,
      openh264: { OS: "android", ARCH: arch === "aarch64" ? "arm64" : arch },
    };
  };
}

// --- WebAssembly -----------------------------------------------------------

function wasm({ name, threads }) {
  return () => {
    const { em } = emsdk();
    const thread = threads ? ["-pthread"] : [];
    // Wasm-native exceptions and setjmp (libvpx uses it), matching the module.
    const flags = ["-O3", "-msimd128", "-fwasm-exceptions", "-sSUPPORT_LONGJMP=wasm", ...thread];
    return {
      name,
      family: "wasm",
      os: "emscripten",
      arch: "wasm32",
      threads,
      cc: join(em, "emcc"),
      cxx: join(em, "em++"),
      ar: join(em, "emar"),
      ranlib: join(em, "emranlib"),
      nm: join(em, "emnm"),
      strip: "true",
      sysroot: join(em, "cache/sysroot"),
      cflags: flags,
      ldflags: ["-fwasm-exceptions", "-sSUPPORT_LONGJMP=wasm", ...thread],
      host: "wasm32-unknown-emscripten",
      cmake: [`-DCMAKE_TOOLCHAIN_FILE=${join(em, "cmake/Modules/Platform/Emscripten.cmake")}`],
      meson: { system: "emscripten", cpu_family: "wasm32", cpu: "wasm32", endian: "little" },
      ffmpeg: [
        "--target-os=none",
        "--arch=wasm",
        "--enable-simd128",
        "--disable-inline-asm",
        "--disable-runtime-cpudetect",
        "--disable-stripping",
        threads ? "--enable-pthreads" : "--disable-pthreads",
        ...(threads ? [] : ["--disable-w32threads", "--disable-os2threads"]),
      ],
      vpx: "generic-gnu",
    };
  };
}

// --- Linux / Windows (built natively on CI runners) -------------------------

function hostTarget({ name, os, arch, vpx }) {
  return () => ({
    name,
    family: os,
    os,
    arch,
    cc: process.env.CC || (os === "windows" ? "cl" : "cc"),
    cxx: process.env.CXX || (os === "windows" ? "cl" : "c++"),
    ar: process.env.AR || "ar",
    ranlib: process.env.RANLIB || "ranlib",
    nm: process.env.NM || "nm",
    strip: process.env.STRIP || "strip",
    cflags: ["-O3", "-fPIC"],
    ldflags: [],
    host: null,
    native: true,
    cmake: [],
    meson: null,
    ffmpeg: os === "windows" ? ["--toolchain=msvc", "--target-os=win64", `--arch=${arch}`] : [],
    vpx,
    openh264: { OS: os === "windows" ? "msvc" : "linux", ARCH: arch === "aarch64" ? "arm64" : arch },
  });
}

export const TARGETS = {
  "macos-arm64": apple({ name: "macos-arm64", sdk: "macosx", arch: "aarch64", minFlag: "-mmacosx-version-min=11.0", vpx: "arm64-darwin20-gcc" }),
  "macos-x64": apple({ name: "macos-x64", sdk: "macosx", arch: "x86_64", minFlag: "-mmacosx-version-min=11.0", vpx: "x86_64-darwin20-gcc" }),
  "ios-arm64": apple({ name: "ios-arm64", sdk: "iphoneos", arch: "aarch64", minFlag: "-miphoneos-version-min=15.1", mesonSystem: "ios", vpx: "arm64-darwin-gcc" }),
  "ios-sim-arm64": apple({ name: "ios-sim-arm64", sdk: "iphonesimulator", arch: "aarch64", minFlag: "-mios-simulator-version-min=15.1", mesonSystem: "ios", vpx: "generic-gnu", simulator: true }),
  "ios-sim-x64": apple({ name: "ios-sim-x64", sdk: "iphonesimulator", arch: "x86_64", minFlag: "-mios-simulator-version-min=15.1", mesonSystem: "ios", vpx: "x86_64-iphonesimulator-gcc", simulator: true }),
  "android-arm64": android({ name: "android-arm64", abi: "arm64-v8a", arch: "aarch64", clangTriple: "aarch64-linux-android", vpx: "arm64-android-gcc" }),
  "android-arm": android({ name: "android-arm", abi: "armeabi-v7a", arch: "arm", clangTriple: "armv7a-linux-androideabi", vpx: "armv7-android-gcc" }),
  "android-x64": android({ name: "android-x64", abi: "x86_64", arch: "x86_64", clangTriple: "x86_64-linux-android", vpx: "x86_64-android-gcc" }),
  "android-x86": android({ name: "android-x86", abi: "x86", arch: "x86_32", clangTriple: "i686-linux-android", vpx: "x86-android-gcc" }),
  "wasm-mt": wasm({ name: "wasm-mt", threads: true }),
  "wasm-st": wasm({ name: "wasm-st", threads: false }),
  "linux-x64": hostTarget({ name: "linux-x64", os: "linux", arch: "x86_64", vpx: "x86_64-linux-gcc" }),
  "linux-arm64": hostTarget({ name: "linux-arm64", os: "linux", arch: "aarch64", vpx: "arm64-linux-gcc" }),
  "win-x64": hostTarget({ name: "win-x64", os: "windows", arch: "x86_64", vpx: "x86_64-win64-vs17" }),
};

export function target(name) {
  const make = TARGETS[name];
  if (!make) throw new Error(`Unknown target ${name}. Known: ${Object.keys(TARGETS).join(", ")}`);
  return make();
}
