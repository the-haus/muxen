/**
 * The contract between the shared API and an engine (Node.js addon, WebAssembly
 * worker, React Native module). An engine implements this small interface;
 * everything users call is built on it in api.ts, once.
 *
 * Options cross as JSON strings (the core parses them); results come back as
 * JSON plus, for tasks that make media, the bytes.
 *
 * @module
 */

import type { EngineName, InputSource, LogLevel, OutputTarget, Progress } from "./types.js";

export type NativeInput =
  /** A path or URL FFmpeg opens itself. */
  | { kind: "url"; url: string; format?: string }
  /** Bytes in memory. */
  | { kind: "bytes"; data: Uint8Array; format?: string }
  /** Random access through a reader. */
  | { kind: "random"; size: number; read(offset: number, length: number): Promise<Uint8Array> | Uint8Array; format?: string }
  /** Front-to-back chunks; null at the end. The engine buffers what it may need to seek back to. */
  | { kind: "stream"; read(): Promise<Uint8Array | null>; size?: number; format?: string; cancel?(): void }
  /** Something only this engine understands (a web File handed to a worker). */
  | { kind: "native"; value: unknown; format?: string };

export type NativeOutput =
  | { kind: "url"; url: string; format?: string }
  | { kind: "memory"; format?: string }
  | { kind: "sink"; format?: string; write(chunk: Uint8Array): void | Promise<void>; seek?(position: number): void | Promise<void> }
  | { kind: "native"; value: unknown; format?: string };

/** What the engine needs to run a job. */
export interface NativeJob {
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  progressInterval: number;
  onLog?: (level: LogLevel, message: string) => void;
  logLevel: LogLevel;
  threads: number;
}

export type Task = "probe" | "transcode" | "thumbnail" | "waveform";

export interface NativeResult {
  json: string;
  data?: Uint8Array;
}

export interface NativeFrame {
  time: number;
  duration: number;
  width: number;
  height: number;
  channels: number;
  sampleRate: number;
  samples: number;
  keyframe: boolean;
  format: string;
  data: Uint8Array;
  planes: number[];
}

export interface NativeReader {
  /** JSON of FramesInfo / SamplesInfo. */
  info: string;
  next(): Promise<NativeFrame | null>;
  close(): Promise<void>;
}

export interface Engine {
  readonly name: EngineName;
  run(task: Task, inputs: NativeInput[], output: NativeOutput | null, options: string, job: NativeJob): Promise<NativeResult>;
  open(kind: "frames" | "samples", input: NativeInput, options: string, job: NativeJob): Promise<NativeReader>;
  /** JSON of the core's capabilities (without `engine`). */
  capabilities(): Promise<string>;
  /**
   * Engine-specific inputs (paths, platform file types); null to use the shared rules.
   * `signal` is the job's: anything slow here (an HTTP probe) must stop when it aborts.
   */
  input?(source: InputSource, signal?: AbortSignal): Promise<NativeInput | null> | NativeInput | null;
  /** Engine-specific outputs (paths, Node streams); null to use the shared rules. */
  output?(target: OutputTarget, format: string | undefined): Promise<PreparedOutput | null> | PreparedOutput | null;
  /** Extra capability fields (threads, WebCodecs). */
  extraCapabilities?(): Promise<Record<string, unknown>>;
}

/** An output ready for the engine, plus what to do once the job ends. */
export interface PreparedOutput {
  output: NativeOutput;
  /** Called after success (flush and close a stream). */
  finish?(): Promise<void>;
  /** Called after failure (abort a stream, remove a partial file). */
  fail?(error: unknown): Promise<void>;
}

export const LOG_LEVELS: Record<LogLevel, number> = { quiet: -8, error: 16, warning: 24, info: 32, verbose: 40, debug: 48 };

export function logLevelName(n: number): LogLevel {
  if (n <= 16) return "error";
  if (n <= 24) return "warning";
  if (n <= 32) return "info";
  if (n <= 40) return "verbose";
  return "debug";
}
