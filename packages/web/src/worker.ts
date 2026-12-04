/**
 * The host worker: owns one WebAssembly instance and runs jobs on it.
 *
 * With threads (the -mt module) every job runs on its own pthread and this
 * worker only dispatches, so several jobs share one instance and one heap,
 * and a job is cancelled by setting a flag. Without threads (-st) a job runs
 * here and blocks this worker until it ends; the main thread keeps a pool of
 * these workers and cancels a job by terminating its worker.
 *
 * Inputs are read synchronously from here, which the core needs: a Blob
 * through FileReaderSync, http(s) through synchronous range XHRs, bytes from
 * memory. Never copied whole into the heap.
 *
 * @module
 */

/// <reference lib="webworker" />

import type { ToWorker, FromWorker, WorkerInput, WorkerJob, WorkerOutput } from "./protocol.js";

type Module = {
  _ffb_start(kind: number, inputs: number, output: number, options: number, job: number): number;
  _ffb_cancel(id: number): void;
  _ffb_reader_open(kind: number, input: number, options: number, job: number): number;
  _ffb_reader_next(id: number): void;
  _ffb_reader_close(id: number): void;
  _ffb_session_open(inputs: number, output: number, options: number, job: number): number;
  _ffb_session_next(id: number): void;
  _ffb_session_packet(id: number, data: number, size: number, timestamp: number, keyframe: number, config: number, configSize: number): void;
  _ffb_session_finish(id: number, encoder: number, hardware: number): void;
  _ffb_session_close(id: number): void;
  _ffb_malloc(n: number): number;
  _ffb_capabilities(): number;
  _ffb_version(): number;
  /** Absent from modules built before it (a CDN copy of an older build). */
  _ffb_warm?(threads: number): void;
  _ffb_free(p: number): void;
  UTF8ToString(p: number): string;
  stringToNewUTF8(s: string): number;
  wasmMemory: WebAssembly.Memory;
};

interface Source {
  size: number;
  read(offset: number, length: number): Uint8Array | null;
}

interface Sink {
  seekable: boolean;
  write(data: Uint8Array): void;
  seek?(pos: number): void;
  finish?(): void;
}

const scope = globalThis as unknown as DedicatedWorkerGlobalScope & { postMessage(m: FromWorker, t?: Transferable[]): void };
const isNode = typeof process !== "undefined" && !!(process as { versions?: { node?: string } }).versions?.node && typeof window === "undefined" && typeof (globalThis as any).WorkerGlobalScope === "undefined";

let mod: Module | undefined;
let heapView: Uint8Array | undefined;
const sources = new Map<number, Source>();
const sinks = new Map<number, Sink>();
let nextIoId = 1;

/** Completions by native id; st completions may arrive before we know the id. */
const waiting = new Map<number, (ok: boolean, json: string, data: Uint8Array | undefined, code: string) => void>();
const early = new Map<number, [boolean, string, Uint8Array | undefined, string]>();
/** The job being started: a single-threaded build reports progress before _ffb_start returns. */
let starting: number | undefined;
/** Native id → the main thread's job id, for progress and logs. */
const jobOf = new Map<number, number>();

function heap(): Uint8Array {
  const buf = mod!.wasmMemory.buffer;
  if (!heapView || heapView.buffer !== buf) heapView = new Uint8Array(buf);
  return heapView;
}

function post(m: FromWorker, transfer: Transferable[] = []) {
  scope.postMessage(m, transfer);
}

// ---------------------------------------------------------------------------
// Sources

function blobSource(blob: Blob): Source {
  const reader = new FileReaderSync();
  return {
    size: blob.size,
    read(offset, length) {
      return new Uint8Array(reader.readAsArrayBuffer(blob.slice(offset, offset + length)));
    },
  };
}

function bytesSource(data: Uint8Array): Source {
  return { size: data.length, read: (o, l) => data.subarray(o, o + l) };
}

function httpSource(url: string, size: number): Source {
  return {
    size,
    read(offset, length) {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", url, false);
      xhr.responseType = "arraybuffer";
      xhr.setRequestHeader("Range", `bytes=${offset}-${Math.min(size, offset + length) - 1}`);
      xhr.send();
      if (xhr.status !== 206 && xhr.status !== 200) return null;
      const buf = new Uint8Array(xhr.response as ArrayBuffer);
      // A server that ignored the range sent everything: cut our part out.
      return xhr.status === 200 ? buf.subarray(offset, offset + length) : buf;
    },
  };
}

