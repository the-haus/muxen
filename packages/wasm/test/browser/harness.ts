import { describe, expect, it } from "vitest";
import type { Harness } from "../../../../conformance/suite.js";

const NAMES = [
  "h264-aac.mp4", "moov-at-end.mp4", "iphone-hevc-rotated.mov", "vp9-opus.webm", "av1.mp4", "hdr10-hevc.mp4",
  "two-audio.mkv", "sine.mp3", "stereo.wav", "voice.m4a", "burst.wav", "still.png", "truncated.mp4", "garbage.bin",
];

// Fixtures come from the dev server (publicDir) and are handed over as Files,
// the way a page gets them from an <input type=file>.
const files = new Map<string, File>(
  await Promise.all(
    NAMES.map(async (n) => {
      const r = await fetch(`/${n}`);
      if (!r.ok) throw new Error(`fixture ${n}: HTTP ${r.status}`);
      return [n, new File([await r.blob()], n)] as const;
    }),
  ),
);

export const harness: Harness = {
  describe,
  it,
  expect,
  fixture: (name) => {
    const f = files.get(name);
    if (!f) throw new Error(`fixture ${name} not preloaded`);
    return f;
  },
  url: (name) => new URL(`/${name}`, location.href).href,
  bytes: async (name) => new Uint8Array(await (harness.fixture(name) as File).arrayBuffer()),
};
