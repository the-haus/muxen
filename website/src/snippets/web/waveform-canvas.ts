import { waveform } from "@ffmpeg-bindings/ffmpeg";
// ---cut---
/** Draws peaks (light) and loudness (solid) as mirrored bars, sharp on any screen. */
async function drawWaveform(source: File, canvas: HTMLCanvasElement) {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = Math.round(width * dpr);   // the backing store in device pixels…
  canvas.height = Math.round(height * dpr);
  const g = canvas.getContext("2d")!;
  g.scale(dpr, dpr);                        // …drawn in CSS pixels

  const bar = 2, gap = 1;                   // one bucket per 3 CSS pixels
  const { peaks, rms } = await waveform(source, { buckets: Math.floor(width / (bar + gap)) });

  const mid = height / 2;
  peaks.forEach((peak, i) => {
    const x = i * (bar + gap);
    const p = Math.max(1, peak * mid);      // at least a hairline for silence
    const r = Math.max(1, rms[i]! * mid);
    g.fillStyle = "#a6f0cf";
    g.fillRect(x, mid - p, bar, p * 2);
    g.fillStyle = "#1aa874";
    g.fillRect(x, mid - r, bar, r * 2);
  });
}

await drawWaveform(file, canvas);
