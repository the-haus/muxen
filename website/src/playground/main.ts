// The playground: the real @muxen/web, in this browser, on the
// visitor's own file or the bundled sample. Nothing is uploaded anywhere.
import {
  capabilities,
  configure,
  FFmpegError,
  preload,
  probe,
  thumbnail,
  transcode,
  waveform,
  type ImageFormat,
  type ProbeResult,
  type TranscodeOptions,
} from "@muxen/web";

const params = new URLSearchParams(location.search);
// ?threads=0 forces the single-threaded build even on an isolated page.
if (params.get("threads") === "0") configure({ threads: false });

const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`playground: no #${id}`);
  return el as T;
};
const state = document.body.dataset;
const BASE = import.meta.env.BASE_URL.endsWith("/") ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;

let source: File | null = null;
let info: ProbeResult | null = null;
let job: AbortController | null = null;
const urls: string[] = [];

function objectUrl(data: Uint8Array, type: string): string {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
  urls.push(url);
  return url;
}

function log(line: string) {
  const el = $("pg-log");
  el.textContent = `${el.textContent ?? ""}${line}\n`;
  el.scrollTop = el.scrollHeight;
}

function describe(e: unknown): string {
  if (e instanceof FFmpegError) return `${e.name} (${e.code}): ${e.message}`;
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
  const t = performance.now();
  try {
    const r = await run();
    log(`${label}: ${(performance.now() - t).toFixed(0)} ms`);
    return r;
  } catch (e) {
    log(`${label} failed: ${describe(e)}`);
    throw e;
  }
}

function setBusy(busy: boolean) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-needs-input]")) b.disabled = busy || !source;
  $<HTMLButtonElement>("pg-cancel").hidden = !busy;
}

// ---------------------------------------------------------------------------
// The engine

async function start() {
  const isolated = globalThis.crossOriginIsolated === true;
  const viaWorker = isolated && !!navigator.serviceWorker?.controller;
  state.isolated = String(isolated);
  const t = performance.now();
  try {
    await preload();
    const caps = await capabilities();
    const loadMs = performance.now() - t;
    state.threads = String(caps.threads === true);
    $("pg-threads").textContent = caps.threads ? "Threads on" : "Single-threaded";
    $("pg-threads").dataset.on = String(!!caps.threads);
    $("pg-env").textContent =
      `FFmpeg ${caps.ffmpeg} · ${caps.license} · ` +
      (caps.threads
        ? `cross-origin isolated (${viaWorker ? "coi-serviceworker" : "response headers"}), threaded build`
        : isolated ? "threads turned off (?threads=0), single-threaded build" : "not cross-origin isolated, single-threaded build") +
      ` · ready in ${loadMs.toFixed(0)} ms`;
    const h264 = caps.encoders.filter((e) => e.codec === "h264").map((e) => e.name);
    log(`engine ready: ${caps.encoders.length} encoders, ${caps.decoders.length} decoders; H.264 encoders: ${h264.join(", ") || "none"}`);
    state.ready = "1";
  } catch (e) {
    $("pg-env").textContent = `The engine didn't start: ${describe(e)}`;
    state.error = describe(e);
  }
}

// ---------------------------------------------------------------------------
// Input

function useFile(f: File) {
  source = f;
  info = null;
  $("pg-file").textContent = `${f.name} · ${bytes(f.size)}`;
  for (const id of ["pg-probe-out", "pg-thumb-meta", "pg-wave-meta", "pg-out-meta"]) $(id).textContent = "";
  $<HTMLImageElement>("pg-thumb").removeAttribute("src");
  $("pg-result").replaceChildren();
  $<HTMLAnchorElement>("pg-download").hidden = true;
  delete state.probe; delete state.thumbnail; delete state.waveform; delete state.transcode;
  $("pg-probe-chips").replaceChildren();
  $("pg-probe-sum").textContent = "";
  for (const id of ["pg-card-probe", "pg-card-thumb", "pg-card-wave", "pg-card-transcode"]) delete $(id).dataset.done;
  const wave = $<HTMLCanvasElement>("pg-wave");
  wave.getContext("2d")?.clearRect(0, 0, wave.width, wave.height);
  $("pg-drop").dataset.done = "";
  setBusy(false);
}

