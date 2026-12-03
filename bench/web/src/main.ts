// ffmpeg-bindings (wasm) vs ffmpeg.wasm, on the same file, in the same page.
import * as ffb from "@ffmpeg-bindings/wasm";
import { FFmpeg } from "@ffmpeg/ffmpeg";

const RUNS = 5;
const mt = crossOriginIsolated;
const out = document.getElementById("out")!;

function median(xs: number[]) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; }
async function time(fn: () => Promise<unknown>, label = "") {
  console.log("step", label);
  await fn(); // warm
  const ts: number[] = [];
  for (let i = 0; i < RUNS; i++) { const t = performance.now(); await fn(); ts.push(performance.now() - t); }
  return median(ts);
}

async function main() {
  const data = new Uint8Array(await (await fetch("/clip.mp4")).arrayBuffer());
  const file = new File([data], "clip.mp4", { type: "video/mp4" });

  // ffmpeg.wasm: the core is loaded from the page's origin (copied to public/ by run.mjs).
  const base = mt ? "/core-mt/" : "/core/";
  let fw = new FFmpeg();
  const fwLog = (f: FFmpeg) => f.on("log", ({ message }) => console.log("[ffmpeg.wasm]", message));
  fwLog(fw);
  const loadFw = () => fw.load({ coreURL: base + "ffmpeg-core.js", wasmURL: base + "ffmpeg-core.wasm", ...(mt ? { workerURL: base + "ffmpeg-core.worker.js" } : {}) });
  let t = performance.now();
  await loadFw();
  const fwLoad = performance.now() - t;
  console.log("ffmpeg.wasm loaded", fwLoad);
  ffb.configure({ threads: mt });
  t = performance.now();
  await ffb.preload();
  const ffbLoad = performance.now() - t;
  console.log("ffb loaded", ffbLoad);

  // ffmpeg.wasm needs the file in its in-memory filesystem first: counted, as an app must do it.
  // A job that doesn't finish in a minute is reported as such; the core is restarted.
  // ffmpeg.wasm's threaded core deadlocks when FFmpeg picks its own thread
  // counts (its pthread pool is fixed): give it explicit ones, its documented workaround.
  const fwThreads = mt ? ["-threads", String(Math.min(navigator.hardwareConcurrency || 4, 4))] : [];
  let hung = false;
  const fwRun = async (args: string[], outName: string) => {
    if (hung) throw new Error("hung");
    await fw.writeFile("in.mp4", data.slice());
    console.log("ffmpeg.wasm exec", args.join(" "));
    const timeout = new Promise<number>((r) => setTimeout(() => r(-999), 60_000));
    const code = await Promise.race([fw.exec(["-v", new URLSearchParams(location.search).get("job") ? "info" : "error", ...fwThreads, "-i", "in.mp4", ...args, ...fwThreads, outName]), timeout]);
    if (code === -999) {
      hung = true;
      fw.terminate();
      fw = new FFmpeg();
      fwLog(fw);
      await loadFw();
      throw new Error("hung");
    }
    if (code !== 0) throw new Error(`ffmpeg.wasm exited with ${code}: ${args.join(" ")}`);
    const r = await fw.readFile(outName);
    await fw.deleteFile("in.mp4");
    await fw.deleteFile(outName);
    return r;
  };
  // ffmpeg.wasm's outcome per job: a time, "hung" (no result in a minute) or the error it died with.
  const fwTime = async (fn: () => Promise<unknown>): Promise<number | string> => {
    hung = false;
    try {
      return await time(fn);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      console.log("ffmpeg.wasm failed:", msg, e);
      if (msg !== "hung") {
        // A crashed core is unusable: start a fresh one for the next job.
        try { fw.terminate(); } catch {}
        fw = new FFmpeg();
        fwLog(fw);
        await loadFw();
      }
      return msg === "hung" ? "hung" : "crashed: " + msg;
    }
  };
  const only = new URLSearchParams(location.search).get("job");

  const rows: [string, number, number | string][] = [];
  if (!only || "load (compile + start)".includes(only)) rows.push(["load (compile + start)", ffbLoad, fwLoad]);
  if (!only || "thumbnail 320 px JPEG".includes(only)) rows.push(["thumbnail 320 px JPEG", await time(() => ffb.thumbnail(file, { at: 2, width: 320 })),
    await fwTime(() => fwRun(["-ss", "2", "-frames:v", "1", "-vf", "scale=320:-2", "-f", "mjpeg"], "t.jpg"))]);
  if (!only || "remux to MP4".includes(only)) rows.push(["remux to MP4", await time(() => ffb.remux(file, { format: "mp4" })),
    await fwTime(() => fwRun(["-c", "copy", "-movflags", "faststart"], "r.mp4"))]);
  if (!only || "→ 360p VP9 + Opus (realtime)".includes(only)) rows.push(["→ 360p VP9 + Opus (realtime)", await time(() => ffb.transcode(file, { format: "webm", video: { codec: "vp9", maxSize: 640, preset: "fast" }, audio: { codec: "opus" } })),
    await fwTime(() => fwRun(["-vf", "scale=640:-2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "7", "-row-mt", "1", "-c:a", "libopus"], "v.webm"))]);
  if (!only || "→ 360p H.264 + AAC (fastest)".includes(only)) rows.push(["→ 360p H.264 + AAC (fastest)", await time(() => ffb.transcode(file, { video: { codec: "h264", maxSize: 640, preset: "fastest" } })),
    await fwTime(() => fwRun(["-vf", "scale=640:-2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac"], "h.mp4"))]);
  if (!only || "→ 360p VP9 + Opus (realtime, no row-mt)".includes(only)) rows.push(["→ 360p VP9 + Opus (realtime, no row-mt)", await time(() => ffb.transcode(file, { format: "webm", video: { codec: "vp9", maxSize: 640, preset: "fast" }, audio: { codec: "opus" } })),
    await fwTime(() => fwRun(["-vf", "scale=640:-2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "7", "-c:a", "libopus"], "v2.webm"))]);
  if (!only || "audio → Opus".includes(only)) rows.push(["audio → Opus", await time(() => ffb.transcode(file, { format: "ogg", audio: { codec: "opus" }, video: false })),
    await fwTime(() => fwRun(["-vn", "-c:a", "libopus"], "a.ogg"))]);

  (window as any).result = { mt, rows };
  out.textContent = JSON.stringify((window as any).result, null, 1);
}
main().catch((e) => { (window as any).result = { error: String(e?.stack ?? e) }; out.textContent = String(e); });
