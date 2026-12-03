## What and why

<!-- What this changes, and the problem it solves. Link the issue: "Fixes #123". -->

## Tested on

- [ ] Node.js (`packages/node`: `pnpm test`)
- [ ] WebAssembly under Node (`packages/web`: `pnpm test`)
- [ ] WebAssembly in browsers (`packages/web`: `pnpm test:browser`)
- [ ] React Native example: <!-- device or simulator, iOS/Android -->
- [ ] Core hardening (`core/test/run.sh`), for core changes
- [ ] Docs (`pnpm docs:check && pnpm docs:build`), for docs changes

## Checklist

- [ ] Conventional, small commits
- [ ] A test or fixture covers the change (a fix comes with a test that fails without it)
- [ ] `CHANGELOG.md` updated for user-visible changes