async function useSample() {
  const res = await fetch(`${BASE}samples/sample.mp4`);
  if (!res.ok) throw new Error(`sample: HTTP ${res.status}`);
  useFile(new File([await res.blob()], "sample.mp4", { type: "video/mp4" }));
  log("sample: a 5 s 1280×720 H.264 + AAC clip");
}

// ---------------------------------------------------------------------------
// Jobs

async function runProbe() {
  if (!source) return;
  info = await timed("probe", () => probe(source!));
  $("pg-probe-out").textContent = JSON.stringify(info, null, 2);
  const v = info.video, a = info.audio;
  $("pg-probe-sum").textContent = [
    info.format.name,
    info.duration != null ? `${info.duration.toFixed(2)} s` : "duration unknown",
    v ? `${v.codec} ${v.displayWidth}×${v.displayHeight}${v.frameRate ? ` @ ${v.frameRate.toFixed(2)} fps` : ""}${v.rotation ? `, rotated ${v.rotation}°` : ""}` : "no video",
    a ? `${a.codec} ${a.sampleRate} Hz ${a.channelLayout ?? `${a.channels} ch`}` : "no audio",
  ].join(" · ");
  const chips: [string, string][] = [
    ["container", info.format.name],
    ["duration", info.duration != null ? `${info.duration.toFixed(2)} s` : "unknown"],
  ];
  if (v) chips.push(["video", `${v.codec} ${v.displayWidth}×${v.displayHeight}`]);
  if (v?.frameRate) chips.push(["rate", `${v.frameRate.toFixed(2)} fps`]);
  if (a) chips.push(["audio", `${a.codec} ${(a.sampleRate / 1000).toFixed(1)} kHz`]);
  $("pg-probe-chips").replaceChildren(
    ...chips.map(([k, val]) => {
      const el = document.createElement("span");
      el.className = "pg-chip";
      const b = document.createElement("b");
      b.textContent = k;
      const t = document.createElement("span");
      t.textContent = val;
      el.append(b, t);
      return el;
    }),
  );
  $("pg-card-probe").dataset.done = "";
  state.probe = "done";
}

async function runThumbnail() {
  if (!source) return;
  const at = Number($<HTMLInputElement>("pg-thumb-at").value);
  const format = $<HTMLSelectElement>("pg-thumb-format").value as ImageFormat;
  const representative = $<HTMLInputElement>("pg-thumb-rep").checked;
  const t = await timed("thumbnail", () =>
    thumbnail(source!, { ...(representative ? { representative: true } : { at }), width: 640, format }),
  );
  $<HTMLImageElement>("pg-thumb").src = objectUrl(t.data, t.mimeType);
  $("pg-thumb-meta").textContent = `${t.width}×${t.height} ${t.format} · ${bytes(t.data.length)} · frame at ${t.time?.toFixed(2) ?? "–"} s`;
  $("pg-card-thumb").dataset.done = "";
  state.thumbnail = `${t.width}x${t.height}`;
}

