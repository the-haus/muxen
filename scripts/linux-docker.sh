#!/usr/bin/env bash
# Builds and tests the Node.js addon on Linux, in Docker: FFmpeg and the codec
# libraries, the addon, then the conformance suite.
#   scripts/linux-docker.sh [glibc|musl]     (the host's architecture)
#   PLATFORM=linux/amd64 scripts/linux-docker.sh glibc   (another one, emulated)
# The addon is copied to packages/node/npm/linux-<arch>[-musl]/.
set -euo pipefail
cd "$(dirname "$0")/.."
LIBC=${1:-glibc}
IMAGE=$([ "$LIBC" = musl ] && echo node:24-alpine || echo node:24-bookworm)
docker run --rm ${PLATFORM:+--platform $PLATFORM} -v "$PWD":/src:ro -v "$PWD/packages/node/npm":/out -e LIBC="$LIBC" "$IMAGE" sh -euc '
  if [ "$LIBC" = musl ]; then
    apk add --no-cache build-base cmake ninja meson nasm pkgconf python3 git bash perl linux-headers autoconf automake libtool rsync zlib-dev zlib-static >/dev/null
  else
    apt-get update -qq && apt-get install -y -qq build-essential cmake ninja-build meson nasm pkg-config python3 git rsync zlib1g-dev >/dev/null
  fi
  rsync -a --exclude node_modules --exclude .build --exclude .tools --exclude "packages/*/build" --exclude dist --exclude .git /src/ /work/
  cd /work
  ARCH=$(uname -m | sed "s/x86_64/x64/;s/aarch64/arm64/")
  node build/build.mjs linux-$ARCH 2>&1 | grep -E "^(✓|Error)" || true
  test -d .build/linux-$ARCH/ffmpeg-standard
  corepack enable >/dev/null 2>&1; export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  pnpm install --frozen-lockfile --filter @ffmpeg-bindings/node... >/dev/null 2>&1 || pnpm install --filter @ffmpeg-bindings/node... >/dev/null
  (cd packages/shared && pnpm run build >/dev/null)
  cd packages/node
  npx cmake-js build --CDCMAKE_BUILD_TYPE=Release --CDFFB_TARGET=linux-$ARCH -G Ninja 2>&1 | grep -E "error" || true
  pnpm run build >/dev/null
  npx vitest run 2>&1 | grep -E "×|Tests |Error" 
  node scripts/stage.mjs
  ID=linux-$ARCH$([ "$LIBC" = musl ] && echo -musl || true)
  cp npm/$ID/ffb_node.node /out/$ID/
  ls -la /out/$ID/
'