function nativeInput(i: WorkerInput): object {
  if (i.kind === "path") return { kind: "url", url: i.path, ...(i.format ? { format: i.format } : {}) };
  const id = nextIoId++;
  const src = i.kind === "blob" ? blobSource(i.blob) : i.kind === "bytes" ? bytesSource(i.data) : httpSource(i.url, i.size);
  sources.set(id, src);
  return { kind: "js", id, size: src.size, ...(i.format ? { format: i.format } : {}) };
}

// ---------------------------------------------------------------------------
// Sinks

function chunkSink(jobId: number): Sink {
  // Batched to ~1 MiB per message: fewer, larger transfers.
  let parts: Uint8Array[] = [];
  let bytes = 0;
  const flush = () => {
    if (!bytes) return;
    const out = new Uint8Array(bytes);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    parts = [];
    bytes = 0;
    post({ t: "chunk", id: jobId, data: out }, [out.buffer]);
  };
  return {
    seekable: false,
    write(data) {
      parts.push(data.slice());
      bytes += data.length;
      if (bytes >= 1 << 20) flush();
    },
    finish: flush,
  };
}

async function opfsSink(handle: FileSystemFileHandle): Promise<Sink> {
  const access = await (handle as any).createSyncAccessHandle();
  access.truncate(0);
  let pos = 0;
  return {
    seekable: true,
    write(data) {
      access.write(data, { at: pos });
      pos += data.length;
    },
    seek(p) { pos = p; },
    finish() { access.flush(); access.close(); },
  };
}

async function nativeOutput(o: WorkerOutput | null, jobId: number): Promise<{ json: object | null; sink?: Sink; id?: number }> {
  if (!o) return { json: null };
  const format = o.format ? { format: o.format } : {};
  if (o.kind === "memory") return { json: { kind: "memory", ...format } };
  const sink = o.kind === "opfs" ? await opfsSink(o.handle) : chunkSink(jobId);
  const id = nextIoId++;
  sinks.set(id, sink);
  return { json: { kind: "sink", id, seekable: sink.seekable, ...format }, sink, id };
}

// ---------------------------------------------------------------------------
// WebCodecs: the core's frames encoded by the browser's VideoEncoder (H.264,
// hardware where there is one), the packets muxed back by the core.

/** What the core wants the encoder to make (Engine::externalConfig). */
interface EncoderConfig {
  codec: "h264";
  width: number;
  height: number;
  frameRate: number;
  bitrate: number;
  keyframeInterval: number;
  gop: number;
  profile: string;
  preset: string;
  hardware: string;
  colour: { primaries?: string; transfer?: string; matrix?: string; fullRange: boolean };
}

function hasWebCodecs(): boolean {
  return typeof globalThis.VideoEncoder === "function" && typeof globalThis.VideoFrame === "function";
}

// H.264 levels: [level_idc, max macroblocks per frame, per second, max kbit/s (Main)].
const AVC_LEVELS: Array<[number, number, number, number]> = [
  [30, 1620, 40500, 10000], [31, 3600, 108000, 14000], [32, 5120, 216000, 20000], [40, 8192, 245760, 20000],
  [41, 8192, 245760, 50000], [42, 8704, 522240, 50000], [50, 22080, 589824, 135000], [51, 36864, 983040, 240000],
  [52, 36864, 2073600, 240000], [60, 139264, 4177920, 240000], [61, 139264, 8355840, 480000], [62, 139264, 16711680, 800000],
];

/** The avc1 codec string for a profile, at the lowest level that holds the stream. */
export function avcCodecString(profile: string, width: number, height: number, fps: number, bitrate: number): string {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const kbps = (bitrate / 1000) / (profile === "high" ? 1.25 : 1);
  const side = Math.max(Math.ceil(width / 16), Math.ceil(height / 16));
  const level = AVC_LEVELS.find(([, fs, mbps, br]) => mbs <= fs && mbs * fps <= mbps && kbps <= br && side * side <= fs * 8)?.[0] ?? 62;
  const [idc, constraints] = profile === "baseline" ? [0x42, 0xe0] : profile === "main" ? [0x4d, 0x40] : [0x64, 0x00];
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return `avc1.${hex(idc)}${hex(constraints)}${hex(level)}`;
}

