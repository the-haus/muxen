/**
 * FFmpeg in the browser, compiled to WebAssembly.
 *
 * ```ts
 * import { probe, transcode, thumbnail } from "@muxen/web";
 *
 * const file = input.files[0];                       // a File: read in slices, never copied whole
 * const info = await probe(file);
 * const { data } = await transcode(file, { video: { codec: "h264", maxSize: 1280 } });
 * video.src = URL.createObjectURL(new Blob([data!], { type: "video/mp4" }));
 * ```
 *
 * Everything runs in Web Workers; the page never blocks. On a cross-origin
 * isolated page (COOP/COEP headers) jobs use threads, several times faster;
 * elsewhere a single-threaded build is used automatically.
 *
 * @module
 */

import {
  AbortError,
  commonOutput,
  createApi,
  InternalError,
  isBlob,
  makeError,
  type Engine,
  type InputSource,
  type NativeFrame,
  type NativeInput,
  type NativeJob,
  type NativeOutput,
  type OutputTarget,
  type PreparedOutput,
  type Progress,
} from "@muxen/core";
import type { FromWorker, ToWorker, WorkerInput, WorkerJob, WorkerOutput } from "./protocol.js";

export * from "@muxen/core";

// ---------------------------------------------------------------------------
// Configuration

export interface WasmConfig {
  /**
   * Use the threaded build. Default: when the page is cross-origin isolated
   * (`crossOriginIsolated`), which SharedArrayBuffer requires.
   */
  threads?: boolean;
  /**
   * Where `muxen-mt.mjs`, `muxen-st.mjs` and their `.wasm` files are served from,
   * if not next to this package (a CDN, a public folder). Ends with "/".
   */
  wasmBase?: string;
  /** A URL or factory for the worker script, for bundlers that need it spelled out. */
  worker?: string | URL | (() => Worker);
  /** Single-threaded build: how many jobs may run at once (one worker each). Default 2. */
  maxWorkers?: number;
  /** Threads per job in the threaded build. Default: cores, at most 8. */
  threadsPerJob?: number;
  /**
   * Encode H.264 with the browser's WebCodecs `VideoEncoder` when a transcode
   * asks for hardware (`video.hardware: "prefer"` or `"require"`). Default
   * true; false always uses the WebAssembly encoder.
   */
  webCodecs?: boolean;
}

const config: Required<Pick<WasmConfig, "maxWorkers">> & WasmConfig = { maxWorkers: 2 };

/**
 * Change where and how the engine runs. Best before the first job; after it,
 * workers already started are retired (once idle) when the build, the module's
 * location or the worker changes, and the pool's size applies at once.
 */
export function configure(c: WasmConfig): void {
  const respawn = (["threads", "wasmBase", "worker"] as const).some((k) => k in c && c[k] !== config[k]);
  Object.assign(config, c);
  if (respawn) {
    if (shared) { shared.retire(); shared = undefined; }
    for (const h of pool.splice(0)) h.retire();
  }
  pump();
}

const isNode = typeof process !== "undefined" && !!(process as { versions?: { node?: string } }).versions?.node && typeof window === "undefined";