function drawWaveform(peaks: Float32Array, rms: Float32Array) {
  const c = $<HTMLCanvasElement>("pg-wave");
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  c.width = Math.round(w * dpr);
  c.height = Math.round(h * dpr);
  const g = c.getContext("2d")!;
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  // Peaks behind in the neutral line colour, RMS in front in the brand ramp.
  const soft = v("--mx-border-strong", "#2a373e");
  const ramp = g.createLinearGradient(0, 0, w, 0);
  ramp.addColorStop(0, v("--mx-mint", "#2df0b0"));
  ramp.addColorStop(0.5, v("--mx-teal", "#14c9c2"));
  ramp.addColorStop(1, v("--mx-sky", "#1fa4f0"));
  const step = w / peaks.length;
  const mid = h / 2;
  // Drawn normalised to the loudest peak, so quiet audio still reads; the figures stay raw.
  let loudest = 0;
  for (const p of peaks) loudest = Math.max(loudest, p);
  const scale = (mid * 0.95) / Math.max(loudest, 1e-3);
  const bw = Math.max(1, step - 1);
  const bar = (x: number, half: number) => {
    const r = Math.min(bw / 2, half, 2);
    g.beginPath();
    g.roundRect(x, mid - half, bw, half * 2, r);
    g.fill();
  };
  g.fillStyle = soft;
  for (let i = 0; i < peaks.length; i++) bar(i * step, Math.max(1, peaks[i]! * scale));
  g.fillStyle = ramp;
  for (let i = 0; i < rms.length; i++) bar(i * step, Math.max(1, rms[i]! * scale));
}

async function runWaveform() {
  if (!source) return;
  const buckets = Math.max(16, Math.round($("pg-wave").clientWidth / 3));
  const w = await timed("waveform", () => waveform(source!, { buckets }));
  drawWaveform(w.peaks, w.rms);
  let loudest = 0;
  for (const p of w.peaks) loudest = Math.max(loudest, p);
  $("pg-wave-meta").textContent = `${w.peaks.length} buckets over ${w.duration.toFixed(2)} s · ${w.sampleRate} Hz, ${w.channels} ch · loudest peak ${loudest.toFixed(2)}`;
  $("pg-card-wave").dataset.done = "";
  state.waveform = String(w.peaks.length);
}

const TARGETS: Record<string, Pick<TranscodeOptions, "format" | "video" | "audio">> = {
  "mp4-h264": { format: "mp4", video: { codec: "h264" }, audio: { codec: "aac" } },
  "webm-vp9": { format: "webm", video: { codec: "vp9" }, audio: { codec: "opus" } },
  "webm-vp8": { format: "webm", video: { codec: "vp8" }, audio: { codec: "opus" } },
  gif: { format: "gif", video: { codec: "gif" }, audio: false },
  "m4a-aac": { format: "m4a", video: false, audio: { codec: "aac" } },
  "ogg-opus": { format: "ogg", video: false, audio: { codec: "opus" } },
  mp3: { format: "mp3", video: false, audio: { codec: "mp3" } },
};

