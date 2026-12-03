/**
 * The public API, built once over any {@link Engine}. Each engine package
 * calls {@link createApi} and re-exports what it returns.
 *
 * @module
 */

import type { Engine, NativeInput, NativeJob, NativeReader, NativeResult, PreparedOutput, Task } from "./engine.js";
import { LOG_LEVELS, logLevelName } from "./engine.js";
import { AbortError, FFmpegError, InvalidArgumentError, IoError, toError } from "./errors.js";
import { chunkBytes, commonInput, commonOutput, descriptorFormat, extensionOf, mimeTypeFor } from "./io.js";
import type {
  AudioChunk,
  Capabilities,
  FramesInfo,
  FramesOptions,
  GraphInput,
  GraphTranscodeOptions,
  InputSource,
  JobOptions,
  MediaReader,
  OutputTarget,
  ProbeOptions,
  ProbeResult,
  SamplesInfo,
  SamplesOptions,
  ThumbnailOptions,
  ThumbnailResult,
  ThumbnailsOptions,
  Time,
  TranscodeOptions,
  TranscodeResult,
  VideoFrame,
  WaveformOptions,
  WaveformResult,
} from "./types.js";

/** Keys of JobOptions: stripped before options become JSON for the core. */
const JOB_KEYS = new Set(["signal", "onProgress", "progressInterval", "onLog", "logLevel", "threads", "output"]);

function optionsJson(options: object | undefined): string {
  if (!options) return "{}";
  return JSON.stringify(options, (key, value) => (JOB_KEYS.has(key) ? undefined : value));
}

function jobFrom(options: JobOptions | undefined): NativeJob {
  const level = options?.logLevel ?? "warning";
  if (!(level in LOG_LEVELS)) throw new InvalidArgumentError(`logLevel must be one of ${Object.keys(LOG_LEVELS).join(", ")}`);
  const threads = options?.threads ?? 0;
  if (!Number.isInteger(threads) || threads < 0) throw new InvalidArgumentError("threads must be a whole number ≥ 0");
  // A throwing callback must not take the process down (they run from engine
  // event handlers) nor stop the job: what it throws is dropped.
  const onProgress = options?.onProgress;
  const onLog = options?.onLog;
  return {
    signal: options?.signal,
    onProgress: onProgress ? (p) => { try { onProgress(p); } catch { /* the caller's bug: ignored */ } } : undefined,
    progressInterval: options?.progressInterval ?? 100,
    onLog: onLog ? (lvl, message) => { try { onLog({ level: lvl, message }); } catch { /* ignored */ } } : undefined,
    logLevel: level,
    threads,
  };
}

/** Seconds from a Time, for the TS-side helpers (the core parses its own). */
export function seconds(t: Time): number {
  if (typeof t === "number") {
    if (!Number.isFinite(t)) throw new InvalidArgumentError(`${t} is not a time`);
    return t;
  }
  const s = typeof t === "string" ? t.trim() : "";
  const bad = () => new InvalidArgumentError(`'${String(t)}' is not a time (seconds, "1:02.5" or "1500ms")`);
  if (s.endsWith("ms")) {
    const ms = s.slice(0, -2).trim();
    if (ms === "" || !Number.isFinite(Number(ms))) throw bad();
    return Number(ms) / 1000;
  }
  const parts = s.split(":");
  if (parts.length > 3 || parts.some((p) => p.trim() === "" || !Number.isFinite(Number(p)))) throw bad();
  return parts.map(Number).reduce((acc, p) => acc * 60 + p, 0);
}

/**
 * The first error thrown by the caller's own code during a job: an input's
 * read, a sink's write. The engine only sees "the read failed" and reports an
 * IO or invalid-input error; the job rejects with this one instead.
 */
interface UserFault {
  error?: unknown;
  where?: "input" | "output";
}

function fault(f: UserFault, where: "input" | "output", e: unknown): unknown {
  if (f.error === undefined) { f.error = e; f.where = where; }
  return e;
}

