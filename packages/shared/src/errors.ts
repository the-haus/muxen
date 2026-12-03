/**
 * Errors. Every rejection from the library is an {@link FFmpegError} with a
 * stable `code`; each code also has its own class, so you can `instanceof`.
 *
 * ```ts
 * try { await transcode(file, { limits: { maxDuration: 60 } }) }
 * catch (e) {
 *   if (e instanceof LimitError) return tooLong();
 *   if (e instanceof InvalidInputError) return notAVideo();
 *   throw e;
 * }
 * ```
 */

export type ErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_INPUT"
  | "NO_STREAM"
  | "UNSUPPORTED"
  | "ABORTED"
  | "LIMIT"
  | "IO"
  | "INTERNAL";

export class FFmpegError extends Error {
  /** Stable: switch on this, not on the message. */
  readonly code: ErrorCode;
  /** FFmpeg's last warning/error log lines, when there were any. */
  readonly log: string;

  constructor(code: ErrorCode, message: string, log = "") {
    super(message);
    this.name = "FFmpegError";
    this.code = code;
    this.log = log;
  }
}

/** The options are wrong: a bad codec name, a negative time, an invalid filter. */
export class InvalidArgumentError extends FFmpegError {
  constructor(message: string, log = "") { super("INVALID_ARGUMENT", message, log); this.name = "InvalidArgumentError"; }
}
/** The input isn't media FFmpeg can read, or is damaged beyond use. */
export class InvalidInputError extends FFmpegError {
  constructor(message: string, log = "") { super("INVALID_INPUT", message, log); this.name = "InvalidInputError"; }
}
/** The input has no stream of the kind needed (no audio for a waveform…). */
export class NoStreamError extends FFmpegError {
  constructor(message: string, log = "") { super("NO_STREAM", message, log); this.name = "NoStreamError"; }
}
/** This build can't do it: no decoder, encoder, muxer or filter for it. See `capabilities()`. */
export class UnsupportedError extends FFmpegError {
  constructor(message: string, log = "") { super("UNSUPPORTED", message, log); this.name = "UnsupportedError"; }
}
/** The job was aborted through its `signal`. Named `AbortError` like the DOM's. */
export class AbortError extends FFmpegError {
  constructor(message = "aborted", log = "") { super("ABORTED", message, log); this.name = "AbortError"; }
}
/** A `limits` bound was exceeded, or memory ran out. */
export class LimitError extends FFmpegError {
  constructor(message: string, log = "") { super("LIMIT", message, log); this.name = "LimitError"; }
}
/** Reading the input or writing the output failed. */
export class IoError extends FFmpegError {
  constructor(message: string, log = "") { super("IO", message, log); this.name = "IoError"; }
}
/** A bug, or an FFmpeg failure with no better category. Please report it. */
export class InternalError extends FFmpegError {
  constructor(message: string, log = "") { super("INTERNAL", message, log); this.name = "InternalError"; }
}

const CLASSES: Record<ErrorCode, new (m: string, l?: string) => FFmpegError> = {
  INVALID_ARGUMENT: InvalidArgumentError,
  INVALID_INPUT: InvalidInputError,
  NO_STREAM: NoStreamError,
  UNSUPPORTED: UnsupportedError,
  ABORTED: AbortError,
  LIMIT: LimitError,
  IO: IoError,
  INTERNAL: InternalError,
};

/** Builds the error for a code; the message's first line is the message, the rest FFmpeg's log. */
export function makeError(code: string, message: string): FFmpegError {
  const Cls = CLASSES[code as ErrorCode] ?? InternalError;
  const nl = message.indexOf("\n");
  return nl < 0 ? new Cls(message) : new Cls(message.slice(0, nl), message.slice(nl + 1));
}

/**
 * Engines reject with `"CODE: message"` strings or errors carrying them
 * (that crosses every bridge: N-API, postMessage, JSI). Turns those into
 * typed errors; anything else becomes an InternalError.
 */
export function toError(e: unknown): Error {
  if (e instanceof FFmpegError) return e;
  if (e && typeof e === "object" && "code" in e && typeof (e as { code: unknown }).code === "string" && (e as { code: string }).code in CLASSES) {
    return makeError((e as { code: string }).code, String((e as { message?: unknown }).message ?? ""));
  }
  const text = e instanceof Error ? e.message : String(e);
  const m = /^([A-Z_]+): ([\s\S]*)$/.exec(text);
  if (m && m[1]! in CLASSES) return makeError(m[1]!, m[2]!);
  if (e instanceof Error && e.name === "AbortError") return new AbortError(e.message);
  return e instanceof Error ? e : new InternalError(text);
}
