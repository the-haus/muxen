# Shared by xcframework.sh and android-libs.sh: builds ffb_core for one target
# and merges it with that target's FFmpeg and codec libraries into ONE static
# library, so the app links a single archive per slice.
#   build_merged <target> <out.a>
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
PROFILE=${FFB_PROFILE:-standard}
NINJA="$ROOT/.tools/py/bin/ninja"
[ -x "$NINJA" ] || NINJA=$(command -v ninja)

target_cmake_args() {
  node --input-type=module -e "const m = await import('$ROOT/build/targets.mjs'); console.log(m.target('$1').cmake.join('\n'))"
}

build_merged() {
  local t=$1 out=$2
  local ff="$ROOT/.build/$t/ffmpeg-$PROFILE" deps="$ROOT/.build/$t/prefix" bdir="$ROOT/.build/rn-core-$t"
  if [ ! -f "$ff/lib/libavcodec.a" ]; then
    echo "  skip $t: no FFmpeg (node build/build.mjs $t)" >&2
    return 1
  fi
  local args=()
  while IFS= read -r a; do args+=("$a"); done < <(target_cmake_args "$t")
  cmake -S "$ROOT/core" -B "$bdir" -G Ninja -DCMAKE_MAKE_PROGRAM="$NINJA" -DCMAKE_BUILD_TYPE=Release \
    -DFFB_TARGET="$t" -DFFB_PROFILE="$PROFILE" -DFFB_TOOLS=OFF "${args[@]}" >/dev/null
  "$NINJA" -C "$bdir" ffb_core >/dev/null
  local libs=("$bdir/libffb_core.a")
  for l in avfilter avformat avcodec swscale swresample avutil; do libs+=("$ff/lib/lib$l.a"); done
  for l in "$deps"/lib/*.a; do libs+=("$l"); done
  mkdir -p "$(dirname "$out")"
  rm -f "$out"
  case "$t" in
    ios-*|macos-*) prelink_apple "$t" "$out" "${libs[@]}" ;;
    android-*)
      local ar
      ar=$(node --input-type=module -e "const m = await import('$ROOT/build/targets.mjs'); console.log(m.target('$t').ar)")
      { echo "CREATE $out"; for l in "${libs[@]}"; do echo "ADDLIB $l"; done; echo "SAVE"; echo "END"; } | "$ar" -M
      ;;
  esac
  echo "  $t → $(du -h "$out" | cut -f1)"
}

# Apple: the app links this archive STATICALLY, next to every other pod, so
# FFmpeg and its codec libraries must not export a single symbol. An app with
# SDWebImageAVIFCoder links the libdav1d pod too: with our dav1d's symbols
# public the linker took ours for both, and libavif (built against the pod's
# older headers, a shorter Dav1dPicture) crashed in every AVIF decode. Android
# needs none of this: its shared library is linked with --exclude-libs,ALL.
#
# So the slice is pre-linked into ONE object (`ld -r`): the core is
# force-loaded and pulls in only the library members it uses, and every symbol
# but the ones the core itself exports becomes local. That list is the core's
# public symbols by NAME, not a pattern: a pattern also matches hidden symbols
# (inline `ffb::` members, `std::shared_ptr<ffb::…>`), which ld64 before
# Xcode 26 refuses to export ("cannot export hidden symbol"). Common symbols
# (tentative definitions in libvpx, libwebp, dav1d) would stay global through
# `ld -r`, which can't define them any more (`-d` is gone from ld64), so they
# get a zero-filled definition of their size and alignment first.
#   prelink_apple <target> <out.a> <core.a> <lib.a>...
prelink_apple() {
  local t=$1 out=$2 core=$3
  shift 3
  local arch minflag platform sdk
  arch=$(node --input-type=module -e "const m = await import('$ROOT/build/targets.mjs'); const c = m.target('$t').cflags; console.log(c[c.indexOf('-arch') + 1])")
  minflag=$(node --input-type=module -e "const m = await import('$ROOT/build/targets.mjs'); console.log(m.target('$t').cflags.find((f) => /-version-min=/.test(f)))")
  local min=${minflag#*=}
  case "$t" in
    ios-sim-*) platform=ios-simulator sdk=iphonesimulator ;;
    ios-*) platform=ios sdk=iphoneos ;;
    macos-*) platform=macos sdk=macosx ;;
  esac
  local work
  work=$(mktemp -d)
  local keep="$work/exports.txt"
  public_symbols "$core" > "$keep"
  local link=(xcrun ld -r -arch "$arch" -platform_version "$platform" "$min" "$(xcrun --sdk "$sdk" --show-sdk-version)"
    -exported_symbols_list "$keep" -force_load "$core" "$@")
  # 1. Which commons the members we pull in carry, with size and alignment.
  "${link[@]}" -o "$work/pass1.o" 2> >(grep -v "was built for newer\|no platform load command" >&2) || exit 1
  xcrun nm -m "$work/pass1.o" | node --input-type=module -e "
    let s = ''; for await (const c of process.stdin) s += c;
    for (const l of s.split('\n')) {
      if (!l.includes('(common)')) continue;
      const size = parseInt(l.trim().split(/\s+/)[0], 16), align = /2\^(\d+)/.exec(l)[1], name = l.trim().split(/\s+/).at(-1);
      console.log('\t.globl ' + name + '\n\t.zerofill __DATA,__bss,' + name + ',' + size + ',' + align);
    }" > "$work/commons.s"
  xcrun --sdk "$sdk" clang -c -arch "$arch" "$minflag" "$work/commons.s" -o "$work/commons.o"
  # 2. The slice: one object, the core's symbols its only exports.
  "${link[@]}" "$work/commons.o" -o "$work/MuxenCore.o" 2> >(grep -v "was built for newer\|no platform load command" >&2) || exit 1
  xcrun libtool -static -o "$out" "$work/MuxenCore.o"
  check_private "$out" "$keep"
  rm -rf "$work"
}

# The symbols an archive exports: defined, external, not hidden.
public_symbols() {
  xcrun nm -m "$1" | grep -v "(undefined)" | grep " external " \
    | grep -v "private external\|non-external\|automatically hidden" | awk '{print $NF}' | sort -u
}

# Stops the build when a slice exports anything the core doesn't (its list:
# `public_symbols` of the core). `exit`, not `return`: the simulator slices
# are built under `|| true`, where `set -e` is off.
#   check_private <slice.a> <exports.txt>
check_private() {
  local leaked
  leaked=$(public_symbols "$1" | comm -23 - "$2")
  if [ -n "$leaked" ]; then
    echo "$1 exports symbols that aren't the core's:" >&2
    echo "$leaked" | head -20 >&2
    exit 1
  fi
}

copy_headers() {
  local dst=$1
  mkdir -p "$dst/ffb"
  cp "$ROOT/core/include/ffb/ffb.hpp" "$dst/ffb/"
  cp "$ROOT/core/third_party/json.hpp" "$dst/"
}
