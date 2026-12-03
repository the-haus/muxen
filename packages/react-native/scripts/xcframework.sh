#!/usr/bin/env bash
# Builds prebuilt/MuxenCore.xcframework: the core, FFmpeg and its
# codec libraries as one static library per slice (device, simulator).
#   prerequisite: node build/build.mjs ios-arm64 | ios-sim-arm64 | ios-sim-x64
set -euo pipefail
source "$(dirname "$0")/_core.sh"
PKG=$(cd "$(dirname "$0")/.." && pwd)
WORK="$ROOT/.build/rn-ios"
rm -rf "$WORK" && mkdir -p "$WORK"

echo "iOS slices:"
build_merged ios-arm64 "$WORK/ios-arm64/libMuxenCore.a"
sims=()
for t in ios-sim-arm64 ios-sim-x64; do
  build_merged "$t" "$WORK/$t/libMuxenCore.a" && sims+=("$WORK/$t/libMuxenCore.a") || true
done
[ ${#sims[@]} -gt 0 ] || { echo "no simulator slice" >&2; exit 1; }
mkdir -p "$WORK/sim"
xcrun lipo -create "${sims[@]}" -output "$WORK/sim/libMuxenCore.a"

copy_headers "$WORK/include"
rm -rf "$PKG/prebuilt/MuxenCore.xcframework"
xcodebuild -create-xcframework \
  -library "$WORK/ios-arm64/libMuxenCore.a" -headers "$WORK/include" \
  -library "$WORK/sim/libMuxenCore.a" -headers "$WORK/include" \
  -output "$PKG/prebuilt/MuxenCore.xcframework" >/dev/null
copy_headers "$PKG/prebuilt/include"
echo "→ prebuilt/MuxenCore.xcframework ($(du -sh "$PKG/prebuilt/MuxenCore.xcframework" | cut -f1))"
