#!/usr/bin/env bash
# Runs ffb-fuzz on one target for a total time, restarting it after a crash
# or hang (which end the process), and prints the totals.
#
#   core/test/fuzz.sh <ffb-fuzz> <target> <seconds> <out-dir> [seed-dir...]
#
# Build ffb-fuzz with:
#   cmake -S core -B .build/core-asan -G Ninja -DFFB_FUZZ=ON \
#     -DCMAKE_CXX_FLAGS="-fsanitize=address,undefined -fno-omit-frame-pointer" \
#     -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=address,undefined"
set -u
FUZZ=$1; TARGET=$2; TOTAL=$3; OUT=$4; shift 4
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SEEDS=("$@")
[ ${#SEEDS[@]} -eq 0 ] && SEEDS=("$ROOT/fixtures/media")
SEEDARGS=()
for s in "${SEEDS[@]}"; do SEEDARGS+=(--seeds "$s"); done
mkdir -p "$OUT"
export ASAN_OPTIONS=detect_leaks=0:allocator_may_return_null=1:hard_rss_limit_mb=6000:abort_on_error=0:exitcode=86
export UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1:exitcode=86
start=$(date +%s); execs=0; runs=0; crashes=0; hangs=0
while :; do
  left=$(( TOTAL - ($(date +%s) - start) ))
  [ $left -le 2 ] && break
  log="$OUT/log-$TARGET-$runs.txt"
  "$FUZZ" "$TARGET" "${SEEDARGS[@]}" --time "$left" --timeout 20 --out "$OUT" --seed $((RANDOM * 32768 + RANDOM + runs)) >"$log.stdout" 2>"$log"
  rc=$?
  runs=$((runs + 1))
  n=$(grep -ao 'execs=[0-9]*' "$log.stdout" | tail -1 | cut -d= -f2)
  if [ -z "$n" ]; then n=$(grep -ao '\[fuzz\] [0-9]* execs' "$log" | tail -1 | awk '{print $2}'); fi
  execs=$((execs + ${n:-0}))
  if [ $rc -eq 3 ]; then hangs=$((hangs + 1)); elif [ $rc -ne 0 ] && [ $rc -ne 1 ]; then crashes=$((crashes + 1)); fi  # 86: sanitizer
done
echo "$TARGET: ${TOTAL}s, $runs process(es), >= $execs execs, $crashes crash exits, $hangs hang exits; findings in $OUT:"
ls "$OUT" | grep -E '^(crash|exc|hang)-' || true
