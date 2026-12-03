/**
 * FFmpeg for Node.js.
 *
 * ```ts
 * import { probe, transcode, thumbnail } from "@ffmpeg-bindings/node";
 *
 * const info = await probe("clip.mov");
 * await transcode("clip.mov", { output: "clip.mp4", video: { codec: "h264", maxSize: 1280 } });
 * const { data } = await thumbnail("clip.mov", { at: 2, width: 640, format: "webp" });
 * ```
 *
 * Runs in-process (no `ffmpeg` binary, no child processes), one native thread
 * per job, with VideoToolbox on macOS. See the README for every option.
 *
 * @module
 */

import { open as fsOpen, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  AbortError,
  createApi,
  httpInput,
  isHttpUrl,
  type Engine,
  type InputSource,
  type NativeInput,
  type NativeJob,
  type OutputTarget,
  type PreparedOutput,
} from "@ffmpeg-bindings/shared";
import { loadAddon } from "./native.js";

export * from "@ffmpeg-bindings/shared";

// ---------------------------------------------------------------------------

function jobObject(job: NativeJob): object {
  return {
    threads: job.threads,
    progressInterval: job.progressInterval,
    logLevel: job.logLevel,
    ...(job.onProgress ? { onProgress: job.onProgress } : {}),
    ...(job.onLog ? { onLog: job.onLog } : {}),
  };
}

function isNodeWritable(v: unknown): v is NodeJS.WritableStream & { once: Function; writableNeedDrain?: boolean; end: Function } {
  return v != null && typeof v === "object" && typeof (v as NodeJS.WritableStream).write === "function" &&
    typeof (v as NodeJS.WritableStream).end === "function" && typeof (v as { once?: unknown }).once === "function";
}

function isFileHandle(v: unknown): v is FileHandle {
  return v != null && typeof v === "object" && typeof (v as FileHandle).fd === "number" && typeof (v as FileHandle).read === "function" &&
    typeof (v as FileHandle).stat === "function";
}

async function fileHandleInput(h: FileHandle, format?: string): Promise<NativeInput> {
  const { size } = await h.stat();
  return {
    kind: "random",
    size,
    ...(format ? { format } : {}),
    async read(offset, length) {
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await h.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    },
  };
}

const engine: Engine = {
  name: "node",

  async input(src: InputSource, signal?: AbortSignal) {
    const format = src && typeof src === "object" && "format" in src ? (src as { format?: string }).format : undefined;
    let s: unknown = src;
    // Descriptors { path } and { url }; a stream that happens to carry such a
    // property (http.IncomingMessage's request path, fs.ReadStream's file) is
    // read as the stream it is, by the shared input handling.
    const isStream = (v: object) => Symbol.asyncIterator in v || typeof (v as { getReader?: unknown }).getReader === "function";
    if (src && typeof src === "object" && !(src instanceof URL) && !isStream(src)) {
      if ("path" in src) s = (src as { path: string }).path;
      else if ("url" in src) s = (src as { url: string | URL }).url;
    }
    if (s instanceof URL) s = s.protocol === "file:" ? fileURLToPath(s) : s.href;
    if (typeof s === "string") {
      if (isHttpUrl(s)) return httpInput(s, format, signal ? { signal } : undefined);
      if (s.startsWith("file:")) s = fileURLToPath(s);
      return { kind: "url", url: s as string, ...(format ? { format } : {}) };
    }
    if (isFileHandle(src)) return fileHandleInput(src, format);
    return null;
  },

  async output(target: OutputTarget, format: string | undefined): Promise<PreparedOutput | null> {
    let t: unknown = target;
    if (t instanceof URL && t.protocol === "file:") t = fileURLToPath(t);
    if (typeof t === "string") return { output: { kind: "url", url: t, ...(format ? { format } : {}) } };
    if (isNodeWritable(target)) {
      const w = target;
      return {
        output: {
          kind: "sink",
          ...(format ? { format } : {}),
          write(chunk) {
            const ok = w.write(chunk);
            if (ok) return;
            return new Promise<void>((resolve, reject) => {
              const onDrain = () => { cleanup(); resolve(); };
              const onError = (e: unknown) => { cleanup(); reject(e); };
              const cleanup = () => { (w as any).off?.("drain", onDrain); (w as any).off?.("error", onError); };
              w.once("drain", onDrain);
              w.once("error", onError);
            });
          },
        },
        finish: () => new Promise<void>((resolve, reject) => {
          (w as any).once("error", reject);
          w.end(() => resolve());
        }),
        fail: async (e) => { (w as any).destroy?.(e instanceof Error ? e : undefined); },
      };
    }
    return null;
  },

  run(task, inputs, output, options, job) {
    const addon = loadAddon();
    if (job.signal?.aborted) return Promise.reject(new AbortError());
    const [promise, cancel] = addon.run(task, inputs, output, options, jobObject(job));
    const onAbort = () => {
      cancel();
      for (const i of inputs) if (i.kind === "stream") i.cancel?.();
    };
    job.signal?.addEventListener("abort", onAbort, { once: true });
    return promise.finally(() => job.signal?.removeEventListener("abort", onAbort));
  },

  async open(kind, input, options, job) {
    const addon = loadAddon();
    if (job.signal?.aborted) throw new AbortError();
    const [opening, cancel] = addon.open(kind, input, options, jobObject(job));
    // Until the reader exists, an abort stops the open (a stream that never delivers).
    const onOpenAbort = () => {
      cancel();
      if (input.kind === "stream") input.cancel?.();
    };
    job.signal?.addEventListener("abort", onOpenAbort, { once: true });
    let reader: Awaited<typeof opening>;
    try {
      reader = await opening;
    } finally {
      job.signal?.removeEventListener("abort", onOpenAbort);
    }
    if (job.signal?.aborted) {
      await reader.close();
      throw new AbortError();
    }
    const onAbort = () => {
      reader.close().catch(() => {});
      if (input.kind === "stream") input.cancel?.();
    };
    job.signal?.addEventListener("abort", onAbort, { once: true });
    return {
      info: reader.info,
      async next() {
        if (job.signal?.aborted) throw new AbortError();
        return (await reader.next()) as Awaited<ReturnType<import("@ffmpeg-bindings/shared").NativeReader["next"]>>;
      },
      async close() {
        job.signal?.removeEventListener("abort", onAbort);
        await reader.close();
      },
    };
  },

  async capabilities() {
    return loadAddon().capabilities();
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
  return loadAddon().version();
}

/** Opens a file for random-access reading, for when you want to keep the handle. */
export async function openFile(path: string): Promise<FileHandle> {
  await stat(path);
  return fsOpen(path, "r");
}

export default api;
