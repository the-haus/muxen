#!/usr/bin/env bash
# Builds and runs the core's hardening tests (core/test/hostile.cpp):
#   1. a plain build, run under `leaks --atExit` on macOS (no leak allowed);
#   2. an ASan+UBSan build (skip with FFB_NO_ASAN=1): no sanitizer report
#      allowed, and LeakSanitizer on Linux.
#
#   core/test/run.sh [name filter]
#
# Uses FFB_TARGET (default: this machine) and the FFmpeg build under .build/.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
NINJA=${NINJA:-$ROOT/.tools/py/bin/ninja}
[ -x "$NINJA" ] || NINJA=$(command -v ninja)
TARGET_ARGS=()
[ -n "${FFB_TARGET:-}" ] && TARGET_ARGS=(-DFFB_TARGET="$FFB_TARGET")
FILTER=${1:-}
JOBS=${JOBS:-4}

build() {  # dir, extra cmake args...
  local dir=$1; shift
  cmake -S "$ROOT/core" -B "$dir" -G Ninja -DCMAKE_MAKE_PROGRAM="$NINJA" -DCMAKE_BUILD_TYPE=RelWithDebInfo \
    -DFFB_TESTS=ON ${TARGET_ARGS[@]+"${TARGET_ARGS[@]}"} "$@" >/dev/null
  "$NINJA" -C "$dir" -j "$JOBS" ffb-test >/dev/null
}

status=0
build "$ROOT/.build/core-test"
echo "== plain build"
if [ "$(uname)" = Darwin ] && command -v leaks >/dev/null; then
  out=$(MallocStackLogging=1 leaks --atExit -- "$ROOT/.build/core-test/ffb-test" "$ROOT/fixtures/media" $FILTER 2>&1) || true
  echo "$out" | grep -E "^FAIL|cases passed" || true
  echo "$out" | grep -E "^Process [0-9]+: [0-9]+ leaks?" || true
  echo "$out" | grep -qE "cases passed" && ! echo "$out" | grep -q "^FAIL" || status=1
  echo "$out" | grep -qE "^Process [0-9]+: 0 leaks" || { echo "$out" | sed -n '/leaks for/,$p' | head -60; status=1; }
else
  "$ROOT/.build/core-test/ffb-test" "$ROOT/fixtures/media" $FILTER || status=1
fi

if [ -z "${FFB_NO_ASAN:-}" ]; then
  build "$ROOT/.build/core-test-asan" -DCMAKE_CXX_FLAGS="-fsanitize=address,undefined -fno-omit-frame-pointer" \
    -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=address,undefined"
  echo "== ASan + UBSan build"
  # LeakSanitizer exists on Linux only (macOS has `leaks`, above).
  lsan=0; [ "$(uname)" = Linux ] && lsan=1
  ASAN_OPTIONS=allocator_may_return_null=1:detect_leaks=$lsan UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1 \
    "$ROOT/.build/core-test-asan/ffb-test" "$ROOT/fixtures/media" $FILTER || status=1
fi
exit $status
