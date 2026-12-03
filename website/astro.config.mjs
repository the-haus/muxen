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
      logo: { src: "./src/assets/logo.svg", replacesTitle: false },
      favicon: "/favicon.svg",
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/muxen-dev/muxen" }],
      editLink: { baseUrl: "https://github.com/muxen-dev/muxen/edit/main/website/" },
      lastUpdated: false,
      customCss: ["./src/styles/theme.css"],
      components: {
        Footer: "./src/components/Footer.astro",
      },
      expressiveCode: {
        themes: ["github-dark-default", "github-light-default"],
        styleOverrides: { borderRadius: "0.6rem", codeFontSize: "0.85rem" },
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
