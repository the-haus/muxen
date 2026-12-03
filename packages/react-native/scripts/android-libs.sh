#!/usr/bin/env bash
# Builds prebuilt/android/<abi>/libFFmpegBindingsCore.a: the core, FFmpeg and
# its codec libraries as one static library per ABI.
#   prerequisite: node build/build.mjs android-arm64 | android-arm | android-x64 | android-x86
set -euo pipefail
source "$(dirname "$0")/_core.sh"
PKG=$(cd "$(dirname "$0")/.." && pwd)
echo "Android ABIs:"
n=0
for pair in android-arm64:arm64-v8a android-arm:armeabi-v7a android-x64:x86_64 android-x86:x86; do
  t=${pair%%:*} abi=${pair##*:}
  build_merged "$t" "$PKG/prebuilt/android/$abi/libFFmpegBindingsCore.a" && n=$((n+1)) || true
done
[ $n -gt 0 ] || { echo "no Android ABI built" >&2; exit 1; }
copy_headers "$PKG/prebuilt/include"
