/**
 * The Muxen API: every option and result, on every platform.
 *
 * This file is the contract. The Node.js, WebAssembly and React Native
 * engines take exactly these options and return exactly these results; the
 * C++ core reads the same shapes as JSON. If a field is documented here, it
 * works everywhere (unless its doc names a platform).
 *
 * @module
 */

// ---------------------------------------------------------------------------
// Time

/**
 * A point or length in time: seconds as a number (`12.5`), or a string —
 * `"1:02.5"` (m:ss), `"01:02:03.250"` (h:mm:ss), `"62.5"` or `"1500ms"`.
 * Negative times and strings that aren't one of these are an
 * `InvalidArgumentError`, never silently the default.
 */
export type Time = number | string;

// ---------------------------------------------------------------------------
// Inputs and outputs

/**
 * A random-access byte source: the engine reads `length` bytes at `offset`,
 * in any order. The fastest way to hand the engine something that isn't a
 * path: a `Blob` slice, a file handle, HTTP range requests, a database row…
 */
export interface RandomAccessSource {
  /** Total size in bytes. */
  size: number;
  /** Bytes from `offset`; fewer than `length` only at the end. */
  read(offset: number, length: number): Promise<Uint8Array> | Uint8Array;
}

/**
 * Something the engine can read media from.
 *
 * - `string`: a path (Node.js, React Native `file://`), or an `http(s)://` URL.
 * - `URL`: a `file:` or `http(s):` URL.
 * - `Uint8Array`, `ArrayBuffer`, any typed array or `DataView`: bytes in memory.
 * - `Blob` / `File`: read in slices as needed, never copied whole.
 * - `ReadableStream<Uint8Array>`, Node.js `Readable`, `AsyncIterable<Uint8Array>`:
 *   read once, front to back. Formats that need to seek (an MP4 with its index
 *   at the end) are buffered as needed.
 * - {@link RandomAccessSource}: random access through your own reader.
 * - `{ path }`, `{ url }`, `{ data }`, `{ stream }`, `{ blob }`: the same, spelled
 *   out, optionally with `format` to name the container when it can't be
 *   detected (raw streams, unusual extensions).
 */
export type InputSource =
  | string
  | URL
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | RandomAccessSource
  | FileHandleLike
  | InputDescriptor;

/** A Node.js `FileHandle` (from `fs/promises` `open()`), read by position. Node.js only. */
export interface FileHandleLike {
  readonly fd: number;
  stat(): Promise<{ size: number | bigint }>;
  read(...args: any[]): Promise<{ bytesRead: number }>;
}

export type InputDescriptor =
  | { path: string; format?: string }
  | { url: string | URL; format?: string }
  | { data: ArrayBuffer | ArrayBufferView; format?: string }
  | { blob: Blob; format?: string }
  | { stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>; format?: string; size?: number }
  | { source: RandomAccessSource; format?: string };

/**
 * A writable byte sink. `write` may return a promise: the engine waits for it
 * (backpressure). With `seek`, MP4/MOV are written normally; without it they
 * are written as fragmented MP4, which every player and MSE accept.
 */
export interface ByteSink {
  /** A Node.js `Writable` fits as is: a `false` return waits for `drain`. */
  write(chunk: Uint8Array): void | boolean | Promise<void>;
  seek?(position: number): void | Promise<void>;
  close?(): void | Promise<void>;
}

/**
 * Where output goes. Omitted: the result carries the bytes in `data`.
 *
 * - `string`: a path to write (Node.js, React Native).
 * - `WritableStream<Uint8Array>`, Node.js `Writable`, {@link ByteSink}: streamed.
 * - `FileSystemFileHandle` (web): an OPFS file (`navigator.storage.getDirectory()`)
 *   is written in place from the worker, seekable, never held in memory
 *   whole. Other handles (`showSaveFilePicker()`) are written through
 *   `createWritable()` as a stream, so MP4 comes out fragmented.
 */
export type OutputTarget = string | URL | WritableStream<Uint8Array> | ByteSink | FileSystemFileHandleLike;

