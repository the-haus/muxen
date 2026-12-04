import type { Api } from "@muxen/react-native";
import { editPlan } from "../../../conformance/edit-plan";
import { loadFixtures } from "./fixtures";

export interface BenchRun {
  clip: string;
  hardware: "off" | "prefer";
  ms: number;
  frames: number | undefined;
  decoders: string[];
}

const cube = (rgb: string) => new TextEncoder().encode(`LUT_3D_SIZE 2\n${`${rgb}\n`.repeat(8)}`);

/**
 * The editor's plan (conformance/edit-plan.ts), rendered with software and
 * platform decoding in turn, `rounds` times each: the before and after of
 * hardware decoding. Clips: the suite's 720p H.264, and the 4K HEVC HLG clip
 * phones record, looped to the plan's lengths.
 */
export async function benchPlan(api: Api, rounds: number, onRun: (r: BenchRun) => void): Promise<BenchRun[]> {
  const files = await loadFixtures();
  const luts: Record<string, Uint8Array> = {};
  for (const id of editPlan.luts) luts[`looks/${id}.cube`] = cube("0.9 0.5 0.2");
  const runs: BenchRun[] = [];
  for (const [clip, loop] of [["h264-aac.mp4", false], ["iphone-4k-hevc-hlg.mov", true]] as const) {
    for (let i = 0; i < rounds; i++) {
      for (const hardware of ["off", "prefer"] as const) {
        const t0 = Date.now();
        const r = await api.transcode({
          inputs: editPlan.inputs.map((x) =>
            x.kind === "clip"
              ? loop ? { input: files[clip]!, loop: true, duration: (x.endMs - x.startMs) / 1000 } : { input: files[clip]!, start: x.startMs / 1000, end: x.endMs / 1000 }
            : x.kind === "photo" ? { input: files["still.jpg"]!, loop: true, fps: 30, duration: (x.endMs - x.startMs) / 1000 }
            : { input: files["still.png"]! }),
          files: luts,
          graph: editPlan.graph,
          map: { video: "[vout]", audio: "[aout]" },
          duration: editPlan.durationMs / 1000,
          video: { codec: "h264", fps: 30, preset: "fastest" },
          audio: { codec: "aac", sampleRate: 48000, channels: 2 },
          decode: { hardware },
        });
        const run: BenchRun = {
          clip, hardware, ms: Date.now() - t0, frames: r.video?.frames,
          decoders: r.decoders.filter((d) => d.type === "video").map((d) => `${d.decoder}${d.fellBack ? " (fell back)" : ""}`),
        };
        runs.push(run);
        onRun(run);
      }
    }
  }
  return runs;
}
