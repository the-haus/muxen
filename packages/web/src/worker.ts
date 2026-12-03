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