/** Wraps the reads of a JS-backed input: chunks are checked, failures remembered. */
function guardInput(i: NativeInput, f: UserFault): NativeInput {
  if (i.kind === "random") {
    const read = i.read;
    return {
      ...i,
      async read(offset, length) {
        try {
          return chunkBytes(await read(offset, length));
        } catch (e) {
          throw fault(f, "input", e);
        }
      },
    };
  }
  if (i.kind === "stream") {
    const read = i.read;
    return {
      ...i,
      async read() {
        try {
          const c = await read();
          return c == null ? null : chunkBytes(c);
        } catch (e) {
          throw fault(f, "input", e);
        }
      },
    };
  }
  return i;
}

function guardOutput(p: PreparedOutput, f: UserFault): PreparedOutput {
  const o = p.output;
  if (o.kind !== "sink") return p;
  const write = o.write, seek = o.seek;
  return {
    ...p,
    output: {
      ...o,
      write(chunk) {
        try {
          const r = write(chunk);
          return r && typeof (r as Promise<void>).then === "function" ? Promise.resolve(r).catch((e) => { throw fault(f, "output", e); }) : r;
        } catch (e) {
          throw fault(f, "output", e);
        }
      },
      ...(seek ? {
        seek(pos: number) {
          try {
            const r = seek(pos);
            return r && typeof (r as Promise<void>).then === "function" ? Promise.resolve(r).catch((e) => { throw fault(f, "output", e); }) : r;
          } catch (e) {
            throw fault(f, "output", e);
          }
        },
      } : {}),
    },
  };
}

/** The error a job rejects with: the caller's own, when their code failed first. */
function jobError(e: unknown, f: UserFault): Error {
  const err = toError(e);
  if (f.error === undefined || (err instanceof FFmpegError && err.code === "ABORTED")) return err;
  if (f.error instanceof FFmpegError) return f.error;
  const msg = f.error instanceof Error ? f.error.message : String(f.error);
  const out = new IoError(f.where === "output" ? `writing the output failed: ${msg}` : `reading the input failed: ${msg}`);
  (out as { cause?: unknown }).cause = f.error;
  return out;
}

/** Lets go of stream inputs: a probe reads only the start, the rest must not stay locked or downloading. */
function release(inputs: NativeInput[]) {
  for (const i of inputs) if (i.kind === "stream") try { i.cancel?.(); } catch { /* ignore */ }
}

/** Closes readers that were dropped without `close()` or a finished loop. */
const abandoned = typeof FinalizationRegistry !== "undefined"
  ? new FinalizationRegistry<() => void>((close) => close())
  : undefined;

/** What a reader holds; kept apart from the reader object, so a dropped reader can be collected and closed. */
interface ReaderState {
  opened?: Promise<NativeReader>;
  input?: NativeInput;
  done: boolean;
  closing?: Promise<void>;
  /** Aborts on the caller's signal or on close: stops an open still in progress. */
  abort: AbortController;
  unlink(): void;
}

function readerState(signal: AbortSignal | undefined): ReaderState {
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  if (signal?.aborted) abort.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return { done: false, abort, unlink: () => signal?.removeEventListener("abort", onAbort) };
}

function closeReader(st: ReaderState): Promise<void> {
  if (st.closing) return st.closing;
  st.done = true;
  abandoned?.unregister(st);
  st.unlink();
  const opened = st.opened;
  st.closing = (async () => {
    // Stops an open still in progress (and tells the engine the reader is done).
    st.abort.abort();
    if (!opened) return;
    const r = await opened.catch(() => null);
    try {
      await r?.close();
    } finally {
      if (st.input) release([st.input]);
    }
  })();
  return st.closing;
}

/** Made outside reader(), so it can't capture the reader object itself. */
function finalizer(st: ReaderState): () => void {
  return () => { void closeReader(st).catch(() => {}); };
}

