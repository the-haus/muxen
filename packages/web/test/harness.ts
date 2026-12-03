import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Harness } from "../../../conformance/suite.js";
import { rangeServer } from "../../../conformance/range-server.js";

const media = join(__dirname, "../../../fixtures/media");
const server = await rangeServer(media);

export const harness: Harness = {
  describe,
  it,
  expect,
  fixture: (name) => join(media, name),
  bytes: async (name) => new Uint8Array(await readFile(join(media, name))),
  url: server.url,
};
