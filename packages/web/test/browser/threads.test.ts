import { expect, it } from "vitest";
import { conformance } from "../../../../conformance/suite.js";
import * as ffmpeg from "../../dist/index.js";
import { harness } from "./harness.js";

it("is cross-origin isolated, so threads are on", () => {
  expect(globalThis.crossOriginIsolated).toBe(true);
});
ffmpeg.configure({ threads: true });
conformance(ffmpeg.default, harness);
