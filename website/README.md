# Muxen documentation site

Astro Starlight as the engine (routing, sidebar, Pagefind search, table of contents,
expressive-code, link validation), with the look replaced: `src/styles/theme.css` is the
design system and `src/components/overrides/` replace Starlight's header, theme switch,
page title, table of contents, pagination, footer and home hero. The home page sections are
in `src/components/home/`, the mark in `src/assets/logo.svg` (also `public/favicon.svg`),
the wordmark in `src/assets/wordmark.svg`. The content is in `src/content/docs/`, code samples in `src/snippets/`
(typechecked against the package sources), the API tables are rendered from
`packages/*/src` at build time (`src/lib/api-model.mjs`), and the playground
(`src/pages/playground.astro`, `src/playground/main.ts`) runs the real `@muxen/web`.

From the repository root (needs the prebuilt modules in `packages/web/wasm/`, from
`pnpm build:native` in `packages/web`):

```bash
pnpm docs:dev          # http://localhost:4400, cross-origin isolated
pnpm docs:check        # snippets typecheck, every export documented, figures sourced
pnpm docs:build        # → website/dist (fails on broken links)
pnpm docs:preview      # http://localhost:4401
pnpm docs:e2e          # Playwright: every page, the playground isolated and not
pnpm docs:screenshots  # → website/screenshots/ (light + dark × desktop, tablet, phone)
```

## Deploying

`website/dist/` is a static site.

- **Cloudflare Pages / Netlify**: publish `website/dist`. `public/_headers` makes every page
  cross-origin isolated, so the playground runs the threaded build.
- **GitHub Pages** (or any host without custom headers): `coi-serviceworker` adds the headers
  on the playground after one reload. For a project site under a sub-path, build with
  `BASE_PATH=/muxen/ SITE_URL=https://<owner>.github.io pnpm docs:build`.

`NO_ISOLATION=1` turns the headers off in the dev and preview servers.
`node scripts/serve.mjs [--no-isolation]` serves `dist/` like a static host.

## Design notes

- Colours: the brand ramp is mint `#2df0b0` → teal `#14c9c2` → sky `#1fa4f0`, the same in
  both schemes; amber `#ffb547` is the playhead, used once per view. Surfaces and text are
  `--mx-*` tokens in `theme.css`, set per scheme and mapped onto Starlight's `--sl-*`.
- Type: the system UI stack and the system monospace (no web fonts to load).
- Tables in Markdown are wrapped in `<div class="mx-table">` by `overrides/MarkdownContent.astro`.
- Motion respects `prefers-reduced-motion` (the hero's playhead rests mid-clip).