function threaded(): boolean {
  if (config.threads !== undefined) return config.threads;
  if (isNode) return true;
  return typeof SharedArrayBuffer !== "undefined" && (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
}

function threadsPerJob(): number {
  return Math.min(cores(), config.threadsPerJob ?? 8);
}

function cores(): number {
  const n = typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 4;
  return Math.max(1, n || 4);
}

// ---------------------------------------------------------------------------
// Host workers

interface Pending {
  resolve(m: Extract<FromWorker, { t: "done" }>): void;
  reject(e: Error): void;
  onProgress?: (p: Progress) => void;
  onLog?: (level: string, message: string) => void;
  onChunk?: (data: Uint8Array) => void;
}

let nextId = 1;

class Host {
  readonly worker: Worker;
  readonly ready: Promise<void>;
  private pending = new Map<number, Pending>();
  busy = 0;
  dead = false;
  private starting = true;
  /** Replaced (configure()): stops once nothing runs on it. */
  retired = false;

  constructor(readonly variant: "mt" | "st") {
    this.worker = Host.spawn();
    this.ready = new Promise((resolve, reject) => {
      const onMessage = (m: FromWorker) => {
        if (m.t === "ready") resolve();
        else if (m.t === "fatal") { reject(new InternalError(`the FFmpeg worker crashed: ${m.message}`)); this.dispatch(m); }
        else if (m.t === "error" && m.id === -1) reject(makeError(m.code, m.message));
        else this.dispatch(m);
      };
      listen(this.worker, onMessage, (e) => {
        const err = new InternalError(`the FFmpeg worker failed: ${e}`);
        reject(err);
        this.kill(err);
      });
    });
    // Whoever needs the host awaits this; a host nobody awaited must not leave an unhandled rejection.
    this.ready.catch(() => {}).finally(() => { this.starting = false; this.hold(); });
    // Listening for messages refs a Node worker again: only starting up and pending requests may hold the process.
    this.hold();
    // Threads a job starts: itself, its decoder's and its scaler's. Their Web
    // Workers start in the background once the module is ready, rather than
    // in the middle of the first job (~40 ms each).
    const warm = variant === "mt" ? 2 * threadsPerJob() + 2 : 0;
    this.send({ t: "init", variant, ...(config.wasmBase ? { base: config.wasmBase } : {}), ...(warm ? { warm } : {}) });
  }

  /** Stops now if idle, else when its last job ends. */
  retire() {
    this.retired = true;
    if (this.busy === 0 && this.pending.size === 0) this.kill(new AbortError("terminated"));
  }

  private static spawn(): Worker {
    const w = config.worker;
    if (typeof w === "function") return w();
    if (w) return new Worker(w, { type: "module" });
    if (isNode) {
      // Tests and server-side use: Node's worker_threads, made to look like a Worker.
      // Spelled so bundlers don't pick it up: browsers never take this path.
      const nodeUrl = new URL(["./worker", "js"].join("."), import.meta.url);
      return nodeWorker(nodeUrl) as unknown as Worker;
    }
    return new Worker(new URL("./worker.js", import.meta.url), { type: "module", name: "muxen" });
  }

  send(m: ToWorker, transfer: Transferable[] = []) {
    this.worker.postMessage(m, transfer);
  }

  request(m: ToWorker & { id: number }, p: Omit<Pending, "resolve" | "reject">, transfer: Transferable[] = []): Promise<Extract<FromWorker, { t: "done" }>> {
    return new Promise((resolve, reject) => {
      this.pending.set(m.id, { ...p, resolve, reject });
      this.hold();
      this.send(m, transfer);
    });
  }

  /** Under Node, the worker keeps the process alive only while it has work. */
  hold() {
    const w = this.worker as unknown as { ref?: () => void; unref?: () => void };
    if (this.dead) return;
    if (this.starting || this.pending.size > 0) w.ref?.();
    else w.unref?.();
  }

  private dispatch(m: FromWorker) {
    if (m.t === "ready") return;
    if (m.t === "fatal") return void this.kill(new InternalError(`the FFmpeg worker crashed: ${m.message}`));
    const p = this.pending.get(m.id);
    if (!p) return;
    switch (m.t) {
      case "progress": p.onProgress?.(m.progress); break;
      case "log": p.onLog?.(m.level, m.message); break;
      case "chunk": p.onChunk?.(m.data); break;
      case "done": this.pending.delete(m.id); this.hold(); p.resolve(m); break;
      case "error": this.pending.delete(m.id); this.hold(); p.reject(makeError(m.code, m.message)); break;
    }
  }

  /** Rejects everything in flight and stops the worker. */
  kill(reason: Error) {
    if (this.dead) return;
    this.dead = true;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(reason);
    void Promise.resolve(this.worker.terminate()).catch(() => {});
    // Its slot is free again: a queued job gets a fresh worker.
    if (this.variant === "st") { const i = pool.indexOf(this); if (i >= 0) pool.splice(i, 1); }
    if (shared === this) shared = undefined;
    queueMicrotask(pump);
  }
}

function listen(w: Worker, onMessage: (m: FromWorker) => void, onError: (e: string) => void) {
  if ("on" in w && typeof (w as any).on === "function") {
    (w as any).on("message", onMessage);
    (w as any).on("error", (e: Error) => onError(e.message));
    // Out of memory and other deaths without an "error" first.
    (w as any).on("exit", (code: number) => onError(`exited (${code})`));
  } else {
    w.onmessage = (e: MessageEvent<FromWorker>) => onMessage(e.data);
    w.onerror = (e) => onError(e.message);
  }
}

function nodeWorker(url: URL): unknown {
  // Resolved lazily so browsers never see node:worker_threads.
  const req = (globalThis as { process?: { getBuiltinModule?: (m: string) => any } }).process?.getBuiltinModule?.("node:worker_threads");
  if (!req) throw new InternalError("node:worker_threads is unavailable");
  const w = new req.Worker(url);
  w.unref?.();
  return w;
}

/** The threaded build: one host for every job. */
let shared: Host | undefined;
/** The single-threaded build: a pool, one job per worker. */
const pool: Host[] = [];
interface Waiter {
  grant(h: Host): void;
  fail(e: Error): void;
}
/** Jobs waiting for a single-threaded worker, oldest first. */
const queue: Waiter[] = [];

/** A host for one job (or reader); give it back with release(). Abortable while queued. */
async function acquire(signal?: AbortSignal): Promise<Host> {
  if (signal?.aborted) throw new AbortError();
  let h: Host;
  if (threaded()) {
    if (!shared || shared.dead) shared = new Host("mt");
    h = shared;
    h.busy++;
  } else {
    h = await new Promise<Host>((resolve, reject) => {
      const w: Waiter = {
        grant: (host) => { signal?.removeEventListener("abort", onAbort); resolve(host); },
        fail: (e) => { signal?.removeEventListener("abort", onAbort); reject(e); },
      };
      const onAbort = () => {
        const i = queue.indexOf(w);
        if (i >= 0) queue.splice(i, 1);
        reject(new AbortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(w);
      pump();
    });
  }
  try {
    await h.ready;
  } catch (e) {
    release(h);
    throw e;
  }
  if (signal?.aborted) {
    release(h);
    throw new AbortError();
  }
  return h;
}

/** Hands free single-threaded workers (or new ones, up to maxWorkers) to queued jobs. */
function pump() {
  while (queue.length > 0) {
    for (let i = pool.length - 1; i >= 0; i--) if (pool[i]!.dead) pool.splice(i, 1);
    let h = pool.find((x) => x.busy === 0 && !x.dead);
    if (!h) {
      if (pool.length >= Math.max(1, config.maxWorkers)) return;
      h = new Host("st");
      pool.push(h);
    }
    h.busy++;
    queue.shift()!.grant(h);
  }
}

function release(h: Host) {
  h.busy = Math.max(0, h.busy - 1);
  if (h.retired && h.busy === 0) h.kill(new AbortError("terminated"));
  if (h.variant === "st") pump();
}

// ---------------------------------------------------------------------------
// Inputs and outputs

/** Rejects with an AbortError as soon as `signal` aborts. */
function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined, onAbort?: () => void): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) { onAbort?.(); return Promise.reject(new AbortError()); }
  return new Promise<T>((resolve, reject) => {
    const abort = () => { onAbort?.(); reject(new AbortError()); };
    signal.addEventListener("abort", abort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function toWorkerInput(i: NativeInput, signal?: AbortSignal): Promise<WorkerInput> {
  const fmt = i.format ? { format: i.format } : {};
  switch (i.kind) {
    case "native": return i.value as WorkerInput;
    case "bytes": return { kind: "bytes", data: i.data.slice(), ...fmt };
    case "url": {
      if (/^https?:/i.test(i.url) && !isNode) {
        const size = await httpSize(i.url, signal);
        if (size > 0) return { kind: "http", url: i.url, size, ...fmt };
      }
      const res = await fetch(i.url, signal ? { signal } : {});
      if (!res.ok) throw makeError("IO", `HTTP ${res.status} for ${i.url}`);
      return blobInput(await res.blob(), i.format);
    }
    case "random": {
      // Read through in 8 MiB parts into a Blob (which the browser may keep on disk).
      const parts: Uint8Array[] = [];
      for (let o = 0; o < i.size; o += 8 << 20) parts.push((await abortable(Promise.resolve(i.read(o, Math.min(8 << 20, i.size - o))), signal)).slice());
      return blobInput(new Blob(parts as BlobPart[]), i.format);
    }
    case "stream": {
      // Read whole before the job starts: an abort meanwhile cancels the stream.
      const parts: Uint8Array[] = [];
      const next = () => abortable(i.read(), signal, () => i.cancel?.());
      for (let c = await next(); c; c = await next()) parts.push(c.slice());
      return blobInput(new Blob(parts as BlobPart[]), i.format);
    }
  }
}

async function blobInput(blob: Blob, format?: string): Promise<WorkerInput> {
  const fmt = format ? { format } : {};
  // Node has no FileReaderSync: hand the worker bytes instead.
  if (isNode) return { kind: "bytes", data: new Uint8Array(await blob.arrayBuffer()), ...fmt };
  return { kind: "blob", blob, ...fmt };
}

async function httpSize(url: string, signal?: AbortSignal): Promise<number> {
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" }, ...(signal ? { signal } : {}) });
    await r.body?.cancel().catch(() => {});
    const cr = r.headers.get("content-range");
    if (r.status === 206 && cr) return Number(cr.split("/")[1]) || -1;
  } catch (e) {
    if (signal?.aborted) throw e;
    // CORS or network: fall back to a plain download.
  }
  return -1;
}

function isFileHandle(v: unknown): v is FileSystemFileHandle {
  return v != null && typeof v === "object" && (v as FileSystemFileHandle).kind === "file" &&
    typeof (v as FileSystemFileHandle).createWritable === "function";
}

/** Whether a file handle lives in the origin private file system. */
async function inOpfs(h: FileSystemFileHandle): Promise<boolean> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    return !!root && (await root.resolve(h)) !== null;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The engine

function workerJob(job: NativeJob): WorkerJob {
  return {
    threads: job.threads || (threaded() ? threadsPerJob() : 1),
    progressInterval: job.progressInterval,
    logLevel: job.logLevel,
    progress: !!job.onProgress,
    log: !!job.onLog,
  };
}

/**
 * WebCodecs encodes a transcode's H.264 when asked for hardware: video.hardware
 * "prefer" (falls back to the WebAssembly encoder) or "require" (fails instead).
 * Left out, the WebAssembly encoder runs, the same in every browser.
 */
function webCodecs(task: string, options: string): { webcodecs?: "prefer" | "require" } {
  if (task !== "transcode" || config.webCodecs === false) return {};
  try {
    const hw = (JSON.parse(options) as { video?: { hardware?: unknown } } | null)?.video?.hardware;
    return hw === "prefer" || hw === "require" ? { webcodecs: hw } : {};
  } catch {
    return {};
  }
}

const engine: Engine = {
  name: "wasm",

  async input(src: InputSource): Promise<NativeInput | null> {
    const format = src && typeof src === "object" && "format" in src ? (src as { format?: string }).format : undefined;
    const blob = isBlob(src) ? src : src && typeof src === "object" && "blob" in src && isBlob((src as { blob: Blob }).blob) ? (src as { blob: Blob }).blob : undefined;
    if (blob) return { kind: "native", value: await blobInput(blob, format) };
    let s: unknown = src;
    if (src && typeof src === "object" && !(src instanceof URL) && "url" in src) s = (src as { url: string | URL }).url;
    if (src && typeof src === "object" && !(src instanceof URL) && "path" in src) s = (src as { path: string }).path;
    if (s instanceof URL) s = s.href;
    if (typeof s === "string") {
      if (isNode && !/^[a-z]+:/i.test(s)) {
        // A path, under Node (tests, scripts): read it.
        const fs = (globalThis as any).process.getBuiltinModule("node:fs/promises");
        return { kind: "native", value: { kind: "bytes", data: new Uint8Array(await fs.readFile(s)), ...(format ? { format } : {}) } };
      }
      const abs = typeof location !== "undefined" ? new URL(s, location.href).href : s;
      return { kind: "url", url: abs, ...(format ? { format } : {}) };
    }
    return null;
  },

  async output(target: OutputTarget, format: string | undefined): Promise<PreparedOutput | null> {
    if (isFileHandle(target)) {
      // OPFS files are written in place from the worker (seekable). Others,
      // such as showSaveFilePicker() handles, only offer createWritable().
      if (await inOpfs(target)) return { output: { kind: "native", value: { kind: "opfs", handle: target }, ...(format ? { format } : {}) } };
      return commonOutput(await target.createWritable(), format);
    }
    if (typeof target === "string" || target instanceof URL)
      throw makeError("INVALID_ARGUMENT", "in the browser, output goes to memory (omit output), a stream, a sink or a FileSystemFileHandle");
    return null;
  },

  async run(task, inputs, output, options, job) {
    const signal = job.signal;
    if (signal?.aborted) throw new AbortError();
    const winputs = await Promise.all(inputs.map((i) => toWorkerInput(i, signal)));
    let wout: WorkerOutput | null = null;
    let sink: Extract<NativeOutput, { kind: "sink" }> | undefined;
    if (output) {
      const fmt = output.format ? { format: output.format } : {};
      if (output.kind === "memory") wout = { kind: "memory", ...fmt };
      else if (output.kind === "native") wout = { ...(output.value as WorkerOutput), ...fmt };
      else if (output.kind === "sink") { wout = { kind: "chunks", ...fmt }; sink = output; }
      else throw makeError("INVALID_ARGUMENT", "unsupported output in the browser");
    }
    const host = await acquire(signal);
    const id = nextId++;
    const stop = (reason: Error) => {
      if (host.variant === "mt") host.send({ t: "cancel", id });
      else host.kill(reason); // a blocked single-threaded worker can only be stopped
    };
    // Chunks are written in order; the first failure stops the job at once.
    let writes = Promise.resolve();
    let writeError: { e: unknown } | undefined;
    const onAbort = () => stop(new AbortError());
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const transfer = winputs.flatMap((i) => (i.kind === "bytes" ? [i.data.buffer as ArrayBuffer] : []));
      const done = await host.request(
        { t: "run", id, task, inputs: winputs, output: wout, options, job: { ...workerJob(job), ...webCodecs(task, options) } },
        {
          ...(job.onProgress ? { onProgress: job.onProgress } : {}),
          ...(job.onLog ? { onLog: (l: string, m: string) => job.onLog!(l as any, m) } : {}),
          ...(sink ? {
            onChunk: (d: Uint8Array) => {
              if (writeError) return;
              writes = writes.then(() => sink!.write(d)).catch((e) => {
                if (!writeError) { writeError = { e }; stop(makeError("IO", "writing the output failed")); }
              });
            },
          } : {}),
        },
        transfer,
      );
      await writes;
      if (writeError) throw writeError.e;
      return { json: done.json, ...(done.data ? { data: done.data } : {}) };
    } catch (e) {
      if (signal?.aborted) throw new AbortError();
      await writes;
      if (writeError) throw writeError.e;
      throw e;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release(host);
    }
  },

  async open(kind, input, options, job) {
    const winput = await toWorkerInput(input, job.signal);
    const host = await acquire(job.signal);
    const id = nextId++;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      job.signal?.removeEventListener("abort", onAbort);
      if (!host.dead) await host.request({ t: "close", id: nextId++, reader: id }, {}).catch(() => {});
      release(host);
    };
    const onAbort = () => { void close(); };
    job.signal?.addEventListener("abort", onAbort, { once: true });
    let info: string;
    try {
      info = (await host.request({ t: "open", id, kind, input: winput, options, job: workerJob(job) }, {}, winput.kind === "bytes" ? [winput.data.buffer as ArrayBuffer] : [])).json;
    } catch (e) {
      await close();
      if (job.signal?.aborted) throw new AbortError();
      throw e;
    }
    // One request in flight at a time: the native reader is sequential.
    let chain: Promise<unknown> = Promise.resolve();
    return {
      info,
      next() {
        const p = chain.then(async () => {
          if (job.signal?.aborted) throw new AbortError();
          if (closed) return null;
          const r = await host.request({ t: "next", id: nextId++, reader: id }, {});
          if (r.json === "null") return null;
          const meta = JSON.parse(r.json) as Omit<NativeFrame, "data">;
          return { ...meta, data: r.data ?? new Uint8Array() } as NativeFrame;
        });
        chain = p.catch(() => {});
        return p;
      },
      close,
    };
  },

  async capabilities() {
    const host = await acquire();
    try {
      return (await host.request({ t: "caps", id: nextId++ }, {})).json;
    } finally {
      release(host);
    }
  },

  async extraCapabilities() {
    const webCodecs: string[] = [];
    const VE = (globalThis as { VideoEncoder?: { isConfigSupported(c: object): Promise<{ supported?: boolean }> } }).VideoEncoder;
    if (VE) {
      const tries: Array<[string, string]> = [["h264", "avc1.42001f"], ["hevc", "hvc1.1.6.L93.B0"], ["vp9", "vp09.00.10.08"], ["av1", "av01.0.04M.08"], ["vp8", "vp8"]];
      for (const [name, codec] of tries) {
        try {
          const r = await VE.isConfigSupported({ codec, width: 1280, height: 720, bitrate: 2_000_000, framerate: 30 });
          if (r.supported) webCodecs.push(name);
        } catch {
          // Unsupported codec string.
        }
      }
    }
    return { threads: threaded(), webCodecs };
  },
};

const api = createApi(engine);

export const {
  probe,
  transcode,
  thumbnail,
  thumbnails,
  waveform,
  frames,
  samples,
  remux,
  trim,
  extractAudio,
  concat,
  capabilities,
  canEncode,
  canDecode,
} = api;

/** Starts the worker and compiles the module now, so the first job doesn't wait for it. */
export async function preload(): Promise<void> {
  release(await acquire());
}

/** Stops every worker; jobs running or waiting reject with an AbortError. The next job starts a fresh one. */
export function terminate(): void {
  const reason = new AbortError("terminated");
  for (const w of queue.splice(0)) w.fail(reason);
  shared?.kill(reason);
  shared = undefined;
  for (const h of pool.splice(0)) h.kill(reason);
}

export default api;