async function runTranscode() {
  if (!source) return;
  const target = TARGETS[$<HTMLSelectElement>("pg-target").value]!;
  const maxSize = Number($<HTMLSelectElement>("pg-maxsize").value);
  const quality = Number($<HTMLInputElement>("pg-quality").value);
  const preset = $<HTMLSelectElement>("pg-preset").value as "fastest" | "fast" | "balanced";
  const start = $<HTMLInputElement>("pg-start").value.trim();
  const end = $<HTMLInputElement>("pg-end").value.trim();
  const video = target.video && typeof target.video === "object"
    ? { ...target.video, quality, preset, ...(maxSize > 0 ? { maxSize } : {}), ...(target.format === "gif" ? { fps: 12 } : {}) }
    : target.video;
  const options: TranscodeOptions = {
    ...target,
    ...(video !== undefined ? { video } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
  };
  $("pg-options").textContent = `transcode(file, ${JSON.stringify(options, null, 2)})`;

  job = new AbortController();
  const bar = $<HTMLProgressElement>("pg-progress");
  bar.value = 0;
  setBusy(true);
  try {
    const r = await timed("transcode", () =>
      transcode(source!, {
        ...options,
        signal: job!.signal,
        onProgress: (p) => {
          if (p.ratio >= 0) bar.value = p.ratio;
          $("pg-progress-text").textContent =
            `${p.ratio >= 0 ? Math.round(p.ratio * 100) : "?"} % · ${p.time.toFixed(1)} s · ${p.fps.toFixed(0)} fps · ${p.speed.toFixed(1)}× · ${bytes(p.bytes)}`;
        },
      }),
    );
    bar.value = 1;
    const url = objectUrl(r.data!, r.mimeType);
    const kind = r.mimeType.split("/")[0];
    const el = kind === "image" ? document.createElement("img") : document.createElement(r.video ? "video" : "audio");
    el.id = "pg-result-media";
    el.setAttribute("src", url);
    if (el instanceof HTMLMediaElement) { el.controls = true; el.muted = true; el.loop = true; }
    if (el instanceof HTMLVideoElement) el.playsInline = true;
    $("pg-result").replaceChildren(el);
    const ext = { mp4: "mp4", webm: "webm", gif: "gif", ipod: "m4a", ogg: "ogg", mp3: "mp3" }[r.format] ?? r.format;
    const a = $<HTMLAnchorElement>("pg-download");
    a.href = url;
    a.download = `${source.name.replace(/\.[^.]+$/, "")}-out.${ext}`;
    a.textContent = `Download ${a.download} (${bytes(r.size)})`;
    a.hidden = false;
    const v = r.video, au = r.audio;
    $("pg-out-meta").textContent = [
      `${r.format} · ${r.duration.toFixed(2)} s · ${bytes(r.size)}`,
      v ? `video: ${v.copied ? "copied" : `${v.encoder}${v.hardware ? " (hardware)" : ""}`} ${v.width}×${v.height} ${v.frames} frames` : null,
      au ? `audio: ${au.copied ? "copied" : au.encoder} ${au.sampleRate} Hz ${au.channels} ch` : null,
      `${r.elapsed.toFixed(2)} s, ${r.speed.toFixed(1)}× real time`,
    ].filter(Boolean).join(" · ");
    $("pg-card-transcode").dataset.done = "";
    state.transcode = `${r.format}:${v ? `${v.width}x${v.height}` : "audio"}:${r.size}`;
  } finally {
    job = null;
    setBusy(false);
  }
}

async function guarded(fn: () => Promise<void>) {
  setBusy(true);
  try {
    await fn();
  } catch (e) {
    state.error = describe(e);
  } finally {
    setBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Wiring

$<HTMLInputElement>("pg-input").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) useFile(f);
});
const drop = $("pg-drop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.dataset.over = "1"; });
drop.addEventListener("dragleave", () => { delete drop.dataset.over; });
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  delete drop.dataset.over;
  const f = e.dataTransfer?.files[0];
  if (f) useFile(f);
});
$("pg-sample").addEventListener("click", () => void guarded(useSample));
$("pg-run-probe").addEventListener("click", () => void guarded(runProbe));
$("pg-run-thumb").addEventListener("click", () => void guarded(runThumbnail));
$("pg-run-wave").addEventListener("click", () => void guarded(runWaveform));
$("pg-run-transcode").addEventListener("click", () => void guarded(runTranscode));
async function runAll() {
  await runProbe();
  await runThumbnail();
  if (info?.audio) await runWaveform();
  await runTranscode();
}
$("pg-run-all").addEventListener("click", () => void guarded(runAll));
$("pg-cancel").addEventListener("click", () => job?.abort());
$<HTMLInputElement>("pg-quality").addEventListener("input", (e) => {
  $("pg-quality-v").textContent = (e.target as HTMLInputElement).value;
});
addEventListener("pagehide", () => { for (const u of urls) URL.revokeObjectURL(u); });

setBusy(false);
// ?run: loads the sample and runs every step, for a link that shows it working.
void start().then(async () => {
  if (!params.has("run")) return;
  await guarded(useSample);
  await guarded(runAll);
  $("pg-card-transcode").scrollIntoView({ block: "center" });
});