/** The part of `FileSystemFileHandle` the web engine uses. */
export interface FileSystemFileHandleLike {
  kind: "file";
  name: string;
  createWritable(options?: { keepExistingData?: boolean }): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Jobs

/** Reported while a job runs, at most every `progressInterval` ms. */
export interface Progress {
  /** Seconds of output done. */
  time: number;
  /** Seconds of output expected; 0 when unknown (a live stream). */
  duration: number;
  /**
   * `time / duration` in [0, 1]; -1 when the duration is unknown. It never
   * goes down, and is 1 only in the last update, when the output is complete.
   */
  ratio: number;
  /** Video frames encoded so far. */
  frames: number;
  /** Frames encoded per second. */
  fps: number;
  /** Seconds of output per second of work (`4` = four times real time). */
  speed: number;
  /** Bytes written so far. */
  bytes: number;
  /**
   * What the job is doing. `"decode"` while the inputs are read (decoding,
   * filtering and encoding go together); `"graph"` once they are read and the
   * filters give what they still hold; `"encode"` while the encoders give
   * theirs; `"mux"` while the output is finished (the trailer, the index moved
   * to the front). Stages only move forward, and each change is reported at
   * once, between the usual `progressInterval` updates. Tasks other than
   * `transcode` stay in `"decode"`.
   */
  stage: ProgressStage;
  /** Milliseconds still to go, estimated from the time so far; -1 when unknown, 0 at the end. */
  etaMs: number;
}

/** See {@link Progress.stage}. */
export type ProgressStage = "decode" | "graph" | "encode" | "mux";

export type LogLevel = "quiet" | "error" | "warning" | "info" | "verbose" | "debug";

/** One line of FFmpeg's log. */
export interface LogLine {
  level: LogLevel;
  message: string;
}

/** Options every task takes. */
export interface JobOptions {
  /** Abort the job: it rejects with an `AbortError` and frees everything at once. */
  signal?: AbortSignal;
  /** Called with progress, at most every `progressInterval` ms. */
  onProgress?: (progress: Progress) => void;
  /** Milliseconds between progress calls. Default 100. */
  progressInterval?: number;
  /** Called with FFmpeg's log lines at `logLevel` or worse. */
  onLog?: (line: LogLine) => void;
  /** Default `"warning"`. */
  logLevel?: LogLevel;
  /**
   * Threads FFmpeg may use for this job. Default: one per core (Node.js,
   * React Native), and on the web the worker pool's size.
   */
  threads?: number;
}

// ---------------------------------------------------------------------------
// probe

export interface ProbeOptions extends JobOptions {}

export interface ProbeResult {
  format: ContainerInfo;
  /** Seconds; null when the container doesn't say (some live streams). */
  duration: number | null;
  /** The stream a player would show (not a cover picture), or null. */
  video: VideoStreamInfo | null;
  /** The stream a player would play, or null. */
  audio: AudioStreamInfo | null;
  /** Every stream, in container order. */
  streams: StreamInfo[];
  chapters: ChapterInfo[];
}

export interface ContainerInfo {
  /** FFmpeg's demuxer name: `"mov,mp4,m4a,3gp,3g2,mj2"`, `"matroska,webm"`, `"mp3"`… */
  name: string;
  longName: string | null;
  mimeType: string | null;
  duration: number | null;
  startTime: number | null;
  /** Bits per second, all streams together. */
  bitRate: number | null;
  /** Bytes, when known. */
  size: number | null;
  /**
   * Container tags with lower-case keys: `title`, `artist`, `creation_time`,
   * `location`… For Ogg (where they belong to the stream) the main stream's.
   */
  tags: Record<string, string>;
}

interface StreamCommon {
  index: number;
  /** FFmpeg's codec name: `"h264"`, `"hevc"`, `"vp9"`, `"av1"`, `"aac"`, `"opus"`… */
  codec: string;
  codecLongName: string | null;
  profile: string | null;
  /** The FourCC in the container (`"avc1"`, `"hvc1"`), if any. */
  tag: string | null;
  bitRate: number | null;
  duration: number | null;
  startTime: number | null;
  /** Frame or packet count, when the container stores it. */
  frames: number | null;
  /** ISO 639 language code, or null when undetermined. */
  language: string | null;
  title: string | null;
  default: boolean;
  forced: boolean;
  /** A cover picture (album art), not a video. */
  attachedPicture: boolean;
  tags: Record<string, string>;
}

export interface VideoStreamInfo extends StreamCommon {
  type: "video";
  /** Coded size, before rotation. */
  width: number;
  height: number;
  /** The size it's shown at: sample aspect ratio and rotation applied. */
  displayWidth: number;
  displayHeight: number;
  /** Degrees clockwise to turn the picture to show it upright: 0, 90, 180 or 270. */
  rotation: 0 | 90 | 180 | 270;
  sampleAspectRatio: string | null;
  displayAspectRatio: string | null;
  pixelFormat: string | null;
  bitDepth: number | null;
  /** The frame rate a player would assume. */
  frameRate: number | null;
  averageFrameRate: number | null;
  variableFrameRate: boolean;
  colorSpace: string | null;
  colorPrimaries: string | null;
  colorTransfer: string | null;
  colorRange: "tv" | "pc" | null;
  hdr: "hdr10" | "hlg" | "dolby-vision" | null;
  fieldOrder: "progressive" | "tt" | "bb" | "tb" | "bt" | null;
}

export interface AudioStreamInfo extends StreamCommon {
  type: "audio";
  sampleRate: number;
  channels: number;
  /** `"mono"`, `"stereo"`, `"5.1(side)"`… */
  channelLayout: string | null;
  sampleFormat: string | null;
  bitsPerSample: number | null;
}

export interface OtherStreamInfo extends StreamCommon {
  type: "subtitle" | "data" | "attachment";
}

export type StreamInfo = VideoStreamInfo | AudioStreamInfo | OtherStreamInfo;

export interface ChapterInfo {
  start: number;
  end: number;
  title: string | null;
}

// ---------------------------------------------------------------------------
// transcode

/** Delivery codecs by name. Any FFmpeg encoder name works too (`"libvpx-vp9"`). */
export type VideoCodec = "h264" | "hevc" | "vp9" | "vp8" | "av1" | "prores" | "mjpeg" | "png" | "gif" | "webp" | "ffv1" | (string & {});
export type AudioCodec = "aac" | "opus" | "mp3" | "flac" | "alac" | "vorbis" | "pcm_s16le" | "pcm_f32le" | (string & {});

/**
 * Containers by name. Also any FFmpeg muxer name. Guessed from the output
 * path's extension when omitted, else `"mp4"`.
 */
export type ContainerFormat =
  | "mp4" | "mov" | "m4a" | "webm" | "mkv" | "matroska" | "ogg" | "opus" | "mp3" | "aac" | "adts"
  | "wav" | "flac" | "aiff" | "caf" | "gif" | "apng" | "webp" | "mpegts" | "ts" | "ivf" | "null"
  | (string & {});

/**
 * Use the device's hardware encoder: `"prefer"` (default) tries VideoToolbox
 * (Apple) or MediaCodec (Android) and falls back to software if it's missing
 * or fails to start; `"require"` fails instead; `"never"` uses software only.
 *
 * In the browser, H.264 into MP4/MOV/Matroska is encoded by WebCodecs
 * (`VideoEncoder`, hardware where the device has it) when you ask for it:
 * `"prefer"` falls back to the WebAssembly encoder where WebCodecs can't
 * encode it, `"require"` fails instead. Left out, the WebAssembly encoder runs,
 * the same in every browser. `result.video.encoder` is `"webcodecs"` when
 * WebCodecs did the work.
 */
export type HardwarePreference = "prefer" | "require" | "never";

/**
 * How video is decoded. `hardware: "prefer"` (the default) uses the
 * platform's decoder where there is one for the stream (VideoToolbox on iOS
 * and macOS, MediaCodec on Android; 8- and 10-bit 4:2:0 video: H.264, HEVC,
 * VP9, AV1…) and software otherwise. If the platform decoder fails, at the
 * start or in the middle, software takes over from the last keyframe: the
 * output has the same frames at the same times. `"require"` fails with
 * `UnsupportedError` instead; `"off"` decodes in software. Frames are copied
 * to memory for the filters. WebAssembly and Linux always decode in software.
 * `result.decoders` says what was used.
 */
export interface DecodeOptions {
  hardware?: "prefer" | "require" | "off";
}

/** Which decoder read a stream. */
export interface DecoderUse {
  /** The input's index (with several inputs), else 0. */
  input: number;
  type: "video" | "audio";
  /** `"hevc_videotoolbox"`, `"hevc_mediacodec"`, `"hevc"`… */
  decoder: string;
  /** The platform's decoder did the work. */
  hardware: boolean;
  /** The platform's decoder was tried and software took over (the log says why). */
  fellBack: boolean;
}

/**
 * Speed against compression. `"balanced"` is the default; the faster ones are
 * meant for previews and on-device work, the slower for archiving.
 */
export type EncoderPreset = "fastest" | "fast" | "balanced" | "quality" | "best";

/**
 * How a picture is fitted into a requested width×height.
 * - `"inside"` (default): as large as possible within the box, aspect kept; the output takes the scaled size.
 * - `"contain"`: like inside, then padded with black to exactly width×height.
 * - `"cover"`: fills width×height, aspect kept, the overflow cropped.
 * - `"fill"`: stretched to width×height.
 */
export type Fit = "inside" | "contain" | "cover" | "fill";

/**
 * What every re-encode does without being asked: the picture comes out
 * upright (see `autoRotate`), with square pixels (anamorphic sources are
 * scaled to their display size), progressive (interlaced sources are
 * deinterlaced), and in SDR BT.709 unless the output can carry HDR (10-bit
 * HEVC): HDR10 and HLG are tone mapped. Odd sizes become even for 4:2:0
 * codecs by rounding a side you didn't set down (641×359 → 640×358), never
 * past the source or a maximum.
 */
export interface VideoOptions {
  /**
   * The codec to encode, `"copy"` to pass the stream through untouched, or
   * omitted: copy when nothing about the video changes and the container can
   * hold it, else the container's usual codec (H.264 for MP4/MOV/MKV, VP9 for WebM).
   */
  codec?: VideoCodec | "copy";
  /** A specific FFmpeg encoder (`"libopenh264"`, `"h264_videotoolbox"`). Overrides `codec`'s choice. */
  encoder?: string;
  hardware?: HardwarePreference;
  /** 0–100, higher is better and larger. Default 70. Mapped to each encoder's own scale. */
  quality?: number;
  /** The encoder's native constant-rate factor, for encoders that have one (x264, libvpx, SVT-AV1). */
  crf?: number;
  /** Target bits per second. Overrides `quality`. */
  bitrate?: number;
  /** Ceiling for variable bitrate, bits per second. */
  maxBitrate?: number;
  preset?: EncoderPreset;
  width?: number;
  height?: number;
  /** Shrink so neither side exceeds this many pixels (never enlarges). */
  maxSize?: number;
  maxWidth?: number;
  maxHeight?: number;
  fit?: Fit;
  /** Constant output frame rate (frames are dropped or repeated). */
  fps?: number;
  /** Keep the source rate unless it's above this. */
  maxFps?: number;
  /**
   * `"yuv420p"`, `"yuv444p"`, `"p010le"`… Default: 8-bit 4:2:0 for delivery
   * codecs, also from 10-bit and 4:4:4 sources (10-bit for HDR HEVC).
   */
  pixelFormat?: string;
  /** Seconds between keyframes. Default 2. */
  keyframeInterval?: number;
  /** Encoder profile: `"high"`, `"main"`, `"main10"`… */
  profile?: string;
  /** An FFmpeg filter chain applied after rotation, before scaling: `"hflip,eq=contrast=1.1"`. */
  filter?: string;
  /** Apply the rotation phones record in metadata. Default true. */
  autoRotate?: boolean;
  /** Which stream to use, by index (see probe). Default: the main video. */
  stream?: number;
  /** Raw encoder options, as FFmpeg names them: `{ tune: "film", "x264-params": "…" }`. */
  options?: Record<string, string | number | boolean>;
}

export interface AudioOptions {
  /**
   * The codec, `"copy"`, or omitted: copy when nothing changes and the
   * container takes it, else the container's usual codec (AAC for MP4/M4A,
   * Opus for WebM/MKV/Ogg, MP3 for .mp3, PCM for WAV).
   */
  codec?: AudioCodec | "copy";
  encoder?: string;
  /** Bits per second. Default: 64 kb/s per channel (AAC), 48 (Opus); lossless codecs ignore it. */
  bitrate?: number;
  /**
   * Hz. Default the source's, adjusted to what the codec takes. Opus
   * defaults to 48000 and always plays back (and reports) 48000: a lower
   * rate here only narrows the coded bandwidth.
   */
  sampleRate?: number;
  /** 1 = mono, 2 = stereo… Default the source's. */
  channels?: number;
  /** Gain factor: 0.5 halves, 2 doubles. */
  volume?: number;
  /** Loudness-normalise to −16 LUFS (EBU R128). */
  normalize?: boolean;
  /** An FFmpeg audio filter chain: `"highpass=f=80,acompressor"`. */
  filter?: string;
  stream?: number;
  options?: Record<string, string | number | boolean>;
}

/** Limits a job must stay within, for untrusted input. A breach rejects with a `LimitError`. */
export interface Limits {
  /** Seconds of input/output. */
  maxDuration?: Time;
  maxWidth?: number;
  maxHeight?: number;
  /** width × height of the source video. */
  maxPixels?: number;
  /** Bytes written. */
  maxOutputBytes?: number;
}

/**
 * A piece of one input, when joining several. Each output stream is set up
 * from the first input that has one; an input without video adds black for
 * as long as its audio, one without audio adds silence.
 */
export interface Segment {
  start?: Time;
  end?: Time;
  duration?: Time;
}

export interface TranscodeOptions extends JobOptions {
  /** Where to write. Omitted: the bytes come back in `result.data`. */
  output?: OutputTarget;
  /**
   * The container. Default: from `output`'s extension, else `"mp4"`. Audio
   * containers (`m4a`, `mp3`, `flac`, `ogg`, `opus`, `wav`, `aiff`, `caf`…)
   * write audio only unless `video` options are given; `aiff` is 16-bit PCM,
   * `caf` ALAC by default.
   */
  format?: ContainerFormat;
  /**
   * `false` drops video; a codec name is shorthand for `{ codec }`. Album
   * art is not video: it stays a cover picture in MP4/MOV/M4A, MP3 and FLAC
   * (dropped elsewhere), and asking for a video codec when the input has
   * nothing else is a `NoStreamError` (use `thumbnail()` to get the picture).
   */
  video?: false | VideoCodec | "copy" | VideoOptions;
  /** `false` drops audio; a codec name is shorthand for `{ codec }`. */
  audio?: false | AudioCodec | "copy" | AudioOptions;
  /** Hardware decoding of the inputs' video; see {@link DecodeOptions}. Default `{ hardware: "prefer" }`. */
  decode?: DecodeOptions;
  /**
   * Subtitles. `true` keeps the text subtitles, converted to what the
   * container takes (mov_text in MP4/MOV, WebVTT in WebM, SubRip in MKV);
   * `"copy"` only copies the streams the container can hold as they are.
   * Both follow the trim. Default false. Not when joining.
   */
  subtitles?: boolean | "copy";
  /**
   * Start reading here. Frame-exact when video is re-encoded; with copied
   * video, the keyframe before. Must be ≥ 0 and before the end of the
   * input, else `InvalidArgumentError`.
   */
  start?: Time;
  /** Stop here (input time). Must be after `start` (`InvalidArgumentError`). */
  end?: Time;
  /** Length to keep from `start`; overrides `end`. Must be > 0. */
  duration?: Time;
  /** One per input, when there are several: each input's own trim. */
  segments?: Segment[];
  /**
   * Container metadata: `"keep"` (default) copies the input's tags and
   * chapters (trimmed with the output; one input only), `"strip"` writes
   * neither (removes GPS location, device names; the rotation is kept, as
   * it isn't a tag), an object sets or (with null) removes tags on top of
   * what's kept.
   */
  metadata?: "keep" | "strip" | Record<string, string | null>;
  limits?: Limits;
  /** MP4/MOV: put the index first so playback starts before the download ends. Default true. */
  faststart?: boolean;
}

/**
 * One input of a filter graph ({@link GraphTranscodeOptions}): the media and
 * how much of it the graph sees. It is input N of the graph, its streams
 * `[N:v]` and `[N:a]` (also `[N:v:K]`, the K-th video stream, and `[N:K]`,
 * stream K by index). Each stream reaches the graph upright (rotation
 * applied), with square pixels, deinterlaced, SDR, starting at 0 (after
 * `start`).
 */
export interface GraphInput {
  input: InputSource;
  /** Start reading here (input time); frame-exact. */
  start?: Time;
  /** Stop here (input time). */
  end?: Time;
  /** Length to keep from `start` (overrides `end`); with `loop`, how long the repeats last. */
  duration?: Time;
  /**
   * Repeat the input until `duration` (required): a still picture (PNG, JPEG,
   * WebP) becomes a video at `fps`; a clip plays again from `start`. Without
   * `loop` a picture is a single frame, which is what `zoompan` wants.
   */
  loop?: boolean;
  /** The frame rate a looped picture is repeated at. Default 30. */
  fps?: number;
  /** Apply the rotation phones record in metadata. Default true. */
  autoRotate?: boolean;
}

/**
 * `transcode({ inputs, graph, map, … })`: several inputs through one FFmpeg
 * filter graph (`-filter_complex`) into one output.
 *
 * The output's video and audio are encoded as `video` and `audio` say (size,
 * fit, rate, codec, quality…), applied to what the graph puts out. Streams
 * can't be copied. Subtitles and chapters aren't written.
 */
export interface GraphTranscodeOptions extends Omit<TranscodeOptions, "start" | "end" | "duration" | "segments" | "subtitles"> {
  /** The inputs, numbered from 0 in the graph. A bare source is `{ input: source }`. */
  inputs: Array<GraphInput | InputSource>;
  /**
   * The filter graph, in FFmpeg's `-filter_complex` syntax:
   * `"[0:v][1:v]overlay=10:10:enable='between(t,1,3)'[v];[0:a][1:a]amix=inputs=2[a]"`.
   * Every graph input needs a label (`[0:v]`). Files in `files` are named
   * `{name}`: `"[0:v]lut3d=file={looks/neon.cube}[v]"`. Omitted: the inputs'
   * streams as `map` names them (default `[0:v]` and `[0:a]`).
   */
  graph?: string;
  /**
   * Which of the graph's outputs become the output's video and audio, by
   * label (`"[v]"` or `"v"`), or an input's stream (`"[1:a]"`). `false`
   * writes none. Default: the graph's first video and first audio output.
   */
  map?: { video?: string | false; audio?: string | false };
  /**
   * Files the graph's filters read (a `lut3d` .cube, a `curves` .acv…), by
   * name: `{ "looks/neon.cube": bytes }`, referenced in the graph as
   * `{looks/neon.cube}`. Any input source works (bytes, a `Blob`, a path in
   * Node.js); each is written to a private temporary directory (on the web,
   * the module's memory) for the job and removed after. Names: letters,
   * digits, `. _ - /`; the extension is kept, as filters choose a parser by it.
   */
  files?: Record<string, InputSource>;
  /**
   * The output's length: it is cut here, and progress is measured against
   * it. Without it, progress is estimated from how far the inputs are read
   * (`Progress.duration` is then an extrapolation).
   */
  duration?: Time;
}

export interface TranscodeResult {
  /** The muxer used. */
  format: string;
  /** Seconds written. */
  duration: number;
  /** Bytes written. */
  size: number;
  video: {
    codec: string;
    /** The encoder used, or null when copied. */
    encoder: string | null;
    copied: boolean;
    /** Whether a hardware encoder did the work. */
    hardware: boolean;
    width: number;
    height: number;
    pixelFormat: string;
    frameRate: number | null;
    frames: number;
  } | null;
  audio: {
    codec: string;
    encoder: string | null;
    copied: boolean;
    sampleRate: number;
    channels: number;
    bitRate: number | null;
  } | null;
  /** The decoders that read the inputs: one per input and stream decoded (none when copying). */
  decoders: DecoderUse[];
  /** Seconds the job took. */
  elapsed: number;
  /** `duration / elapsed`. */
  speed: number;
  /** The output, when no `output` was given. */
  data?: Uint8Array;
  /** The output's MIME type: `"video/mp4"`, `"audio/mp4"`, `"video/webm"`… */
  mimeType: string;
}

// ---------------------------------------------------------------------------
// thumbnail

export type ImageFormat = "jpeg" | "png" | "webp";

export interface ThumbnailOptions extends JobOptions {
  /**
   * Where in the video. Default: 10 % in (at most 10 s), past most fade-ins.
   * The frame taken is the one on screen at that time (the last to start at
   * or before it); at or past the end, the last frame.
   */
  at?: Time;
  /** Decode to the exact time (default) or take the keyframe before it (faster). */
  exact?: boolean;
  /** Pick the most typical of ~48 frames from `at` on, skipping black and blurred frames. */
  representative?: boolean;
  width?: number;
  height?: number;
  maxSize?: number;
  maxWidth?: number;
  maxHeight?: number;
  fit?: Fit;
  /** Default `"jpeg"`. */
  format?: ImageFormat;
  /** 0–100. Default 80. */
  quality?: number;
  autoRotate?: boolean;
}

export interface ThumbnailResult {
  data: Uint8Array;
  width: number;
  height: number;
  format: ImageFormat;
  mimeType: string;
  /** Seconds into the video of the frame taken (with `representative`, the one chosen); null for cover art. */
  time: number | null;
}

/**
 * Several stills from one opening of the input: one demuxer and decoder,
 * seeking from time to time (in order of time, whatever order they're asked in).
 */
export interface ThumbnailsOptions extends Omit<ThumbnailOptions, "at"> {
  /** Evenly spaced thumbnails (from 5 % to 95 % of the duration). Default 8. */
  count?: number;
  /** Or these exact times: one thumbnail each, in the order given (duplicates too). */
  times?: Time[];
}

// ---------------------------------------------------------------------------
// waveform

export interface WaveformOptions extends JobOptions {
  /** How many values. Default 512. */
  buckets?: number;
  /** `"mix"` (default) mixes all channels; a number takes one channel. */
  channel?: "mix" | number;
  /** ≥ 0; `end` must come after it (else `InvalidArgumentError`). Past the end of the input: nothing (no frames, no samples, silent buckets). */
  start?: Time;
  end?: Time;
  stream?: number;
}

export interface WaveformResult {
  /** The highest absolute sample in each bucket, 0–1. */
  peaks: Float32Array;
  /** Root mean square of each bucket, 0–1: perceived loudness. */
  rms: Float32Array;
  /** Seconds of audio read. */
  duration: number;
  sampleRate: number;
  channels: number;
}

// ---------------------------------------------------------------------------
// frames / samples

export interface FramesOptions extends JobOptions {
  /** Default `"rgba"`. Also `"rgb24"`, `"gray"`, `"yuv420p"`, `"nv12"`, `"bgra"`… */
  pixelFormat?: string;
  width?: number;
  height?: number;
  maxSize?: number;
  maxWidth?: number;
  maxHeight?: number;
  fit?: Fit;
  /** Resample to this rate (frames are dropped or repeated). Default: every frame. */
  fps?: number;
  /** ≥ 0; `end` must come after it (else `InvalidArgumentError`). Past the end of the input: nothing (no frames, no samples, silent buckets). */
  start?: Time;
  end?: Time;
  duration?: Time;
  /** Only keyframes: very fast scrubbing previews. Always decoded in software. */
  keyframesOnly?: boolean;
  /** Hardware decoding; see {@link DecodeOptions}. */
  decode?: DecodeOptions;
  autoRotate?: boolean;
  stream?: number;
}

export interface VideoFrame {
  /** Seconds from the start of the input. */
  time: number;
  duration: number;
  width: number;
  height: number;
  pixelFormat: string;
  keyframe: boolean;
  /**
   * Tightly packed: planes one after another, no row padding. Odd sizes are
   * kept: subsampled chroma planes are ceil(width / 2) wide (and, for 4:2:0,
   * ceil(height / 2) high). HDR is tone mapped for 8-bit formats; interlaced
   * frames are deinterlaced.
   */
  data: Uint8Array;
  /** Byte offset of each plane in `data` (one for packed formats like rgba). */
  planes: number[];
}

export interface FramesInfo {
  width: number;
  height: number;
  pixelFormat: string;
  frameRate: number | null;
  rotation: number;
  duration: number | null;
  stream: number;
  /** The decoder chosen when the reader opened. */
  decoder?: Omit<DecoderUse, "input" | "type">;
}

export interface SamplesOptions extends JobOptions {
  /** Default: the source's rate. */
  sampleRate?: number;
  /** Default: the source's channel count. */
  channels?: number;
  /** Interleaved 32-bit float (default) or 16-bit integer. */
  format?: "f32" | "s16";
  /** Samples per chunk: every chunk has exactly this many except the last. Default: as decoded (usually 1024–4096). */
  chunkSize?: number;
  /** ≥ 0; `end` must come after it (else `InvalidArgumentError`). Past the end of the input: nothing (no frames, no samples, silent buckets). */
  start?: Time;
  end?: Time;
  duration?: Time;
  stream?: number;
}

export interface AudioChunk {
  time: number;
  duration: number;
  sampleRate: number;
  channels: number;
  /** Samples per channel. */
  samples: number;
  format: "f32" | "s16";
  /** Interleaved samples: `Float32Array` for f32, `Int16Array` for s16. */
  data: Float32Array | Int16Array;
}

export interface SamplesInfo {
  sampleRate: number;
  channels: number;
  format: "f32" | "s16";
  duration: number | null;
  stream: number;
}

/** An async iterator of frames or chunks that can also tell what it yields and be closed early. */
export interface MediaReader<T, Info> extends AsyncIterableIterator<T> {
  /** What the reader yields (size, rate…), once the input is open. */
  info(): Promise<Info>;
  /** Stop and free the decoder. Breaking out of `for await` does this too. */
  close(): Promise<void>;
  /**
   * Go to `time` (input time, frame-exact), as if the reader had been opened
   * with `start: time`: the next frame is the first at or after it, the next
   * chunk starts there. Works after the end too, for scrubbing back;
   * not after `close()`. The input is opened again at that point (a few
   * milliseconds), so it can't be a one-shot stream. An `end` stays where it
   * was; a `duration` counts from the first `start`.
   */
  seek(time: Time): Promise<void>;
}

// ---------------------------------------------------------------------------
// capabilities

export interface CodecInfo {
  name: string;
  codec: string;
  type: "video" | "audio" | "subtitle" | "data";
  hardware: boolean;
  description: string | null;
}

export interface FormatInfo {
  name: string;
  description: string | null;
  extensions: string | null;
  mimeType?: string | null;
}

export interface Capabilities {
  /** The engine: `"node"`, `"wasm"` or `"react-native"`. */
  engine: EngineName;
  ffmpeg: string;
  /** `"LGPL version 2.1 or later"` or a GPL variant, as FFmpeg reports. */
  license: string;
  /** How the libraries were built: profile, codec libraries, configure flags. */
  build: Record<string, unknown> | null;
  decoders: CodecInfo[];
  encoders: CodecInfo[];
  demuxers: FormatInfo[];
  muxers: FormatInfo[];
  filters: string[];
  protocols: string[];
  hardwareDevices: string[];
  /** Codecs the platform's decoder can take here (`decode: { hardware }`): `["h264", "hevc"…]`; empty on the web and Linux. */
  hardwareDecoders: string[];
  /** Web: whether this page can use threads (cross-origin isolated). */
  threads?: boolean;
  /** Web: codecs WebCodecs can encode in hardware here. */
  webCodecs?: string[];
}

export type EngineName = "node" | "wasm" | "react-native";
