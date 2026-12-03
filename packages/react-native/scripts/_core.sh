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
    ios-*|macos-*) xcrun libtool -static -no_warning_for_no_symbols -o "$out" "${libs[@]}" 2>/dev/null ;;
    android-*)
      local ar
      ar=$(node --input-type=module -e "const m = await import('$ROOT/build/targets.mjs'); console.log(m.target('$t').ar)")
      { echo "CREATE $out"; for l in "${libs[@]}"; do echo "ADDLIB $l"; done; echo "SAVE"; echo "END"; } | "$ar" -M
      ;;
  esac
  echo "  $t → $(du -h "$out" | cut -f1)"
}

copy_headers() {
  local dst=$1
  mkdir -p "$dst/ffb"
  cp "$ROOT/core/include/ffb/ffb.hpp" "$dst/ffb/"
  cp "$ROOT/core/third_party/json.hpp" "$dst/"
}
