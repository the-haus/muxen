# Contributing to Muxen

Thanks for helping. Muxen is one FFmpeg API with three engines (Node.js,
WebAssembly, React Native) over one C++ core, so most changes touch the core
and then need proving on every engine.

Questions and ideas go in [Discussions](https://github.com/the-haus/muxen/discussions);
bugs and concrete feature requests in [Issues](https://github.com/the-haus/muxen/issues).
Security problems go through private reporting: see [SECURITY.md](SECURITY.md).

## Building from source

[docs/building.md](docs/building.md) has the full guide: tools, building FFmpeg
per target, profiles, and Linux in Docker. In short:

```bash
node scripts/fetch-vendor.mjs          # FFmpeg and codec sources at the pinned commits
corepack enable && pnpm install
node build/build.mjs <target>          # e.g. macos-arm64, linux-x64, wasm-mt, wasm-st
pnpm --filter @muxen/core build
```

## Running the conformance suite

`conformance/suite.ts` is one suite that every engine runs against the media in
`fixtures/media`. A change to the core or to an engine should pass it on every
engine it can affect.

- **Node.js**

  ```bash
  cd packages/node && pnpm build:native && pnpm build && pnpm test
  ```

  For Linux (glibc or musl) from a Mac: `scripts/linux-docker.sh [glibc|musl]`.

- **WebAssembly, under Node and in browsers.** Both builds, threaded and
  single-threaded:

  ```bash
  cd packages/web && pnpm build:native && pnpm build && pnpm test
  npx playwright install chromium firefox webkit
  pnpm test:browser
  ```

- **React Native.** The suite runs inside the example app:

  ```bash
  cd packages/react-native && pnpm prebuilt     # XCFramework and Android libraries
  cd examples/react-native
  node scripts/fixture-server.mjs                # optional: enables the http tests
  pnpm ios                                       # or: pnpm android
  ```

  The app shows "Conformance: n/m passed". For an Android emulator run
  `adb reverse tcp:8765 tcp:8765` first. For a phone, start the fixture server
  with `HOST=0.0.0.0` and set `EXPO_PUBLIC_FIXTURE_SERVER=http://<your LAN address>:8765/`.

CI runs Node.js on Linux and macOS, and WebAssembly under Node, Chromium,
Firefox and WebKit. It doesn't run React Native, so say in your PR which
devices or simulators you ran the example on.

## The core's hostile-input and ASan tests

Muxen parses untrusted media, so the core has its own hardening tests
(`core/test/hostile.cpp`):

```bash
core/test/run.sh [name filter]
```

This runs a plain build (under `leaks --atExit` on macOS) and then an
ASan+UBSan build. Both must be clean: no failures, no leaks, no sanitizer
reports. Set `FFB_NO_ASAN=1` to skip the sanitizer build while iterating, but
run the full script before sending a core change. A fix for a crash or memory
bug should add a case to `hostile.cpp` that fails without it.

## Adding a fixture

1. Add the file to `fixtures/media/`. Keep it small (under 1 MB) and focused
   on one thing.
2. If it can be generated, add the `ffmpeg` command to `fixtures/generate.sh`,
   which records exactly how each file was made.
3. Copy it into the React Native example and regenerate its fixture list:

   ```bash
   node examples/react-native/scripts/sync-fixtures.mjs
   ```

4. Use it in `conformance/suite.ts` (or `core/test/hostile.cpp`).

Only add media you made yourself or that is clearly licensed for
redistribution.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) with a scope
  where it helps: `fix(core): …`, `feat(web): …`, `docs(site): …`,
  `test(node): …`, `build: …`.
- Keep commits small and logical: one change each, building and passing on its
  own. Say *why* in the body when it isn't obvious.
- Before opening a PR, run `pnpm build`, `pnpm typecheck` and `pnpm test`, plus
  `pnpm docs:check` and `pnpm docs:build` if you touched the docs.
- "Muxen" is the product name. Use "FFmpeg" only to describe what Muxen is built on.

By contributing you agree that your contribution is licensed under the
project's license, LGPL-2.1-or-later (see [LICENSE](LICENSE) and
[docs/licensing.md](docs/licensing.md)). Everyone taking part is expected to
follow the [Code of Conduct](CODE_OF_CONDUCT.md).
