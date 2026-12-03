/**
 * Turning the many things users pass as input/output into the few kinds an
 * engine understands. Engines handle their own platform types first (paths,
 * Node streams, web Files), then fall back to these shared rules.
 *
 * @module
 */

import type { NativeInput, PreparedOutput } from "./engine.js";
import { InvalidArgumentError, IoError } from "./errors.js";
import type { ByteSink, InputSource, OutputTarget, RandomAccessSource } from "./types.js";

export function isBlob(v: unknown): v is Blob {
  return typeof Blob !== "undefined" && v instanceof Blob;
}

export function isReadableStream(v: unknown): v is ReadableStream<Uint8Array> {
  return typeof ReadableStream !== "undefined" && v instanceof ReadableStream;
}

export function isAsyncIterable(v: unknown): v is AsyncIterable<Uint8Array> {
  return v != null && typeof (v as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function";
}

export function isRandomAccess(v: unknown): v is RandomAccessSource {
  return v != null && typeof v === "object" && typeof (v as RandomAccessSource).read === "function" &&
    typeof (v as RandomAccessSource).size === "number";
}

export function toBytes(v: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return new Uint8Array(v);
}

/** A Blob read in slices: random access without loading it. */
export function blobSource(blob: Blob): RandomAccessSource {
  return {
    size: blob.size,
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

/** A stream chunk as bytes; anything else is the caller's bug, never silently coerced. */
export function chunkBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return toBytes(value);
  const what = value === null ? "null" : typeof value === "object" ? (value as object).constructor?.name ?? "object" : typeof value;
  throw new InvalidArgumentError(`the input stream yielded ${what}, not bytes (Uint8Array, ArrayBuffer or a typed array)`);
}

/** Pull-based reader over a web stream or any async iterable. */
export function streamReader(src: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): { read(): Promise<Uint8Array | null>; cancel(): void } {
  let cancelled = false;
  if (isReadableStream(src)) {
    const reader = src.getReader();
    return {
      async read() {
        if (cancelled) return null;
        const { value, done } = await reader.read();
        return done ? null : chunkBytes(value);
      },
      cancel() {
        if (cancelled) return;
        cancelled = true;
        reader.cancel().catch(() => {});
      },
    };
  }
  const it = src[Symbol.asyncIterator]();
  return {
    async read() {
      if (cancelled) return null;
      const { value, done } = await it.next();
      return done ? null : chunkBytes(value);
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      try {
        // A generator that is mid-await throws if returned: nothing to do about that.
        Promise.resolve(it.return?.()).catch(() => {});
      } catch {
        // A synchronous throw from return(): ignore.
      }
    },
  };
}

/** The shared input rules. Returns null for strings and URLs, which engines resolve. */
export function commonInput(src: InputSource): NativeInput | null {
  if (src == null) throw new InvalidArgumentError("no input given");
  if (typeof src === "string" || src instanceof URL) return null;
  if (src instanceof ArrayBuffer || ArrayBuffer.isView(src)) return { kind: "bytes", data: toBytes(src) };
  if (isBlob(src)) return { kind: "random", ...blobSource(src) };
  if (isReadableStream(src)) return { kind: "stream", ...streamReader(src) };
  if (isRandomAccess(src)) return { kind: "random", size: src.size, read: src.read.bind(src) };
  if (typeof src === "object") {
    const d = src as Record<string, unknown>;
    const format = typeof d.format === "string" ? d.format : undefined;
    const withFormat = (n: NativeInput | null): NativeInput | null => (n && format ? { ...n, format } : n);
    if ("data" in d && d.data != null) return withFormat({ kind: "bytes", data: toBytes(d.data as ArrayBuffer) });
    if ("blob" in d && isBlob(d.blob)) return withFormat({ kind: "random", ...blobSource(d.blob) });
    if ("source" in d && isRandomAccess(d.source)) return withFormat({ kind: "random", size: d.source.size, read: d.source.read.bind(d.source) });
    if ("stream" in d && d.stream != null) {
      const r = streamReader(d.stream as ReadableStream<Uint8Array>);
      return withFormat({ kind: "stream", ...r, ...(typeof d.size === "number" ? { size: d.size } : {}) });
    }
    // A stream first: Node streams carry .path (fs.ReadStream) or .url
    // (http.IncomingMessage, the request path) without being descriptors.
    if (isAsyncIterable(src)) return { kind: "stream", ...streamReader(src) };
    if ("path" in d || "url" in d) return null;
  }
  throw new InvalidArgumentError("unsupported input: pass a path, URL, bytes, Blob, stream or { source }");
}

/** The format named by a descriptor (`{ path, format }`), if any. */
export function descriptorFormat(src: InputSource): string | undefined {
  if (src && typeof src === "object" && !(src instanceof URL) && "format" in src && typeof (src as { format?: unknown }).format === "string") {
    return (src as { format: string }).format;
  }
  return undefined;
}

/** The shared output rules: sinks and web streams. Null for what engines resolve (paths). */
export function commonOutput(target: OutputTarget, format: string | undefined): PreparedOutput | null {
  if (typeof target === "string" || target instanceof URL) return null;
  if (typeof WritableStream !== "undefined" && target instanceof WritableStream) {
    const writer = target.getWriter();
    return {
      output: { kind: "sink", ...(format ? { format } : {}), write: (chunk) => writer.write(chunk.slice()) },
      finish: () => writer.close(),
      fail: (e) => writer.abort(e).catch(() => {}),
    };
  }
  const sink = target as ByteSink;
  if (sink && typeof sink.write === "function") {
    return {
      output: {
        kind: "sink",
        ...(format ? { format } : {}),
        write: (chunk) => {
          const r = sink.write(chunk.slice());
          return typeof r === "boolean" ? undefined : r; // Node.js Writables are handled (with drain) by the Node engine
        },
        ...(sink.seek ? { seek: (p: number) => sink.seek!(p) } : {}),
      },
      finish: async () => { await sink.close?.(); },
      fail: async () => { await sink.close?.(); },
    };
  }
  return null;
}

/** The extension of a path or URL, lower-case, without the dot. */
export function extensionOf(path: string): string | undefined {
  const clean = path.split(/[?#]/)[0] ?? "";
  const m = /\.([a-z0-9]+)$/i.exec(clean);
  return m ? m[1]!.toLowerCase() : undefined;
}

const MIME: Record<string, string> = {
  mp4: "video/mp4", mov: "video/quicktime", ipod: "audio/mp4", m4a: "audio/mp4", "3gp": "video/3gpp",
  webm: "video/webm", matroska: "video/x-matroska", mkv: "video/x-matroska", ogg: "audio/ogg", opus: "audio/ogg; codecs=opus",
  mp3: "audio/mpeg", adts: "audio/aac", aac: "audio/aac", wav: "audio/wav", flac: "audio/flac", aiff: "audio/aiff",
  caf: "audio/x-caf", gif: "image/gif", apng: "image/apng", webp: "image/webp", mpegts: "video/mp2t", ivf: "video/x-ivf",
  image2: "image/jpeg", image2pipe: "image/jpeg", mjpeg: "image/jpeg", png: "image/png",
};

/** The MIME type for a muxer; audio-only MP4/WebM get audio types. */
export function mimeTypeFor(format: string, hasVideo: boolean): string {
  if (!hasVideo) {
    if (format === "mp4" || format === "mov") return "audio/mp4";
    if (format === "webm") return "audio/webm";
    if (format === "matroska") return "audio/x-matroska";
  }
  return MIME[format] ?? "application/octet-stream";
}

/**
 * An http(s) URL as an input, through `fetch`: random access with Range
 * requests when the server allows them (read in 1 MiB blocks), else one
 * streamed GET. The same on every engine, whatever TLS the native build has.
 *
 * `init.signal` aborts every request: the probe, each range read and the stream.
 */
export async function httpInput(url: string, format?: string, init?: RequestInit): Promise<NativeInput> {
  const fmt = format ? { format } : {};
  const headers = (extra: Record<string, string>) => ({ ...(init?.headers as Record<string, string> | undefined), ...extra });
  const aborted = () => init?.signal?.aborted === true;
  let size = -1;
  let ranges = false;
  try {
    const head = await fetch(url, { ...init, method: "HEAD" });
    if (head.ok) {
      size = Number(head.headers.get("content-length") ?? -1);
      ranges = (head.headers.get("accept-ranges") ?? "").includes("bytes");
    }
  } catch (e) {
    if (aborted()) throw e;
    // Some servers refuse HEAD: fall through to a probe with a range GET.
  }
  if (!ranges || !(size > 0)) {
    const probe = await fetch(url, { ...init, headers: headers({ Range: "bytes=0-0" }) });
    const cr = probe.headers.get("content-range");
    if (probe.status === 206 && cr) {
      const total = Number(cr.split("/")[1]);
      if (total > 0) { size = total; ranges = true; }
    } else {
      ranges = false;
    }
    await probe.body?.cancel().catch(() => {});
  }
  if (ranges && size > 0) {
    return {
      kind: "random",
      size,
      ...fmt,
      async read(offset, length) {
        const end = Math.min(size, offset + length) - 1;
        if (end < offset) return new Uint8Array();
        const r = await fetch(url, { ...init, headers: headers({ Range: `bytes=${offset}-${end}` }) });
        // Past the real end (the server's size was a lie): the end of the input.
        if (r.status === 416) { await r.body?.cancel().catch(() => {}); return new Uint8Array(); }
        if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new IoError(`HTTP ${r.status} reading ${url}`); }
        if (r.status === 206) return new Uint8Array(await r.arrayBuffer());
        // A 200 to a range request: the whole body. Read up to our part, keep it, hang up.
        return sliceOfBody(r, offset, end + 1 - offset);
      },
    };
  }
  const res = await fetch(url, init);
  if (!res.ok || !res.body) { await res.body?.cancel().catch(() => {}); throw new IoError(`HTTP ${res.status} for ${url}`); }
  return { kind: "stream", ...streamReader(res.body), ...(size > 0 ? { size } : {}), ...fmt };
}

/** Bytes [offset, offset + length) of a response's body, reading no further. */
async function sliceOfBody(r: Response, offset: number, length: number): Promise<Uint8Array> {
  if (!r.body) return new Uint8Array();
  const out = new Uint8Array(length);
  let filled = 0;
  let at = 0;
  const reader = r.body.getReader();
  try {
    while (filled < length) {
      const { value, done } = await reader.read();
      if (done) break;
      const from = Math.max(0, offset - at);
      if (from < value.length) {
        const part = value.subarray(from, Math.min(value.length, from + length - filled));
        out.set(part, filled);
        filled += part.length;
      }
      at += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return out.subarray(0, filled);
}

export function isHttpUrl(s: string): boolean {
  return /^https?:\/\//i.test(s);
}
