/**
 * The native module: one C++ HybridObject over the core, shared by iOS and
 * Android. Nobody calls this directly: src/index.ts builds the public API on it.
 *
 * Options and results cross as JSON (the core's own format); media crosses as
 * ArrayBuffers. Every job runs on its own native thread; callbacks are called
 * back on the JS thread.
 */
import type { HybridObject } from "react-native-nitro-modules";

/** A finished task, or one step of a reader. */
export interface NativeRunResult {
  /** The result JSON; for a reader step, the frame's metadata or "null" at the end. */
  json: string;
  /** Media produced in memory, or the frame's pixels/samples. */
  data?: ArrayBuffer;
  /** How many chunks went to `onChunk`: JS waits for all of them before it resolves. */
  chunks?: number;
}

export interface FFmpeg extends HybridObject<{ ios: "c++"; android: "c++" }> {
  /**
   * Starts a task. `inputsJson` is an array of `{kind:"url",url}` or
   * `{kind:"bytes",index}` (into `buffers`), each with an optional `format`.
   * `outputJson` is null, `{kind:"memory"}`, `{kind:"url",url}` or
   * `{kind:"sink"}`: the bytes stream to `onChunk` as they are written
   * (fragmented MP4 for MP4, as for any sink that can't seek).
   * `jobJson`: `{threads, progressInterval (ms), logLevel (number)}`.
   */
  run(
    id: number,
    task: string,
    inputsJson: string,
    buffers: ArrayBuffer[],
    outputJson: string,
    optionsJson: string,
    jobJson: string,
    onProgress?: (progressJson: string) => void,
    onLog?: (level: number, line: string) => void,
    onChunk?: (data: ArrayBuffer) => void,
  ): Promise<NativeRunResult>;
  /** Cancels a task or reader; it rejects with ABORTED at its next check. */
  cancel(id: number): void;

  /** Opens a frame ("frames") or sample ("samples") reader; resolves with its info JSON. */
  openReader(id: number, kind: string, inputJson: string, buffers: ArrayBuffer[], optionsJson: string, jobJson: string): Promise<string>;
  /** The next frame or chunk; json is "null" at the end. */
  readNext(id: number): Promise<NativeRunResult>;
  closeReader(id: number): Promise<void>;

  /** The build's capabilities as JSON. */
  capabilities(): string;
  /** FFmpeg's version string. */
  version(): string;
}
