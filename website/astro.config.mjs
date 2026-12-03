// @ts-check
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import starlightLinksValidator from "starlight-links-validator";

// Deploying under a sub-path (a GitHub Pages project site): BASE_PATH=/muxen/.
// Astro prefixes its own URLs; scripts/rebase.mjs prefixes the links written in the content.
const base = process.env.BASE_PATH ?? "/";
const site = process.env.SITE_URL ?? "https://muxen.dev";

// Cross-origin isolation, so the playground gets the threaded build in dev and preview.
// Static hosts get the same headers from public/_headers, or coi-serviceworker.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};
const headers = process.env.NO_ISOLATION ? {} : isolation;

export default defineConfig({
  ...(site ? { site } : {}),
  base,
  trailingSlash: "always",
  server: { port: 4400, headers },
  integrations: [
    starlight({
      title: "Muxen",
      description:
        "One FFmpeg API for web, React Native and Node. Muxen gives you one typed TypeScript API over FFmpeg for Node.js, browsers (WebAssembly) and React Native.",
      favicon: "/favicon.svg",
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/muxen-dev/muxen" }],
      editLink: { baseUrl: "https://github.com/muxen-dev/muxen/edit/main/website/" },
      lastUpdated: false,
      customCss: ["./src/styles/theme.css"],
      // Starlight is the engine (routing, sidebar, Pagefind search, table of contents,
      // expressive-code); the look is ours: src/styles/theme.css and these overrides.
      components: {
        Header: "./src/components/overrides/Header.astro",
        ThemeSelect: "./src/components/overrides/ThemeSelect.astro",
        Hero: "./src/components/overrides/Hero.astro",
        PageTitle: "./src/components/overrides/PageTitle.astro",
        ContentPanel: "./src/components/overrides/ContentPanel.astro",
        MarkdownContent: "./src/components/overrides/MarkdownContent.astro",
        TableOfContents: "./src/components/overrides/TableOfContents.astro",
        Pagination: "./src/components/overrides/Pagination.astro",
        Footer: "./src/components/overrides/Footer.astro",
      },
      expressiveCode: {
        themes: ["github-dark-default", "github-light-default"],
        useStarlightUiThemeColors: false,
        styleOverrides: {
          borderRadius: "0.85rem",
          borderColor: "var(--mx-border)",
          codeFontFamily: "var(--__sl-font-mono)",
          codeFontSize: "0.84rem",
          codeLineHeight: "1.7",
          codePaddingBlock: "1rem",
          codePaddingInline: "1.15rem",
          codeBackground: "var(--mx-code-bg)",
          uiFontFamily: "var(--__sl-font)",
          uiFontSize: "0.8rem",
          focusBorder: "var(--mx-accent)",
          scrollbarThumbColor: "var(--mx-border-strong)",
          scrollbarThumbHoverColor: "var(--mx-faint)",
          frames: {
            shadowColor: "transparent",
            editorBackground: "var(--mx-code-bg)",
            editorTabBarBackground: "var(--mx-code-head)",
            editorTabBarBorderColor: "var(--mx-border)",
            editorTabBarBorderBottomColor: "var(--mx-border)",
            editorActiveTabBackground: "var(--mx-code-bg)",
            editorActiveTabForeground: "var(--mx-fg)",
            editorActiveTabBorderColor: "transparent",
            editorActiveTabIndicatorTopColor: "transparent",
            editorActiveTabIndicatorBottomColor: "var(--mx-accent)",
            editorActiveTabIndicatorHeight: "2px",
            terminalBackground: "var(--mx-code-bg)",
            terminalTitlebarBackground: "var(--mx-code-head)",
            terminalTitlebarForeground: "var(--mx-muted)",
            terminalTitlebarBorderBottomColor: "var(--mx-border)",
            terminalTitlebarDotsForeground: "var(--mx-border-strong)",
            terminalTitlebarDotsOpacity: "1",
            inlineButtonBackground: "var(--mx-surface-2)",
            inlineButtonForeground: "var(--mx-fg)",
            inlineButtonBorder: "var(--mx-border-strong)",
            inlineButtonBackgroundIdleOpacity: "0.6",
            inlineButtonBackgroundHoverOrFocusOpacity: "1",
            tooltipSuccessBackground: "var(--mx-accent)",
            tooltipSuccessForeground: "var(--mx-ink)",
          },
          textMarkers: {
            markBackground: "rgb(45 240 176 / 0.12)",
            markBorderColor: "var(--mx-accent)",
          },
        },
      },
      // The playground is a custom page the validator can't see; scripts/e2e.mjs loads it.
      // Under a BASE_PATH the content links get their prefix afterwards (scripts/rebase.mjs),
      // so they're validated in the root build, which `pnpm docs:build` is.
      plugins: base === "/" ? [starlightLinksValidator({ errorOnLocalLinks: true, exclude: ["/playground/", "/playground/**"] })] : [],
      sidebar: [
        {
          label: "Getting started",
          items: [
            { label: "Overview", slug: "start" },
            { label: "Node.js", slug: "start/node" },
            { label: "Browsers and bundlers", slug: "start/browser" },
            { label: "React Native and Expo", slug: "start/react-native" },
          ],
        },
        {
          label: "Guides",
          items: [
            { label: "Inputs and outputs", slug: "guides/inputs-outputs" },
            { label: "Transcoding", slug: "guides/transcoding" },
            { label: "Thumbnails and posters", slug: "guides/thumbnails" },
            { label: "Waveforms", slug: "guides/waveforms" },
            { label: "Frames and samples", slug: "guides/frames-samples" },
            { label: "Progress, cancelling, errors", slug: "guides/progress-errors" },
            { label: "Untrusted uploads", slug: "guides/untrusted-uploads" },
            { label: "Performance tips", slug: "guides/performance" },
            { label: "Browser threads and isolation", slug: "guides/browser-threads" },
            { label: "React Native specifics", slug: "guides/react-native" },
            { label: "Migrating", slug: "guides/migrating" },
          ],
        },
        {
          label: "API reference",
          items: [
            { label: "Overview", slug: "reference" },
            { label: "probe", slug: "reference/probe" },
            { label: "transcode and friends", slug: "reference/transcode" },
            { label: "thumbnail, thumbnails", slug: "reference/thumbnail" },
            { label: "waveform", slug: "reference/waveform" },
            { label: "frames, samples", slug: "reference/frames-samples" },
            { label: "capabilities", slug: "reference/capabilities" },
            { label: "Inputs and outputs", slug: "reference/io" },
            { label: "Job options and time", slug: "reference/jobs" },
            { label: "Errors", slug: "reference/errors" },
            { label: "Presets", slug: "reference/presets" },
            { label: "Engine-specific exports", slug: "reference/engines" },
            { label: "Engine interface (advanced)", slug: "reference/internals" },
          ],
        },
        {
          label: "More",
          items: [
            { label: "Playground", link: "/playground/" },
            { label: "Benchmarks", slug: "benchmarks" },
            { label: "Licensing", slug: "licensing" },
            { label: "Building from source", slug: "building" },
            { label: "FAQ and troubleshooting", slug: "faq" },
          ],
        },
      ],
    }),
  ],
  vite: {
    worker: { format: "es" },
    optimizeDeps: { exclude: ["@muxen/web", "@muxen/core"] },
    preview: { headers },
  },
});
