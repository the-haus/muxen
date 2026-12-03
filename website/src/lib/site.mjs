// Site-wide navigation shared by the header, the footer and the home page.

/** The base path with a trailing slash ("/" or "/muxen/"). */
export function baseUrl() {
  const b = import.meta.env.BASE_URL;
  return b.endsWith("/") ? b : `${b}/`;
}

/** A site path ("start/node/") under the base. */
export const href = (path) => baseUrl() + path.replace(/^\//, "");

export const REPO = "https://github.com/muxen-dev/muxen";

/** Top navigation: label, target, and the path prefixes that make it current. */
export const NAV = [
  { label: "Docs", path: "start/", match: ["start/", "building/", "faq/", "licensing/"] },
  { label: "Guides", path: "guides/inputs-outputs/", match: ["guides/"] },
  { label: "API", path: "reference/", match: ["reference/"] },
  { label: "Benchmarks", path: "benchmarks/", match: ["benchmarks/"] },
  { label: "Playground", path: "playground/", match: ["playground/"] },
];

export const FOOTER = [
  {
    title: "Start",
    links: [
      ["Overview", "start/"],
      ["Node.js", "start/node/"],
      ["Browsers and bundlers", "start/browser/"],
      ["React Native and Expo", "start/react-native/"],
    ],
  },
  {
    title: "Guides",
    links: [
      ["Transcoding", "guides/transcoding/"],
      ["Thumbnails", "guides/thumbnails/"],
      ["Waveforms", "guides/waveforms/"],
      ["Migrating", "guides/migrating/"],
    ],
  },
  {
    title: "Project",
    links: [
      ["API reference", "reference/"],
      ["Benchmarks", "benchmarks/"],
      ["Licensing", "licensing/"],
      ["FAQ", "faq/"],
    ],
  },
];
