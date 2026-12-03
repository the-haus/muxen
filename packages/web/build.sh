#!/usr/bin/env bash
# Builds the WebAssembly module variants: ./build.sh [mt|st|all]
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$(cd ../.. && pwd)
source "${EMSDK:-$ROOT/.tools/emsdk}/emsdk_env.sh" >/dev/null 2>&1
NINJA=$([ -x "$ROOT/.tools/py/bin/ninja" ] && echo "$ROOT/.tools/py/bin/ninja" || command -v ninja)
export EMSDK_PYTHON=${EMSDK_PYTHON:-$(command -v python3.14 || command -v python3)}
for v in ${1:-mt st}; do
  [ "$v" = all ] && set -- mt st && continue
  emcmake cmake -S . -B "$ROOT/.build/wasm-binding-$v" -G Ninja -DCMAKE_MAKE_PROGRAM="$NINJA" \
    -DCMAKE_BUILD_TYPE=Release -DFFB_VARIANT="$v" -DFFB_DEBUG="${FFB_DEBUG:-OFF}" >/dev/null
  "$NINJA" -C "$ROOT/.build/wasm-binding-$v"
  # Its Node-only imports run only under Node: tell bundlers to leave them alone.
  sed -i.bak -E 's#import\("(node:[a-z_/]+)"\)#import(/* webpackIgnore: true */ /* @vite-ignore */ "\1")#g' "wasm/muxen-$v.mjs" && rm "wasm/muxen-$v.mjs.bak"
  ls -la wasm/muxen-$v.*
done