export interface Api {
  /** Streams, duration, codecs, sizes, rotation, tags and chapters of a media file. Fast: reads only headers. */
  probe(input: InputSource, options?: ProbeOptions): Promise<ProbeResult>;
  /**
   * Convert, compress, resize, trim, rotate, re-container or join media.
   * Streams are copied untouched when nothing about them changes.
   * Pass an array to join inputs end to end.
   */
  transcode(input: InputSource | InputSource[], options?: TranscodeOptions): Promise<TranscodeResult>;
  /**
   * Several inputs through one FFmpeg filter graph (`-filter_complex`):
   * overlays, mixes, cross-fades, edits. See {@link GraphTranscodeOptions}.
   *
   * ```ts
   * await transcode({
   *   inputs: [{ input: clip, start: 2, end: 7 }, { input: logo, loop: true, duration: 5 }],
   *   graph: "[0:v][1:v]overlay=W-w-24:24:enable='between(t,1,4)'[v]",
   *   map: { video: "[v]", audio: "[0:a]" },
   *   video: { codec: "h264", maxSize: 1280 },
   * });
   * ```
   */
  transcode(job: GraphTranscodeOptions): Promise<TranscodeResult>;
  /** One still picture from a video (or an audio file's cover art). */
  thumbnail(input: InputSource, options?: ThumbnailOptions): Promise<ThumbnailResult>;
  /** Several stills: `count` evenly spaced, or at `times`. */
  thumbnails(input: InputSource, options: ThumbnailsOptions): Promise<ThumbnailResult[]>;
  /** Peaks and loudness of the audio in `buckets` values, for drawing a waveform. */
  waveform(input: InputSource, options?: WaveformOptions): Promise<WaveformResult>;
  /** Decoded video frames, as an async iterator. */
  frames(input: InputSource, options?: FramesOptions): MediaReader<VideoFrame, FramesInfo>;
  /** Decoded audio as PCM chunks, as an async iterator. */
  samples(input: InputSource, options?: SamplesOptions): MediaReader<AudioChunk, SamplesInfo>;

  /** Copy the streams into another container, without re-encoding: `.mov` → `.mp4`, `.mkv` → `.mp4`. */
  remux(input: InputSource, options?: TranscodeOptions): Promise<TranscodeResult>;
  /** Keep a part. `exact: false` copies the streams (instant, but starts at the keyframe before `start`). */
  trim(input: InputSource, options: TranscodeOptions & { exact?: boolean }): Promise<TranscodeResult>;
  /** The audio alone: copied when the container takes it (`.m4a` from an MP4's AAC), else encoded. */
  extractAudio(input: InputSource, options?: TranscodeOptions): Promise<TranscodeResult>;
  /** Join inputs end to end, scaling and resampling later ones to match the first. */
  concat(inputs: InputSource[], options?: TranscodeOptions): Promise<TranscodeResult>;

  /** What this build can decode, encode, read, write and filter. Cached. */
  capabilities(): Promise<Capabilities>;
  /** Whether an encoder exists for a codec (`"h264"`, `"opus"`) or encoder name. */
  canEncode(codec: string): Promise<boolean>;
  /** Whether a decoder exists for a codec. */
  canDecode(codec: string): Promise<boolean>;
  /** The engine this API runs on. */
  readonly engine: Engine["name"];
}

