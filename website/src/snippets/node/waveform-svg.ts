import { writeFile } from "node:fs/promises";
import { waveform } from "@ffmpeg-bindings/node";
// ---cut---
/** A waveform as an SVG file: one path for the peaks, one for the loudness. */
async function waveformSvg(path: string, width = 800, height = 120): Promise<string> {
  const { peaks, rms } = await waveform(path, { buckets: width / 2 });
  const mid = height / 2;
  const bars = (values: Float32Array) =>
    Array.from(values, (v, i) => {
      const h = Math.max(0.5, v * mid);
      return `M${i * 2} ${(mid - h).toFixed(1)}v${(h * 2).toFixed(1)}`;
    }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
  <path d="${bars(peaks)}" stroke="#a6f0cf" stroke-width="1.5"/>
  <path d="${bars(rms)}" stroke="#1aa874" stroke-width="1.5"/>
</svg>`;
}

await writeFile("episode.svg", await waveformSvg("episode.m4a"));