/** A configuration the browser can encode, hardware first; null if none. */
async function encoderConfig(cfg: EncoderConfig, mode: "prefer" | "require"): Promise<{ config: VideoEncoderConfig; hardware: boolean } | null> {
  const profiles = cfg.profile ? [cfg.profile] : ["high", "main", "baseline"];
  const accels: HardwareAcceleration[] = mode === "require" ? ["prefer-hardware"] : ["prefer-hardware", "no-preference"];
  for (const accel of accels) {
    for (const profile of profiles) {
      const config: VideoEncoderConfig = {
        codec: avcCodecString(profile, cfg.width, cfg.height, cfg.frameRate, cfg.bitrate),
        width: cfg.width,
        height: cfg.height,
        bitrate: cfg.bitrate,
        framerate: cfg.frameRate,
        bitrateMode: "variable",
        latencyMode: "quality",  // "realtime" may drop frames
        hardwareAcceleration: accel,
        avc: { format: "avc" },
      };
      try {
        const r = await VideoEncoder.isConfigSupported(config);
        if (r.supported) return { config, hardware: accel === "prefer-hardware" };
      } catch {
        // A codec string or option this browser doesn't know.
      }
    }
  }
  return null;
}

type Outcome = { ok: boolean; json: string; data?: Uint8Array; code: string };

/**
 * A transcode whose video WebCodecs encodes. Null when it can't (no such
 * encoder here): the caller runs the job again with the WebAssembly encoder.
 */
async function transcodeWithWebCodecs(
  m: Extract<ToWorker, { t: "run" }>,
  inputs: object[],
  out: Awaited<ReturnType<typeof nativeOutput>>,
): Promise<Outcome | null> {
  const M = mod!;
  starting = m.id;
  const sid = withStrings([JSON.stringify(inputs), JSON.stringify(out.json), m.options, jobJson(m.job)], (i, o, opt, j) =>
    M._ffb_session_open(i!, o!, opt!, j!),
  );
  starting = undefined;
  jobOf.set(sid, m.id);
  nativeOf.set(m.id, sid);
  let encoder: VideoEncoder | undefined;
  const call = async (fn: () => void) => {
    fn();
    const [ok, json, data, code] = await await_(sid);
    if (!ok) throw Object.assign(new Error(json), { code });
    return { json, data };
  };
  try {
    const cfg = JSON.parse((await call(() => {})).json) as EncoderConfig | null;
    let chosen: Awaited<ReturnType<typeof encoderConfig>> = null;
    if (cfg) {
      chosen = await encoderConfig(cfg, m.job.webcodecs!);
      if (!chosen) {
        if (m.job.webcodecs === "require")
          return { ok: false, code: "UNSUPPORTED", json: `this browser has no hardware H.264 encoder for ${cfg.width}×${cfg.height} at ${cfg.frameRate} fps (WebCodecs)` };
        log(m, "info", `[muxen] WebCodecs can't encode ${cfg.width}×${cfg.height} H.264 here: the WebAssembly encoder does`);
        return null;
      }
      let failure: Error | undefined;
      let first = true;
      let wake: (() => void) | undefined;
      const enc = new VideoEncoder({
        output(chunk, meta) {
          if (failure) return;
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          const p = M._ffb_malloc(bytes.length) >>> 0;
          heap().set(bytes, p);
          let cp = 0, cl = 0;
          const desc = first ? meta?.decoderConfig?.description : undefined;
          if (desc) {
            const d = desc instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && desc instanceof SharedArrayBuffer)
              ? new Uint8Array(desc) : new Uint8Array((desc as ArrayBufferView).buffer, (desc as ArrayBufferView).byteOffset, (desc as ArrayBufferView).byteLength);
            cl = d.length;
            cp = M._ffb_malloc(cl) >>> 0;
            heap().set(d, cp);
          }
          first = false;
          M._ffb_session_packet(sid, p, bytes.length, chunk.timestamp, chunk.type === "key" ? 1 : 0, cp, cl);
        },
        error(e: Error) {
          failure ??= e;
          wake?.();
        },
      });
      encoder = enc;
      enc.configure(chosen.config);
      const roomy = () => enc.encodeQueueSize <= 2 || failure || enc.state !== "configured";
      // Waits for the encoder to take a frame: its dequeue event, or a short poll where there is none.
      const room = () => new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); enc.removeEventListener?.("dequeue", done); wake = undefined; resolve(); };
        const timer = setTimeout(done, 4);
        wake = done;
        enc.addEventListener?.("dequeue", done);
      });
      const colorSpace: VideoColorSpaceInit = {
        ...(cfg.colour.primaries ? { primaries: cfg.colour.primaries as VideoColorPrimaries } : {}),
        ...(cfg.colour.transfer ? { transfer: cfg.colour.transfer as VideoTransferCharacteristics } : {}),
        ...(cfg.colour.matrix ? { matrix: cfg.colour.matrix as VideoMatrixCoefficients } : {}),
        fullRange: cfg.colour.fullRange,
      };
      while (true) {
        const { json, data } = await call(() => M._ffb_session_next(sid));
        if (failure) throw failure;
        if (json === "null") break;
        const f = JSON.parse(json) as { timestamp: number; duration: number; keyframe: boolean; width: number; height: number };
        const frame = new VideoFrame(data as Uint8Array<ArrayBuffer>, {
          format: "I420", codedWidth: f.width, codedHeight: f.height, timestamp: f.timestamp, duration: f.duration, colorSpace,
        });
        try {
          enc.encode(frame, { keyFrame: f.keyframe });
        } finally {
          frame.close();  // the encoder holds its own reference
        }
        while (!roomy()) await room();
        if (failure) throw failure;
      }
      await enc.flush();
      if (failure) throw failure;
      enc.close();
      encoder = undefined;
    } else {
      // The video (if any) isn't H.264 for WebCodecs: the core encodes it, in one step.
      await call(() => M._ffb_session_next(sid));
    }
    const name = str(cfg ? "webcodecs" : "");
    const r = await call(() => M._ffb_session_finish(sid, name, chosen?.hardware ? 1 : 0)).finally(() => M._ffb_free(name));
    return { ok: true, json: r.json, ...(r.data ? { data: r.data } : {}), code: "" };
  } catch (e) {
    const err = e as Error & { code?: string };
    const code = err.code ?? (err.name === "AbortError" ? "ABORTED" : "INTERNAL");
    // An encoder that starts reordering frames (B-frames) only after the
    // packets the core measured (Firefox's on Linux can): with "prefer", the
    // WebAssembly encoder makes the file instead, when nothing has left yet
    // (memory and OPFS outputs start over; streamed chunks can't be taken back).
    if (code === "UNSUPPORTED" && /reorders frames/.test(err.message) && m.job.webcodecs === "prefer" && m.output?.kind !== "chunks") {
      log(m, "info", `[muxen] ${err.message}: the WebAssembly encoder makes it instead`);
      return null;
    }
    return { ok: false, json: err.message, code };
  } finally {
    try { encoder?.close(); } catch { /* closed already */ }
    jobOf.delete(sid);
    nativeOf.delete(m.id);
    M._ffb_session_close(sid);
  }
}