export function createApi(engine: Engine): Api {
  async function input(src: InputSource, signal?: AbortSignal): Promise<NativeInput> {
    const own = engine.input ? await engine.input(src, signal) : null;
    if (own) return own;
    const common = commonInput(src);
    if (common) return common;
    // Strings, URLs and { path } / { url } descriptors the engine didn't take.
    const format = descriptorFormat(src);
    let url: string;
    if (typeof src === "string") url = src;
    else if (src instanceof URL) url = src.href;
    else if (src && typeof src === "object" && "path" in src) url = (src as { path: string }).path;
    else if (src && typeof src === "object" && "url" in src) url = String((src as { url: string | URL }).url);
    else throw new InvalidArgumentError("unsupported input");
    return { kind: "url", url, ...(format ? { format } : {}) };
  }

  async function output(target: OutputTarget | undefined, format: string | undefined): Promise<PreparedOutput> {
    if (target === undefined) return { output: { kind: "memory", ...(format ? { format } : {}) } };
    const own = engine.output ? await engine.output(target, format) : null;
    if (own) return own;
    const common = commonOutput(target, format);
    if (common) return common;
    if (typeof target === "string" || target instanceof URL) {
      const url = typeof target === "string" ? target : target.href;
      return { output: { kind: "url", url, ...(format ? { format } : {}) } };
    }
    throw new InvalidArgumentError("unsupported output: pass a path, a WritableStream or { write(chunk) }");
  }

  function checkSignal(options?: JobOptions) {
    if (options?.signal?.aborted) throw new AbortError();
  }

  async function run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw toError(e);
    }
  }

  /**
   * One job, start to end: inputs and output resolved (abortable), the
   * caller's callbacks guarded, stream inputs let go of whatever happens.
   */
  async function execute(
    task: Task,
    sources: InputSource[],
    options: JobOptions | undefined,
    coreOptions: object | undefined,
    target?: () => Promise<PreparedOutput>,
  ): Promise<NativeResult> {
    checkSignal(options);
    const signal = options?.signal;
    const f: UserFault = {};
    const inputs: NativeInput[] = [];
    try {
      const settled = await Promise.allSettled(sources.map((s) => input(s, signal)));
      for (const r of settled) if (r.status === "fulfilled") inputs.push(r.value);
      for (const r of settled) if (r.status === "rejected") throw r.reason;
      const job = jobFrom(options);
      const prepared = target ? guardOutput(await target(), f) : undefined;
      try {
        checkSignal(options);
        const r = await engine.run(task, inputs.map((i) => guardInput(i, f)), prepared?.output ?? null, optionsJson(coreOptions), job);
        await prepared?.finish?.();
        return r;
      } catch (e) {
        const err = jobError(e, f);
        await prepared?.fail?.(err);
        throw err;
      }
    } catch (e) {
      if (signal?.aborted) throw new AbortError();
      throw e;
    } finally {
      release(inputs);
    }
  }

  const api: Api = {
    engine: engine.name,

    probe(src, options) {
      return run(async () => {
        const r = await execute("probe", [src], options, options);
        return JSON.parse(r.json) as ProbeResult;
      });
    },

    transcode(src: InputSource | InputSource[] | GraphTranscodeOptions, options: TranscodeOptions = {}) {
      if (isGraphJob(src)) return graphTranscode(src);
      return run(async () => {
        const sources = Array.isArray(src) ? src : [src];
        if (sources.length === 0) throw new InvalidArgumentError("transcode needs at least one input");
        const format = options.format;
        const opts = { ...options } as TranscodeOptions;
        if (typeof opts.video === "string") opts.video = { codec: opts.video };
        if (typeof opts.audio === "string") opts.audio = { codec: opts.audio };
        const r = await execute("transcode", sources, options, opts, () => output(options.output, format));
        const result = JSON.parse(r.json) as TranscodeResult;
        if (r.data) result.data = r.data;
        result.mimeType = mimeTypeFor(result.format, result.video != null);
        return result;
      });
    },

    thumbnail(src, options) {
      return run(async () => {
        const r = await execute("thumbnail", [src], options, options);
        const meta = JSON.parse(r.json) as Omit<ThumbnailResult, "data">;
        return { ...meta, data: r.data ?? new Uint8Array() };
      });
    },

    thumbnails(src, options) {
      return run(async () => {
        checkSignal(options);
        const { count, times, ...rest } = options;
        if (times) {
          if (!Array.isArray(times)) throw new InvalidArgumentError("times must be an array");
          times.forEach(seconds);  // the same errors as one thumbnail's `at`
          if (times.length === 0) return [];
          if (times.length > 1000) throw new InvalidArgumentError("at most 1000 times");
        } else if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 1000)) {
          throw new InvalidArgumentError("count must be 1–1000");
        }
        // One job: the input is opened once and sought from time to time.
        const r = await execute("thumbnail", [src], options, times ? { ...rest, times } : { ...rest, count: count ?? 8 });
        const meta = JSON.parse(r.json) as { images: Array<Omit<ThumbnailResult, "data"> & { size: number }> };
        const bytes = r.data ?? new Uint8Array();
        let at = 0;
        return meta.images.map(({ size, ...m }) => {
          const data = bytes.slice(at, at + size);
          at += size;
          return { ...m, data };
        });
      });
    },

    waveform(src, options) {
      return run(async () => {
        const r = await execute("waveform", [src], options, options);
        const meta = JSON.parse(r.json) as { buckets: number; duration: number; sampleRate: number; channels: number };
        const bytes = r.data ?? new Uint8Array(meta.buckets * 8);
        // Copy into an aligned buffer: the bytes may start at any offset.
        const all = new Float32Array(meta.buckets * 2);
        new Uint8Array(all.buffer).set(bytes.subarray(0, meta.buckets * 8));
        return {
          peaks: all.subarray(0, meta.buckets),
          rms: all.subarray(meta.buckets),
          duration: meta.duration,
          sampleRate: meta.sampleRate,
          channels: meta.channels,
        };
      });
    },

    frames(src, options) {
      return reader<VideoFrame, FramesInfo>("frames", src, options, (f) => ({
        time: f.time,
        duration: f.duration,
        width: f.width,
        height: f.height,
        pixelFormat: f.format,
        keyframe: f.keyframe,
        data: f.data,
        planes: f.planes,
      }));
    },

    samples(src, options) {
      return reader<AudioChunk, SamplesInfo>("samples", src, options, (f) => {
        const aligned = f.data.byteOffset % 4 === 0 ? f.data : f.data.slice();
        const data = f.format === "s16"
          ? new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 2)
          : new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
        return { time: f.time, duration: f.duration, sampleRate: f.sampleRate, channels: f.channels, samples: f.samples, format: f.format as "f32" | "s16", data };
      });
    },

    remux(src, options = {}) {
      return api.transcode(src, { ...options, video: options.video ?? "copy", audio: options.audio ?? "copy" });
    },

    trim(src, options) {
      const { exact = true, ...rest } = options;
      if (rest.start === undefined && rest.end === undefined && rest.duration === undefined)
        return Promise.reject(new InvalidArgumentError("trim needs start, end or duration"));
      return api.transcode(src, exact ? rest : { ...rest, video: rest.video ?? "copy", audio: rest.audio ?? "copy" });
    },

    extractAudio(src, options = {}) {
      const format = options.format ?? (typeof options.output === "string" ? undefined : "m4a");
      return api.transcode(src, { ...options, ...(format ? { format } : {}), video: false });
    },

    concat(inputs, options) {
      if (!Array.isArray(inputs) || inputs.length === 0) return Promise.reject(new InvalidArgumentError("concat needs inputs"));
      return api.transcode(inputs, options);
    },

    async capabilities() {
      return (capsPromise ??= (async () => {
        const core = JSON.parse(await engine.capabilities()) as Omit<Capabilities, "engine">;
        const extra = engine.extraCapabilities ? await engine.extraCapabilities() : {};
        return { engine: engine.name, ...core, ...extra } as Capabilities;
      })());
    },

    async canEncode(codec) {
      const caps = await api.capabilities();
      const c = codec.toLowerCase();
      const alias: Record<string, string> = { h265: "hevc", avc: "h264", mp3: "mp3", jpeg: "mjpeg", jpg: "mjpeg" };
      const want = alias[c] ?? c;
      return caps.encoders.some((e) => e.name === c || e.codec === want);
    },

    async canDecode(codec) {
      const caps = await api.capabilities();
      const c = codec.toLowerCase();
      return caps.decoders.some((d) => d.name === c || d.codec === c);
    },
  };

  let capsPromise: Promise<Capabilities> | undefined;

  /** transcode({ inputs, graph, map, files }): the media inputs, then the files, as one job's inputs. */
  function graphTranscode(job: GraphTranscodeOptions): Promise<TranscodeResult> {
    return run(async () => {
      const { inputs, files = {}, ...options } = job;
      if (!Array.isArray(inputs) || inputs.length === 0) throw new InvalidArgumentError("inputs must be a non-empty array");
      if (options.graph !== undefined && typeof options.graph !== "string") throw new InvalidArgumentError("graph must be a string");
      if (typeof files !== "object" || files === null || Array.isArray(files)) throw new InvalidArgumentError("files must be an object of name → source");
      const list: GraphInput[] = inputs.map((i) => (isGraphInput(i) ? i : { input: i }));
      const names = Object.keys(files);
      const sources = [...list.map((i) => i.input), ...names.map((n) => files[n]!)];
      const opts = { ...options } as GraphTranscodeOptions;
      if (typeof opts.video === "string") opts.video = { codec: opts.video };
      if (typeof opts.audio === "string") opts.audio = { codec: opts.audio };
      const core = { ...opts, inputs: list.map(({ input: _i, ...rest }) => rest), files: names };
      const r = await execute("transcode", sources, options, core, () => output(options.output, options.format));
      const result = JSON.parse(r.json) as TranscodeResult;
      if (r.data) result.data = r.data;
      result.mimeType = mimeTypeFor(result.format, result.video != null);
      return result;
    });
  }

  function reader<T, Info>(
    kind: "frames" | "samples",
    src: InputSource,
    options: (FramesOptions | SamplesOptions) | undefined,
    map: (f: import("./engine.js").NativeFrame) => T,
  ): MediaReader<T, Info> {
    let st = readerState(options?.signal);
    let opts = options;
    let closed = false;
    // An absolute end survives seeks (a duration counts from the first start).
    const endAbs = options?.end !== undefined ? seconds(options.end)
      : options?.duration !== undefined ? seconds(options.start ?? 0) + seconds(options.duration) : undefined;
    const open = (s: ReaderState) =>
      (s.opened ??= (async () => {
        checkSignal(opts);
        const f: UserFault = {};
        try {
          const job = jobFrom(opts);
          s.input = await input(src, s.abort.signal);
          if (s.abort.signal.aborted) throw new AbortError();
          return await engine.open(kind, guardInput(s.input, f), optionsJson(opts), { ...job, signal: s.abort.signal });
        } catch (e) {
          if (s.abort.signal.aborted) throw new AbortError();
          throw jobError(e, f);
        }
      })());
    const close = () => {
      closed = true;
      return closeReader(st);
    };
    const it: MediaReader<T, Info> = {
      async info() {
        return JSON.parse((await open(st)).info) as Info;
      },
      async next() {
        while (true) {
          const s = st;
          if (s.done) return { value: undefined, done: true };
          try {
            const r = await open(s);
            if (s !== st) continue;  // sought meanwhile: read from the new place
            if (s.done) return { value: undefined, done: true };
            const f = await r.next();
            if (s !== st) continue;
            if (!f) {
              await closeReader(s);
              return { value: undefined, done: true };
            }
            return { value: map(f), done: false };
          } catch (e) {
            if (s !== st) continue;
            await closeReader(s);
            throw toError(e);
          }
        }
      },
      async seek(time) {
        if (closed) throw new InvalidArgumentError("the reader is closed");
        const t = seconds(time);
        if (t < 0) throw new InvalidArgumentError("seek: the time must be ≥ 0");
        if (st.input?.kind === "stream")
          throw new InvalidArgumentError("seek needs an input that can be read again: a path, URL, bytes, Blob or random-access source");
        checkSignal(options);
        const old = st;
        st = readerState(options?.signal);
        if (endAbs !== undefined && t >= endAbs) st.done = true;  // past the end: nothing more
        abandoned?.register(it, finalizer(st), st);
        opts = { ...options, start: t, end: endAbs, duration: undefined } as typeof options;
        await closeReader(old);
      },
      async return() {
        await close();
        return { value: undefined, done: true };
      },
      close,
      [Symbol.asyncIterator]() {
        return it;
      },
    };
    abandoned?.register(it, finalizer(st), st);
    return it;
  }

  return api;
}

/** `transcode({ inputs })`: no input source has an `inputs` array. */
function isGraphJob(x: unknown): x is GraphTranscodeOptions {
  return typeof x === "object" && x !== null && !Array.isArray(x) && Array.isArray((x as { inputs?: unknown }).inputs);
}

/** `{ input, start, … }` rather than a source itself (no source has an `input` key). */
function isGraphInput(x: unknown): x is GraphInput {
  return typeof x === "object" && x !== null && !ArrayBuffer.isView(x) && "input" in x;
}

/** Whether a path's extension implies a container, for engines that need it. */
export function formatFromPath(path: string): string | undefined {
  const ext = extensionOf(path);
  return ext === "m4a" ? "ipod" : ext === "mkv" ? "matroska" : ext;
}

export { logLevelName };
