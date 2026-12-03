/**
 * FFmpeg for React Native, on iOS and Android.
 *
 * ```ts
 * import { probe, transcode, thumbnail } from "@ffmpeg-bindings/react-native";
 *
 * const info = await probe(videoUri);                    // file:// URI, path or https URL
 * await transcode(videoUri, { output: `${cacheDir}/out.mp4`, video: { codec: "h264", maxSize: 1280 } });
 * const { data } = await thumbnail(videoUri, { at: 1, width: 480 });
 * ```
 *
 * Every job runs on its own native thread; the JS thread only starts it and
 * receives the result. Encoding uses VideoToolbox (iOS) and MediaCodec
 * (Android) when they can, and software encoders when they can't.
 *
 * @module
 */

import { NitroModules } from "react-native-nitro-modules";
import {
  AbortError,
  createApi,
  InvalidArgumentError,
  LOG_LEVELS,
  logLevelName,
  toError,
  type Engine,
  type InputSource,
  type NativeFrame,
  type NativeInput,
  type NativeJob,
  type NativeOutput,
  type OutputTarget,
  type PreparedOutput,
} from "@ffmpeg-bindings/shared";
import type { FFmpeg, NativeRunResult } from "./specs/FFmpeg.nitro";

export * from "@ffmpeg-bindings/shared";

let native: FFmpeg | undefined;
function ffmpeg(): FFmpeg {
  native ??= NitroModules.createHybridObject<FFmpeg>("FFmpeg");
  return native;
}

let nextId = 1;

/** file:// URIs and plain paths both reach FFmpeg as paths. */
function toPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  return decodeURIComponent(uri.slice("file://".length));
}

function isUrlLike(s: string): boolean {
  return /^(https?|file):/i.test(s) || s.startsWith("/");
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) return data.buffer;
  return data.slice().buffer as ArrayBuffer;
}

