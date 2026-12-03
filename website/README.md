# ffmpeg-bindings documentation site

Astro Starlight. The content is in `src/content/docs/`, code samples in `src/snippets/`
(typechecked against the package sources), the API tables are rendered from
`packages/*/src` at build time (`src/lib/api-model.mjs`), and the playground
(`src/pages/playground.astro`, `src/playground/main.ts`) runs the real `@ffmpeg-bindings/wasm`.

From the repository root (needs the prebuilt modules in `packages/wasm/wasm/`, from
`pnpm build:native` in `packages/wasm`):

```bash
pnpm docs:dev          # http://localhost:4400, cross-origin isolated
pnpm docs:check        # snippets typecheck, every export documented, figures sourced
pnpm docs:build        # → website/dist (fails on broken links)
pnpm docs:preview      # http://localhost:4401
pnpm docs:e2e          # Playwright: every page, the playground isolated and not
pnpm docs:screenshots  # → website/screenshots/
```

## Deploying

`website/dist/` is a static site.

- **Cloudflare Pages / Netlify**: publish `website/dist`. `public/_headers` makes every page
  cross-origin isolated, so the playground runs the threaded build.
- **GitHub Pages** (or any host without custom headers): `coi-serviceworker` adds the headers
  on the playground after one reload. For a project site under a sub-path, build with
  `BASE_PATH=/ffmpeg-bindings/ SITE_URL=https://<owner>.github.io pnpm docs:build`.

`NO_ISOLATION=1` turns the headers off in the dev and preview servers.
`node scripts/serve.mjs [--no-isolation]` serves `dist/` like a static host.
