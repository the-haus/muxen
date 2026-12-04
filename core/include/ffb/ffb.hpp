// Muxen core: the one C++ implementation every binding calls.
//
// The TypeScript API (spec/) is the contract. Bindings translate JS values to
// the types below and back, and add nothing else: options arrive as JSON
// (the shape the TS types describe), structured results leave as JSON, and
// media leaves as bytes. Every entry point is synchronous and runs on the
// caller's thread; a binding calls it from a worker thread and marshals the
// Job's callbacks to JS.
//
// Thread-safety: separate Jobs may run concurrently on separate threads.
// One Job is used by one thread at a time (cancel() is the exception: any
// thread may call it).

#pragma once

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

namespace ffb {

// ---------------------------------------------------------------------------
// Errors

/// Stable error codes: the TS layer maps each to an error class.
enum class Code {
  InvalidArgument,  ///< The options are wrong (bad codec name, negative time…)
  InvalidInput,     ///< The input isn't media FFmpeg can read, or is corrupt
  NoStream,         ///< The input has no stream of the kind asked for
  Unsupported,      ///< This build has no decoder/encoder/muxer for it
  Aborted,          ///< cancel() was called
  Limit,            ///< A limit in Limits was exceeded
  Io,               ///< Reading or writing failed
  Internal,         ///< A bug or an FFmpeg failure with no better category
};

const char* codeName(Code c);

class Error : public std::runtime_error {
 public:
  Error(Code code, std::string message, int averror = 0)
      : std::runtime_error(std::move(message)), code(code), averror(averror) {}
  Code code;
  int averror;  ///< The AVERROR that caused it, 0 if none
};

// ---------------------------------------------------------------------------
// I/O

/// A readable byte stream the binding provides (a JS Blob, stream, callback…).
/// read() may block: it is called on the job's thread.
class ByteSource {
 public:
  virtual ~ByteSource() = default;
  /// Fill up to `size` bytes. Returns the count, 0 at the end, < 0 on error.
  virtual int read(uint8_t* buf, int size) = 0;
  /// Seek like lseek; returns the new position or < 0 if impossible.
  virtual int64_t seek(int64_t offset, int whence) { (void)offset; (void)whence; return -1; }
  /// Total size in bytes, or -1 when unknown.
  virtual int64_t size() { return -1; }
  virtual bool seekable() const { return false; }
};

/// A writable byte stream the binding provides.
class ByteSink {
 public:
  virtual ~ByteSink() = default;
  /// Write all of `size` bytes. Returns 0, or < 0 on error.
  virtual int write(const uint8_t* buf, int size) = 0;
  virtual int64_t seek(int64_t offset, int whence) { (void)offset; (void)whence; return -1; }
  virtual bool seekable() const { return false; }
};

/// Bytes in memory the caller keeps alive for the job's whole life.
class MemorySource final : public ByteSource {
 public:
  MemorySource(const uint8_t* data, size_t size) : data_(data), size_(size) {}
  int read(uint8_t* buf, int size) override;
  int64_t seek(int64_t offset, int whence) override;
  int64_t size() override { return static_cast<int64_t>(size_); }
  bool seekable() const override { return true; }

 private:
  const uint8_t* data_;
  size_t size_;
  size_t pos_ = 0;
};

/// Same as MemorySource, but owns its bytes.
class OwnedMemorySource final : public ByteSource {
 public:
  explicit OwnedMemorySource(std::vector<uint8_t> bytes) : bytes_(std::move(bytes)), view_(bytes_.data(), bytes_.size()) {}
  int read(uint8_t* buf, int size) override { return view_.read(buf, size); }
  int64_t seek(int64_t offset, int whence) override { return view_.seek(offset, whence); }
  int64_t size() override { return view_.size(); }
  bool seekable() const override { return true; }

 private:
  std::vector<uint8_t> bytes_;
  MemorySource view_;
};

/// Where a job reads media from: exactly one of url / source.
struct Input {
  std::string url;                      ///< A path or URL FFmpeg opens itself
  std::shared_ptr<ByteSource> source;   ///< Or bytes from the binding
  std::string format;                   ///< Optional demuxer name to force
};

/// Where a job writes media to. With neither url nor sink, the output is
/// collected in memory and returned in Result::bytes.
struct Output {
  std::string url;
  std::shared_ptr<ByteSink> sink;
  std::string format;  ///< Muxer name; guessed from url's extension if empty
};

// ---------------------------------------------------------------------------
// Jobs

struct Progress {
  double time = 0;        ///< Seconds of output written
  double duration = 0;    ///< Expected output seconds, 0 if unknown
  double ratio = -1;      ///< time / duration in [0, 1], -1 if unknown
  int64_t frames = 0;     ///< Video frames encoded
  double fps = 0;         ///< Encoding speed in frames per second
  double speed = 0;       ///< Output seconds per wall second
  int64_t bytes = 0;      ///< Bytes written so far
  /// What the job is doing: "decode" while the inputs are read (decoding,
  /// filtering and encoding go together), "graph" once they are read and the
  /// filters give what they hold, "encode" while the encoders give theirs,
  /// "mux" while the output is finished (trailer, moov moved to the front).
  /// Stages only move forward; each change is reported at once.
  const char* stage = "decode";
  double etaMs = -1;      ///< Milliseconds still to go, -1 when unknown
};

/// One unit of work: carries cancellation, progress, logging and limits.
class Job {
 public:
  Job();
  ~Job();
  Job(const Job&) = delete;
  Job& operator=(const Job&) = delete;