async function readAll(i: Extract<NativeInput, { kind: "random" | "stream" }>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  if (i.kind === "random") {
    for (let o = 0; o < i.size; o += 8 << 20) {
      const c = await i.read(o, Math.min(8 << 20, i.size - o));
      parts.push(c);
      total += c.length;
    }
  } else {
    for (let c = await i.read(); c; c = await i.read()) {
      parts.push(c);
      total += c.length;
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** NativeInputs → the module's JSON plus the byte buffers it indexes. */
async function marshalInputs(inputs: NativeInput[]): Promise<{ json: object[]; buffers: ArrayBuffer[] }> {
  const buffers: ArrayBuffer[] = [];
  const json: object[] = [];
  for (const i of inputs) {
    const fmt = i.format ? { format: i.format } : {};
    if (i.kind === "url") json.push({ kind: "url", url: toPath(i.url), ...fmt });
    else if (i.kind === "native") throw new InvalidArgumentError("unsupported input");
    else {
      // Blobs, readers and streams arrive whole: FFmpeg on device reads memory fastest,
      // and a file path is the way to hand it something large.
      const data = i.kind === "bytes" ? i.data : await readAll(i);
      json.push({ kind: "bytes", index: buffers.length, ...fmt });
      buffers.push(toArrayBuffer(data));
    }
  }
  return { json, buffers };
}

function jobJson(job: NativeJob): string {
  return JSON.stringify({ threads: job.threads, progressInterval: job.progressInterval, logLevel: LOG_LEVELS[job.logLevel] ?? 24 });
}

const CODE = /\b(INVALID_ARGUMENT|INVALID_INPUT|NO_STREAM|UNSUPPORTED|ABORTED|LIMIT|IO|INTERNAL): ([\s\S]*)$/;

/** The module rejects with "CODE: message", which Nitro may prefix with the method name. */
function nativeError(e: unknown): Error {
  const text = e instanceof Error ? e.message : String(e);
  const m = CODE.exec(text);
  return toError(m ? new Error(`${m[1]}: ${m[2]}`) : e);
}

function toResult(r: Omit<NativeRunResult, "chunks">): { json: string; data?: Uint8Array } {
  return { json: r.json, ...(r.data ? { data: new Uint8Array(r.data) } : {}) };
}

const engine: Engine = {
  name: "react-native",

  input(src: InputSource): NativeInput | null {
    const format = src && typeof src === "object" && "format" in src ? (src as { format?: string }).format : undefined;
    let s: unknown = src;
    if (src && typeof src === "object" && !(src instanceof URL)) {
      if ("path" in src) s = (src as { path: string }).path;
      else if ("uri" in src) s = (src as { uri: string }).uri;
      else if ("url" in src) s = (src as { url: string | URL }).url;
    }
    if (s instanceof URL) s = s.href;
    if (typeof s === "string") {
      if (/^content:/i.test(s))
        throw new InvalidArgumentError("content:// URIs can't be opened by path: copy the file to the cache directory first (expo-file-system)");
      if (isUrlLike(s) || !/^[a-z]+:/i.test(s)) return { kind: "url", url: s, ...(format ? { format } : {}) };
      throw new InvalidArgumentError(`can't open ${s.slice(0, s.indexOf(":") + 1)} URIs: pass a file path, file:// or http(s) URL, or bytes`);
    }
    return null;
  },

  output(target: OutputTarget, format: string | undefined): PreparedOutput | null {
    let t: unknown = target;
    if (t instanceof URL) t = t.href;
    if (typeof t === "string") return { output: { kind: "url", url: toPath(t), ...(format ? { format } : {}) } };
    return null;
  },

  async run(task, inputs, output, options, job) {
    if (job.signal?.aborted) throw new AbortError();
    const { json, buffers } = await marshalInputs(inputs);
    const id = nextId++;
    const m = ffmpeg();
    // A JS sink (a stream or callback) receives the bytes as the native side
    // writes them; writes are chained so a slow sink sees them in order.
    let sink: Extract<NativeOutput, { kind: "sink" }> | undefined;
    let out: object | null = null;
    if (output) {
      const fmt = output.format ? { format: output.format } : {};
      if (output.kind === "url") out = { kind: "url", url: toPath(output.url), ...fmt };
      else if (output.kind === "memory") out = { kind: "memory", ...fmt };
      else if (output.kind === "sink") { sink = output; out = { kind: "sink", ...fmt }; }
      else throw new InvalidArgumentError("unsupported output on React Native");
    }
    let writes: Promise<void> = Promise.resolve();
    let writeError: unknown;
    let received = 0;
    let expected = -1;
    let allReceived: () => void = () => {};
    const arrived = new Promise<void>((resolve) => (allReceived = resolve));
    const onChunk = sink
      ? (data: ArrayBuffer) => {
          received++;
          writes = writes.then(() => sink!.write(new Uint8Array(data))).catch((e) => {
            writeError ??= e;
            m.cancel(id);
          });
          if (received === expected) allReceived();
        }
      : undefined;
    const onAbort = () => m.cancel(id);
    job.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const r = await m.run(
        id,
        task,
        JSON.stringify(json),
        buffers,
        JSON.stringify(out),
        options,
        jobJson(job),
        job.onProgress ? (p: string) => job.onProgress!(JSON.parse(p)) : undefined,
        job.onLog ? (level: number, line: string) => job.onLog!(logLevelName(level), line) : undefined,
        onChunk,
      );
      // The result can overtake the last chunk callbacks: wait for every one.
      if (sink && r.chunks !== undefined && received < r.chunks) {
        expected = r.chunks;
        await arrived;
      }
      await writes;
      if (writeError) throw writeError;
      return toResult(r);
    } catch (e) {
      await writes;
      if (writeError) throw writeError;
      if (job.signal?.aborted) throw new AbortError();
      throw nativeError(e);
    } finally {
      job.signal?.removeEventListener("abort", onAbort);
    }
  },

  async open(kind, input, options, job) {
    const { json, buffers } = await marshalInputs([input]);
    const id = nextId++;
    const m = ffmpeg();
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      job.signal?.removeEventListener("abort", onAbort);
      await m.closeReader(id);
    };
    const onAbort = () => {
      m.cancel(id);
      void close();
    };
    job.signal?.addEventListener("abort", onAbort, { once: true });
    let info: string;
    try {
      info = await m.openReader(id, kind, JSON.stringify(json[0]), buffers, options, jobJson(job));
    } catch (e) {
      await close();
      throw nativeError(e);
    }
    return {
      info,
      async next() {
        if (job.signal?.aborted) throw new AbortError();
        if (closed) return null;
        let r: NativeRunResult;
        try {
          r = await m.readNext(id);
        } catch (e) {
          throw nativeError(e);
        }
        if (r.json === "null") return null;
        const meta = JSON.parse(r.json) as Omit<NativeFrame, "data">;
        return { ...meta, data: r.data ? new Uint8Array(r.data) : new Uint8Array() };
      },
      close,
    };
  },

  async capabilities() {
    return ffmpeg().capabilities();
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

/** The FFmpeg version inside this build. */
export function ffmpegVersion(): string {
  return ffmpeg().version();
}

export default api;
