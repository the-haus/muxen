import { describe, expect, it } from "vitest";
import type { Harness } from "../../../../conformance/suite.js";

// Every fixture in fixtures/media, listed at build time (nothing is imported:
// the files themselves come from the dev server).
const NAMES = Object.keys(import.meta.glob("../../../../fixtures/media/*", { query: "?url" })).map((p) => p.split("/").pop()!);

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