  /// Any thread. The job ends with Error(Code::Aborted) at its next check.
  void cancel() { cancelled_.store(true, std::memory_order_relaxed); }
  bool cancelled() const { return cancelled_.load(std::memory_order_relaxed); }
  void throwIfCancelled() const;

  /// Called on the job's thread, at most every `progressInterval` seconds.
  std::function<void(const Progress&)> onProgress;
  double progressInterval = 0.1;
  /// FFmpeg's log lines for this job (level is AV_LOG_*). Optional.
  std::function<void(int level, const std::string& line)> onLog;
  int logLevel = 24;  // AV_LOG_WARNING

  /// The last log lines at warning level or worse, kept for error messages.
  std::string logTail() const;
  void log(int level, const std::string& line);

  /// The number of threads FFmpeg may use for this job; 0 = one per core.
  int threads = 0;

 private:
  std::atomic<bool> cancelled_{false};
  mutable std::mutex logMutex_;
  std::vector<std::string> tail_;
};

/// What a task returns: JSON (the TS result type) and, for tasks that produce
/// media into memory, the bytes.
struct Result {
  std::string json;
  std::vector<uint8_t> bytes;
};

// ---------------------------------------------------------------------------
// Tasks. `options` is the JSON of the matching TS options type.

/// Streams, format, duration, tags, chapters. → ProbeResult
Result probe(Job& job, const Input& input, const std::string& options);

/// Decode → filter → encode → mux, or copy streams when possible. Several
/// inputs are joined end to end. → TranscodeResult (+ bytes if in memory)
Result transcode(Job& job, const std::vector<Input>& inputs, const Output& output, const std::string& options);

/// A picture for an encoder outside the core (WebCodecs in a browser).
struct EncoderFrame {
  int64_t timestamp = 0;  ///< µs; the packet made from it carries the same
  int64_t duration = 0;   ///< µs
  bool keyframe = false;  ///< Code it as a keyframe (the keyframe interval)
  int width = 0, height = 0;
  std::vector<uint8_t> data;  ///< I420: Y, then U, then V, tightly packed
};

/// transcode(), step by step, with its video encoded by the caller: the
/// frames come out of the core's decoders and filter graphs, the caller
/// encodes them, and the packets come back to be muxed with the rest.
/// Only H.264 into MP4/MOV/Matroska is handed out; anything else is encoded
/// inside, as by transcode(), and next() returns no frames.
class TranscodeSession {
 public:
  virtual ~TranscodeSession() = default;
  /// JSON: what the caller's encoder is to make (codec, size, frame rate,
  /// bitrate, keyframe interval, profile, colour), or "null" when the video
  /// isn't the caller's to encode.
  virtual std::string config() = 0;
  /// Runs the job until the next frame for the caller; nullopt once every
  /// frame is out (and everything else read).
  virtual std::optional<EncoderFrame> next() = 0;
  /// An encoded frame (AVCC, length-prefixed NAL units) for the frame of
  /// `timestamp`, in decode order. `config` (the avcC record) comes with the first.
  virtual void packet(const uint8_t* data, size_t size, int64_t timestamp, bool keyframe,
                      const uint8_t* config, size_t configSize) = 0;
  /// After the last packet: flushes the audio, writes the trailer. → TranscodeResult
  /// (+ bytes if in memory), its video.encoder `encoder`.
  virtual Result finish(const std::string& encoder, bool hardware) = 0;
};

/// Opens the inputs and the output and plans the streams, as transcode() does.
std::unique_ptr<TranscodeSession> openTranscode(Job& job, std::vector<Input> inputs, Output output, const std::string& options);

/// One still frame as JPEG/PNG/WebP. → ImageResult + bytes
Result thumbnail(Job& job, const Input& input, const std::string& options);

/// Peaks (and RMS) of the audio in N buckets. → WaveformResult; the values
/// are in bytes as little-endian float32: [peak…, rms…].
Result waveform(Job& job, const Input& input, const std::string& options);

/// What this build can read, write and filter, and how it was built.
std::string capabilities();

/// FFmpeg's version string.
std::string ffmpegVersion();

// ---------------------------------------------------------------------------
// Readers: pull frames or samples one at a time (async iterators in TS).

struct Frame {
  double time = 0;        ///< Seconds from the start of the input
  double duration = 0;
  int width = 0, height = 0;
  int channels = 0, sampleRate = 0, samples = 0;
  bool keyframe = false;
  std::string format;     ///< "rgba", "yuv420p", "f32le"…
  std::vector<uint8_t> data;  ///< Tightly packed planes, one after the other
  std::vector<int> planes;    ///< Byte offset of each plane in data
};

class Reader {
 public:
  virtual ~Reader() = default;
  /// JSON describing what next() returns (size, format, rate…).
  virtual std::string info() = 0;
  /// The next frame, or nullopt at the end. Blocks; the job's thread.
  virtual std::optional<Frame> next() = 0;
};

/// Video frames converted to `pixelFormat`, optionally scaled and resampled
/// to `fps`, from `start` to `end`.
std::unique_ptr<Reader> openFrames(Job& job, const Input& input, const std::string& options);

/// Audio as interleaved float32 (or s16) at a chosen rate and channel count.
std::unique_ptr<Reader> openSamples(Job& job, const Input& input, const std::string& options);

}  // namespace ffb
