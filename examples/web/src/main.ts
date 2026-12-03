import { capabilities, preload, probe, thumbnail, transcode, waveform } from "@muxen/muxen";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = (line: string) => { $("log").textContent += line + "\n"; };
const timed = async <T>(label: string, p: Promise<T>) => {
  const t = performance.now();
  const r = await p;
  log(`${label}: ${(performance.now() - t).toFixed(0)} ms`);
  return r;
};

preload().then(async () => {
  const caps = await capabilities();
  $("env").textContent = `FFmpeg ${caps.ffmpeg} · ${crossOriginIsolated ? "threads on" : "single-threaded"} · ${caps.license}`;
  if (params.has("run")) $("sample").click();
});

async function run(file: File) {
  $("log").textContent = "";
  ($("progress") as HTMLProgressElement).value = 0;
  try {
    const info = await timed("probe", probe(file));
    log(JSON.stringify({ duration: info.duration, video: info.video && `${info.video.codec} ${info.video.width}×${info.video.height}`, audio: info.audio?.codec }));

    const thumb = await timed("thumbnail", thumbnail(file, { width: 640, format: "webp" }));
    ($("thumb") as HTMLImageElement).src = URL.createObjectURL(new Blob([thumb.data as BlobPart], { type: thumb.mimeType }));

    if (info.audio) {
      const w = await timed("waveform", waveform(file, { buckets: 700 }));
      const c = $("wave") as HTMLCanvasElement;
      const g = c.getContext("2d")!;
      g.fillStyle = "#7c5cff";
      w.peaks.forEach((p, i) => { const h = Math.max(1, p * c.height); g.fillRect(i * 2, (c.height - h) / 2, 1.5, h); });
    }

    const out = await timed("transcode", transcode(file, {
      video: { codec: "h264", maxSize: 640 },
      onProgress: (p) => { ($("progress") as HTMLProgressElement).value = p.ratio; },
    }));
    log(`→ ${out.video?.encoder} ${out.video?.width}×${out.video?.height}, ${(out.size / 1024).toFixed(0)} KB`);
    ($("out") as HTMLVideoElement).src = URL.createObjectURL(new Blob([out.data as BlobPart], { type: out.mimeType }));
    document.body.dataset.done = "1";
  } catch (e) {
    log(`error: ${(e as Error).message}`);
    document.body.dataset.error = (e as Error).message;
  }
  void report();
}

// ?run: runs the sample on load; ?report: then POSTs what happened to /__report
// (for browsers no test driver reaches, such as Safari on an iOS simulator or phone).
const params = new URLSearchParams(location.search);
async function report() {
  if (!params.has("report")) return;
  const body = { env: $("env").textContent, ua: navigator.userAgent, isolated: crossOriginIsolated,
    done: !!document.body.dataset.done, error: document.body.dataset.error ?? null, log: $("log").textContent };
  await fetch("/__report", { method: "POST", body: JSON.stringify(body) }).catch(() => {});
}

$("file").addEventListener("change", (e) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) void run(f); });
$("sample").addEventListener("click", async () => {
  const blob = await (await fetch("/sample.mp4")).blob();
  void run(new File([blob], "sample.mp4", { type: "video/mp4" }));
});
