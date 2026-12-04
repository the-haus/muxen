/** Messages between the page and a host worker. */

export type WorkerInput =
  | { kind: "blob"; blob: Blob; format?: string }
  | { kind: "bytes"; data: Uint8Array; format?: string }
  | { kind: "http"; url: string; size: number; format?: string }
  | { kind: "path"; path: string; format?: string };

export type WorkerOutput =
  | { kind: "memory"; format?: string }
  | { kind: "chunks"; format?: string }
  | { kind: "opfs"; handle: FileSystemFileHandle; format?: string };

export interface WorkerJob {
  threads: number;
  progressInterval: number;
  logLevel: string;
  progress: boolean;
  log: boolean;
  /** A transcode's H.264 video through WebCodecs when the browser can (video.hardware "prefer" or "require"). */
  webcodecs?: "prefer" | "require";
}

export type ToWorker =
  | { t: "init"; variant: "mt" | "st"; base?: string; warm?: number }
  | { t: "caps"; id: number }
  | { t: "run"; id: number; task: string; inputs: WorkerInput[]; output: WorkerOutput | null; options: string; job: WorkerJob }
  | { t: "cancel"; id: number }
  | { t: "open"; id: number; kind: "frames" | "samples"; input: WorkerInput; options: string; job: WorkerJob }
  /** `reader` is the open request's id; `id` is this request's own (a close may overtake an open or a next). */
  | { t: "next"; id: number; reader: number }
  | { t: "close"; id: number; reader: number };

export type FromWorker =
  | { t: "ready"; version: string }
  | { t: "progress"; id: number; progress: import("@muxen/core").Progress }
  | { t: "log"; id: number; level: string; message: string }
  | { t: "chunk"; id: number; data: Uint8Array }
  | { t: "done"; id: number; json: string; data?: Uint8Array }
  | { t: "error"; id: number; code: string; message: string }
  /** The module is unusable (it aborted: out of memory, a trap): the page replaces the worker. */
  | { t: "fatal"; message: string };
