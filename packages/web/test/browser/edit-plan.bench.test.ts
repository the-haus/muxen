// The reference edit plan (conformance/edit-plan.ts), timed: the WebAssembly
// encoder against WebCodecs, threaded and single-threaded. Skipped unless
// VITE_MUXEN_BENCH=1:
//   VITE_MUXEN_BENCH=1 BROWSERS=chromium pnpm test:browser test/browser/edit-plan.bench.test.ts
// VITE_MUXEN_WASM_BASE=/some/dir/ times another build's WebAssembly encoder too.
import { describe, expect, it } from "vitest";
import { editPlan } from "../../../../conformance/edit-plan.js";
import * as ffmpeg from "../../dist/index.js";
import { harness } from "./harness.js";

const env = (import.meta as unknown as { env: Record<string, string | undefined> }).env;
const RUNS = Number(env.VITE_MUXEN_BENCH_RUNS ?? 3);

function render(hardware?: "prefer") {
  const cube = (rgb: string) => new TextEncoder().encode(`LUT_3D_SIZE 2\n${`${rgb}\n`.repeat(8)}`);
  const files: Record<string, Uint8Array> = {};
  for (const id of editPlan.luts) files[`looks/${id}.cube`] = cube("0.9 0.5 0.2");
  return ffmpeg.transcode({
    inputs: editPlan.inputs.map((i) =>
      i.kind === "clip" ? { input: harness.fixture("h264-aac.mp4"), start: i.startMs / 1000, end: i.endMs / 1000 }
      : i.kind === "photo" ? { input: harness.fixture("still.jpg"), loop: true, fps: 30, duration: (i.endMs - i.startMs) / 1000 }
      : { input: harness.fixture("still.png") }),
    files,
    graph: editPlan.graph,
    map: { video: "[vout]", audio: "[aout]" },
    duration: editPlan.durationMs / 1000,
    video: { codec: "h264", fps: 30, ...(hardware ? { hardware } : {}) },
    audio: { codec: "aac", sampleRate: 48000, channels: 2 },
  });
}

async function time(fn: () => Promise<{ video: { encoder: string | null; frames: number } | null }>) {
  const ts: number[] = [];
  let encoder = "";
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    const r = await fn();
    ts.push(performance.now() - t);
    encoder = r.video!.encoder!;
    expect(r.video!.frames).toBe(264);
  }
  ts.sort((a, b) => a - b);
  return { ms: ts[Math.floor(ts.length / 2)]!, encoder };
}

describe.skipIf(!env.VITE_MUXEN_BENCH)("reference edit plan, 1080×1920, 8.8 s", () => {
  it("times it", async () => {
    const rows: string[] = [`${navigator.userAgent}, ${navigator.hardwareConcurrency} cores, median of ${RUNS}`];
    for (const threads of [true, false]) {
      const label = threads ? "threads" : "single thread";
      if (env.VITE_MUXEN_WASM_BASE) {
        ffmpeg.configure({ threads, wasmBase: new URL(env.VITE_MUXEN_WASM_BASE, location.href).href });
        await ffmpeg.preload();
        const old = await time(() => render());
        rows.push(`${label}: other build, ${old.encoder}: ${(old.ms / 1000).toFixed(1)} s`);
        ffmpeg.configure({ wasmBase: undefined });
      }
      ffmpeg.configure({ threads });
      await ffmpeg.preload();
      const wasm = await time(() => render());
      const wc = await time(() => render("prefer"));
      rows.push(`${label}: ${wasm.encoder} ${(wasm.ms / 1000).toFixed(1)} s → ${wc.encoder} ${(wc.ms / 1000).toFixed(1)} s (${(wasm.ms / wc.ms).toFixed(1)}×)`);
    }
    console.log(rows.join("\n"));
    // Shown even when the reporter hides logs.
    expect.soft(rows.join("\n")).toBe("");
  }, 1_800_000);
});