function log(m: Extract<ToWorker, { t: "run" }>, level: string, message: string) {
  if (m.job.log) post({ t: "log", id: m.id, level, message });
}

// ---------------------------------------------------------------------------
// Native calls

function str(s: string): number {
  return mod!.stringToNewUTF8(s);
}

function withStrings<T>(values: string[], fn: (...ptrs: number[]) => T): T {
  const ptrs = values.map(str);
  try {
    return fn(...ptrs);
  } finally {
    for (const p of ptrs) mod!._ffb_free(p);
  }
}

function await_(nativeId: number): Promise<[boolean, string, Uint8Array | undefined, string]> {
  const e = early.get(nativeId);
  if (e) {
    early.delete(nativeId);
    return Promise.resolve(e);
  }
  return new Promise((resolve) => waiting.set(nativeId, (ok, json, data, code) => resolve([ok, json, data, code])));
}

async function load(variant: "mt" | "st", base: string | undefined) {
  type Create = (m: object) => Promise<Module>;
  let create: Create;
  if (base) {
    // Served from elsewhere (a CDN): load it from there, past the bundler.
    const url = new URL(`muxen-${variant}.mjs`, base).href;
    create = (await import(/* @vite-ignore */ /* webpackIgnore: true */ url)).default;
  } else {
    // Literal paths, so bundlers follow them: they emit the module, its .wasm
    // (new URL("muxen-*.wasm", import.meta.url) inside) and its pthread workers.
    create =
      variant === "mt"
        ? // @ts-ignore: generated by Emscripten, untyped
          ((await import("../wasm/muxen-mt.mjs")).default as Create)
        : // @ts-ignore: generated by Emscripten, untyped
          ((await import("../wasm/muxen-st.mjs")).default as Create);
  }
  const level = (n: number) => (n <= 16 ? "error" : n <= 24 ? "warning" : n <= 32 ? "info" : n <= 40 ? "verbose" : "debug");
  mod = await create({
    ...(base ? { locateFile: (f: string) => new URL(f, base).href } : {}),
    // The module aborted (out of memory, a trap): nothing on it can run again.
    onAbort(what: unknown) {
      fatal(`aborted: ${String(what)}`);
    },
    ffbSourceRead(id: number, offset: number, dst: number, len: number): number {
      const s = sources.get(id);
      if (!s) return -1;
      try {
        const bytes = s.read(offset, len);
        if (!bytes) return -1;
        heap().set(bytes, dst);
        return bytes.length;
      } catch {
        return -1;
      }
    },
    ffbSinkWrite(id: number, src: number, len: number): number {
      const s = sinks.get(id);
      if (!s) return -1;
      try {
        s.write(heap().subarray(src, src + len));
        return 0;
      } catch {
        return -1;
      }
    },
    ffbSinkSeek(id: number, pos: number): number {
      const s = sinks.get(id);
      if (!s?.seek) return -1;
      s.seek(pos);
      return pos;
    },
    ffbEvent(nativeId: number, kind: number, text: number) {
      const msg = mod!.UTF8ToString(text);
      mod!._ffb_free(text);
      const id = jobOf.get(nativeId) ?? starting;
      if (id === undefined) return;
      if (kind === 0) post({ t: "progress", id, progress: JSON.parse(msg) });
      else {
        const tab = msg.indexOf("\t");
        post({ t: "log", id, level: level(Number(msg.slice(0, tab))), message: msg.slice(tab + 1) });
      }
    },
    ffbComplete(nativeId: number, ok: number, json: number, data: number, len: number, code: number) {
      const text = mod!.UTF8ToString(json);
      const c = mod!.UTF8ToString(code);
      const bytes = len > 0 ? heap().slice(data, data + len) : undefined;
      mod!._ffb_free(json);
      mod!._ffb_free(code);
      if (data) mod!._ffb_free(data);
      const w = waiting.get(nativeId);
      if (w) {
        waiting.delete(nativeId);
        w(ok === 1, text, bytes, c);
      } else {
        early.set(nativeId, [ok === 1, text, bytes, c]);
      }
    },
  });
}

/** Main-thread job id → native id, to cancel. */
const nativeOf = new Map<number, number>();

const LEVELS: Record<string, number> = { quiet: -8, error: 16, warning: 24, info: 32, verbose: 40, debug: 48 };

function jobJson(job: WorkerJob): string {
  return JSON.stringify({
    threads: job.threads,
    progressInterval: job.progressInterval,
    logLevel: LEVELS[job.logLevel] ?? 24,
    progress: job.progress,
    log: job.log,
  });
}

async function handle(m: ToWorker) {
  switch (m.t) {
    case "init": {
      try {
        await load(m.variant, m.base);
        const p = mod!._ffb_version();
        const version = mod!.UTF8ToString(p);
        mod!._ffb_free(p);
        post({ t: "ready", version });
        if (m.warm) mod!._ffb_warm?.(m.warm);
      } catch (e) {
        post({ t: "error", id: -1, code: "INTERNAL", message: `can't load the WebAssembly module: ${(e as Error).message}` });
      }
      return;
    }
    case "caps": {
      const p = mod!._ffb_capabilities();
      const json = mod!.UTF8ToString(p);
      mod!._ffb_free(p);
      post({ t: "done", id: m.id, json });
      return;
    }
    case "run": {
      const ioIds: number[] = [];
      let out: Awaited<ReturnType<typeof nativeOutput>> | undefined;
      try {
        const inputs = m.inputs.map((i) => {
          const n = nativeInput(i) as { id?: number };
          if (n.id) ioIds.push(n.id);
          return n;
        });
        out = await nativeOutput(m.output, m.id);
        const kinds = ["probe", "transcode", "thumbnail", "waveform"];
        if (!kinds.includes(m.task)) throw new Error(`unknown task ${m.task}`);
        if (m.task === "transcode" && m.job.webcodecs && hasWebCodecs()) {
          const r = await transcodeWithWebCodecs(m, inputs, out!);
          if (r) {
            out!.sink?.finish?.();
            if (r.ok) post({ t: "done", id: m.id, json: r.json, ...(r.data ? { data: r.data } : {}) }, r.data ? [r.data.buffer] : []);
            else post({ t: "error", id: m.id, code: r.code, message: r.json });
            return;
          }
          // WebCodecs can't make it: the WebAssembly encoder, from the start.
          out!.sink?.finish?.();
          if (out!.id) sinks.delete(out!.id);
          for (const id of ioIds.splice(0)) sources.delete(id);
          inputs.splice(0, inputs.length, ...m.inputs.map((i) => {
            const n = nativeInput(i) as { id?: number };
            if (n.id) ioIds.push(n.id);
            return n;
          }));
          out = await nativeOutput(m.output, m.id);
        }
        starting = m.id;
        const nativeId = withStrings([m.task, JSON.stringify(inputs), JSON.stringify(out.json), m.options, jobJson(m.job)], (k, i, o, opt, j) =>
          mod!._ffb_start(k!, i!, o!, opt!, j!),
        );
        starting = undefined;
        jobOf.set(nativeId, m.id);
        nativeOf.set(m.id, nativeId);
        const [ok, json, data, code] = await await_(nativeId);
        jobOf.delete(nativeId);
        nativeOf.delete(m.id);
        out.sink?.finish?.();
        if (ok) post({ t: "done", id: m.id, json, ...(data ? { data } : {}) }, data ? [data.buffer] : []);
        else post({ t: "error", id: m.id, code, message: json });
      } catch (e) {
        if (e instanceof WebAssembly.RuntimeError) throw e;
        post({ t: "error", id: m.id, code: "INTERNAL", message: (e as Error).message });
      } finally {
        for (const id of ioIds) sources.delete(id);
        if (out?.id) sinks.delete(out.id);
      }
      return;
    }
    case "cancel": {
      const n = nativeOf.get(m.id);
      if (n !== undefined) mod!._ffb_cancel(n);
      return;
    }
    case "open": {
      const n = nativeInput(m.input) as { id?: number };
      const nativeId = withStrings([m.kind, JSON.stringify(n), m.options, jobJson(m.job)], (k, i, o, j) => mod!._ffb_reader_open(k!, i!, o!, j!));
      nativeOf.set(m.id, nativeId);
      readerIo.set(m.id, n.id);
      const [ok, json, , code] = await await_(nativeId);
      if (ok) post({ t: "done", id: m.id, json });
      else post({ t: "error", id: m.id, code, message: json });
      return;
    }
    case "next": {
      const nativeId = nativeOf.get(m.reader);
      if (nativeId === undefined) return post({ t: "done", id: m.id, json: "null" });
      mod!._ffb_reader_next(nativeId);
      const [ok, json, data, code] = await await_(nativeId);
      if (ok) post({ t: "done", id: m.id, json, ...(data ? { data } : {}) }, data ? [data.buffer] : []);
      else post({ t: "error", id: m.id, code, message: json });
      return;
    }
    case "close": {
      const nativeId = nativeOf.get(m.reader);
      if (nativeId !== undefined) mod!._ffb_reader_close(nativeId);
      nativeOf.delete(m.reader);
      const io = readerIo.get(m.reader);
      if (io) sources.delete(io);
      readerIo.delete(m.reader);
      post({ t: "done", id: m.id, json: "null" });
      return;
    }
  }
}

const readerIo = new Map<number, number | undefined>();

let dead = false;
/** Tells the page this worker is unusable; it rejects what ran here and replaces it. */
function fatal(message: string) {
  if (dead) return;
  dead = true;
  post({ t: "fatal", message });
}

/** Every message gets an answer, even when handling it throws. */
async function safely(m: ToWorker) {
  try {
    if (dead) throw new Error("the module aborted");
    await handle(m);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof WebAssembly.RuntimeError || /^Aborted\(/.test(message)) fatal(message);
    else if ("id" in m) post({ t: "error", id: m.id, code: "INTERNAL", message });
    else fatal(message);
  }
}

// Messages are handled in order per kind, but a long job must not block the
// next message (a cancel): handle() is async and never awaited here.
if (isNode) {
  const { parentPort } = await import(/* @vite-ignore */ "node:worker_threads" as string);
  (scope as any).postMessage = (m: unknown, t?: Transferable[]) => parentPort.postMessage(m, t);
  parentPort.on("message", (m: ToWorker) => void safely(m));
} else {
  scope.onmessage = (e: MessageEvent<ToWorker>) => void safely(e.data);
}
