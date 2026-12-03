// Shared plumbing for the tasks: RAII over libav* objects, error mapping,
// opening inputs/outputs through the job, and option parsing.

#pragma once

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <optional>
#include <type_traits>
#include <memory>
#include <string>
#include <vector>

#include "ffb/ffb.hpp"
#include "json.hpp"

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavformat/avformat.h>
#include <libavformat/avio.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/avutil.h>
#include <libavutil/channel_layout.h>
#include <libavutil/display.h>
#include <libavutil/error.h>
#include <libavutil/imgutils.h>
#include <libavutil/mastering_display_metadata.h>
#include <libavutil/opt.h>
#include <libavutil/parseutils.h>
#include <libavutil/pixdesc.h>
#include <libavutil/samplefmt.h>
#include <libavutil/time.h>
#include <libswresample/swresample.h>
#include <libswscale/swscale.h>
}

namespace ffb {

using json = nlohmann::ordered_json;

// ---------------------------------------------------------------------------
// RAII

struct FormatInDeleter { void operator()(AVFormatContext* p) const { avformat_close_input(&p); } };
struct CodecDeleter { void operator()(AVCodecContext* p) const { avcodec_free_context(&p); } };
struct FrameDeleter { void operator()(AVFrame* p) const { av_frame_free(&p); } };
struct PacketDeleter { void operator()(AVPacket* p) const { av_packet_free(&p); } };
struct GraphDeleter { void operator()(AVFilterGraph* p) const { avfilter_graph_free(&p); } };
struct SwsDeleter { void operator()(SwsContext* p) const { sws_freeContext(p); } };
struct SwrDeleter { void operator()(SwrContext* p) const { swr_free(&p); } };

using CodecPtr = std::unique_ptr<AVCodecContext, CodecDeleter>;
using FramePtr = std::unique_ptr<AVFrame, FrameDeleter>;
using PacketPtr = std::unique_ptr<AVPacket, PacketDeleter>;
using GraphPtr = std::unique_ptr<AVFilterGraph, GraphDeleter>;
using SwsPtr = std::unique_ptr<SwsContext, SwsDeleter>;
using SwrPtr = std::unique_ptr<SwrContext, SwrDeleter>;

inline FramePtr makeFrame() {
  FramePtr f(av_frame_alloc());
  if (!f) throw Error(Code::Internal, "out of memory");
  return f;
}
inline PacketPtr makePacket() {
  PacketPtr p(av_packet_alloc());
  if (!p) throw Error(Code::Internal, "out of memory");
  return p;
}

// ---------------------------------------------------------------------------
// Errors

std::string averrString(int err);

/// Throws when `ret` < 0, choosing the code: aborts and I/O errors are
/// recognised from the AVERROR, the rest get `code`.
void check(Job& job, int ret, Code code, const std::string& what);

/// The current job on this thread, for routing FFmpeg's log.
Job* currentJob();
struct JobScope {
  explicit JobScope(Job& job);
  ~JobScope();
  Job* previous;
};

/// Installs the log callback and sets FFmpeg's global log level once.
void ensureInit();

// ---------------------------------------------------------------------------
// Options

json parseOptions(const std::string& text);

/// A result as JSON text. Strings from the file (tags, titles) may be any
/// bytes: invalid UTF-8 becomes U+FFFD instead of throwing.
inline std::string dumpJson(const json& j) { return j.dump(-1, ' ', false, json::error_handler_t::replace); }

/// A time in seconds: a number, or a string "1:02.5" / "62.5" / "1500ms".
std::optional<double> optTime(const json& o, const char* key);
double parseTime(const json& v, const char* key);
/// start ≥ 0 and end > start: anything else keeps nothing.
void checkRange(const std::optional<double>& start, const std::optional<double>& end);

/// One option's value as T. A number for an integer option must fit T (a
/// fraction is truncated): 1e20 for an int is an error, not undefined
/// behaviour. Wrong types are InvalidArgument errors, never json exceptions.
template <typename T>
T optValue(const json& v, const char* key) {
  try {
    if constexpr (std::is_integral_v<T> && !std::is_same_v<T, bool>) {
      if (!v.is_number()) throw Error(Code::InvalidArgument, std::string("option '") + key + "' must be a number");
      double d = v.is_number_float() ? v.get<double>() : v.is_number_unsigned() ? static_cast<double>(v.get<uint64_t>()) : static_cast<double>(v.get<int64_t>());
      // max() + 1 as a double is exact for 32 bits and rounds to 2^63 for 64.
      constexpr double lo = static_cast<double>(std::numeric_limits<T>::min());
      constexpr double hi = static_cast<double>(std::numeric_limits<T>::max()) + 1.0;
      if (!(d >= lo && d < hi))
        throw Error(Code::InvalidArgument, std::string("option '") + key + "' is out of range");
      return static_cast<T>(d);
    } else if constexpr (std::is_floating_point_v<T>) {
      if (!v.is_number()) throw Error(Code::InvalidArgument, std::string("option '") + key + "' must be a number");
      T d = v.get<T>();
      if (!std::isfinite(d)) throw Error(Code::InvalidArgument, std::string("option '") + key + "' must be finite");
      return d;
    } else {
      return v.get<T>();
    }
  } catch (const json::exception&) {
    throw Error(Code::InvalidArgument, std::string("option '") + key + "' has the wrong type");
  }
}

template <typename T>
T opt(const json& o, const char* key, T fallback) {
  if (!o.is_object()) return fallback;
  auto it = o.find(key);
  if (it == o.end() || it->is_null()) return fallback;
  return optValue<T>(*it, key);
}

template <typename T>
std::optional<T> optional(const json& o, const char* key) {
  if (!o.is_object()) return std::nullopt;
  auto it = o.find(key);
  if (it == o.end() || it->is_null()) return std::nullopt;
  return optValue<T>(*it, key);
}

/// An integer option that must lie in [lo, hi] when given.
std::optional<int> optInt(const json& o, const char* key, int lo, int hi);
/// A number option that must lie in [lo, hi] when given.
std::optional<double> optNumber(const json& o, const char* key, double lo, double hi);

/// The largest width or height a task makes (FFmpeg's own limit is 16384
/// for most encoders; scaling beyond it only allocates).
constexpr int kMaxDimension = 16384;

/// A coded width stretched by the sample aspect ratio, kept in [1, 2^20]
/// whatever ratio the file claims.
inline int displayWidth(int w, AVRational sar) {
  if (sar.num <= 0 || sar.den <= 0 || sar.num == sar.den) return w;
  return static_cast<int>(std::clamp(std::round(w * av_q2d(sar)), 1.0, 1048576.0));
}

/// A colour enum as FFmpeg stored it: decoders copy bitstream values (an AV1
/// matrix_coefficients of 255) that no enumerator names, and loading such a
/// value through the enum type is undefined behaviour. Read the bits as an
/// int; anything FFmpeg can't name becomes UNSPECIFIED.
template <typename E>
int enumBits(const E& e) {
  static_assert(sizeof(E) == sizeof(int), "an int-sized enum");
  int v;
  std::memcpy(&v, &e, sizeof v);
  return v;
}
inline AVColorSpace safeColorSpace(const AVColorSpace& e) {
  int v = enumBits(e);
  return v >= 0 && v < AVCOL_SPC_NB && av_color_space_name(static_cast<AVColorSpace>(v)) ? static_cast<AVColorSpace>(v) : AVCOL_SPC_UNSPECIFIED;
}
inline AVColorRange safeColorRange(const AVColorRange& e) {
  int v = enumBits(e);
  return v >= 0 && v < AVCOL_RANGE_NB ? static_cast<AVColorRange>(v) : AVCOL_RANGE_UNSPECIFIED;
}
inline AVColorPrimaries safeColorPrimaries(const AVColorPrimaries& e) {
  int v = enumBits(e);
  return v >= 0 && v < AVCOL_PRI_NB && av_color_primaries_name(static_cast<AVColorPrimaries>(v)) ? static_cast<AVColorPrimaries>(v) : AVCOL_PRI_UNSPECIFIED;
}
inline AVColorTransferCharacteristic safeColorTrc(const AVColorTransferCharacteristic& e) {
  int v = enumBits(e);
  return v >= 0 && v < AVCOL_TRC_NB && av_color_transfer_name(static_cast<AVColorTransferCharacteristic>(v))
             ? static_cast<AVColorTransferCharacteristic>(v) : AVCOL_TRC_UNSPECIFIED;
}

/// Seconds → AV_TIME_BASE units, saturating instead of overflowing.
inline int64_t secondsToAv(double s) {
  double us = s * AV_TIME_BASE;
  if (!(us == us)) return 0;
  // ±2^60 µs (36 000 years): sums of a few such values still fit int64.
  constexpr double kMax = 1152921504606846976.0;
  if (us >= kMax) return static_cast<int64_t>(kMax);
  if (us <= -kMax) return -static_cast<int64_t>(kMax);
  return static_cast<int64_t>(us);
}

// ---------------------------------------------------------------------------
// I/O through the job

/// An opened input: format context + its custom AVIO, if any.
class InputFile {
 public:
  InputFile(Job& job, const Input& input, bool findStreamInfo = true);
  ~InputFile();
  InputFile(const InputFile&) = delete;
  AVFormatContext* fmt = nullptr;
  Job& job;

  /// The best stream of `type`, or -1. `wanted` picks a stream by index.
  int bestStream(AVMediaType type, int wanted = -1) const;
  double duration() const;  ///< Seconds, 0 if unknown
  /// Clockwise rotation in degrees from the display matrix (0/90/180/270).
  static int rotation(const AVStream* st);
  struct Opaque;

 private:
  void release();
  AVIOContext* avio_ = nullptr;
  std::shared_ptr<ByteSource> source_;
  std::unique_ptr<Opaque> opaque_;
};

/// An opened output: format context and its AVIO (file, sink or memory).
class OutputFile {
 public:
  OutputFile(Job& job, const Output& output, const std::string& defaultFormat);
  ~OutputFile();
  OutputFile(const OutputFile&) = delete;

  AVFormatContext* fmt = nullptr;
  Job& job;
  bool inMemory() const { return memory_; }
  bool seekable() const { return seekable_; }
  /// Muxer flags to set (faststart / fragmented) given how output is written.
  void writeHeader(AVDictionary** opts);
  void writeTrailer();
  int64_t bytesWritten() const;
  /// Refuse to write past `bytes` (in memory or to a sink); < 0 = no limit.
  void setMaxBytes(int64_t bytes);
  /// Whether a write was refused by setMaxBytes.
  bool overLimit() const;
  /// The bytes, for an in-memory output (after writeTrailer).
  std::vector<uint8_t> take();
  std::string formatName() const;
  struct Opaque;

 private:
  AVIOContext* avio_ = nullptr;
  bool memory_ = false;
  bool seekable_ = false;
  bool fileUrl_ = false;
  std::unique_ptr<Opaque> opaque_;
};

/// Moves an MP4/MOV's moov box before its mdat, fixing chunk offsets, so the
/// file can play before it has fully downloaded. In place; returns false
/// when there was nothing to do.
bool relocateMoov(std::vector<uint8_t>& mp4);

// ---------------------------------------------------------------------------
// Decoding

/// Opens a decoder for `st` with the job's thread count.
/// maxPixels > 0 makes the decoder refuse larger pictures before allocating them.
CodecPtr openDecoder(Job& job, AVStream* st, bool allowHardware = false, int64_t maxPixels = 0);

/// Reports progress at most every job.progressInterval seconds.
class ProgressMeter {
 public:
  ProgressMeter(Job& job, double duration);
  void update(double time, int64_t frames, int64_t bytes, bool force = false);
  double duration() const { return duration_; }
  /// When the output's length isn't known up front: the share of the work
  /// done, in [0, 1]. The ratio is this, the duration extrapolated from it.
  void setEstimate(double done) { estimate_ = std::clamp(done, 0.0, 1.0); }

 private:
  Job& job_;
  double duration_;
  double estimate_ = -1;
  int64_t start_;
  int64_t last_ = 0;
};

inline double toSeconds(int64_t ts, AVRational tb) {
  if (ts == AV_NOPTS_VALUE) return NAN;
  return static_cast<double>(ts) * av_q2d(tb);
}

/// Before decoding `pkt`: frames nothing else refers to (most B-frames) are
/// skipped while the packet's time is before `before` (seconds, the stream's
/// own clock). For decoding up to a seek target whose earlier frames are
/// thrown away: what is kept decodes exactly as it would have. h264, hevc, av1.
inline void skipNonRefBefore(AVCodecContext* dec, const AVPacket* pkt, const AVStream* st, double before) {
  double t = !pkt || pkt->pts == AV_NOPTS_VALUE ? NAN : toSeconds(pkt->pts, st->time_base);
  dec->skip_frame = std::isfinite(t) && t < before ? AVDISCARD_NONREF : AVDISCARD_DEFAULT;
}

/// Codec names TS uses ("h264", "aac", "opus"…) → an encoder this build has,
/// honouring hardware: "prefer" | "require" | "never".
const AVCodec* findEncoder(const std::string& codec, const std::string& hardware, AVMediaType type);

// ---------------------------------------------------------------------------
// Filter graphs

class SlicePool;

struct Graph {
  std::shared_ptr<SlicePool> pool;  // before `graph`: outlives it
  GraphPtr graph;
  AVFilterContext* src = nullptr;
  AVFilterContext* sink = nullptr;
  bool eof = false;
};

/// An empty graph whose filters run their slices on the job's threads.
Graph newGraph(Job& job);
/// buffer|abuffer → chain → buffersink|abuffersink. An empty chain passes through.
/// `colorspace`/`range` ≥ 0 make the sink (and so the graph) deliver frames
/// with that matrix and range: what the encoder's tags say.
Graph buildGraph(Job& job, const std::string& srcName, const std::string& srcArgs, const std::string& sinkName,
                 const std::string& chain, int colorspace = -1, int range = -1);
std::string videoSourceArgs(const AVCodecContext* dec, AVRational timeBase);
std::string audioSourceArgs(AVCodecContext* dec, AVRational timeBase);
/// transpose/flip filters that undo a clockwise display rotation.
std::string rotationFilter(int rotation);
/// PQ or HLG: HDR that needs tone mapping to be shown on an SDR display.
bool isHdr(const AVCodecParameters* p);
/// Tone maps HDR (PQ/HLG, BT.2020) to SDR BT.709, limited range, through swscale.
std::string toneMapFilter();
/// bwdif for a stream coded interlaced (it touches only frames flagged
/// interlaced), else "".
std::string deinterlaceFilter(const AVCodecParameters* p);
/// scale/crop/pad filters fitting a frame into width×height.
std::string fitFilter(int width, int height, const std::string& fit);
std::string fmtDouble(double v);
std::string joinFilters(const std::vector<std::string>& parts);

/// Seeks to `seconds` (the input's own clock) so that decoding `stream` from
/// there reaches its frame at `seconds`: the first keyframe after the seek
/// point is at or before it. Some demuxers (MPEG-TS) land past the keyframe
/// before the target; those are sought again further back. For audio (or
/// `stream` < 0) a plain seek. False when the input can't seek: read it from
/// the start instead.
bool seekBefore(Job& job, AVFormatContext* fmt, int stream, double seconds);

/// Every stream but `keep` is skipped by the demuxer: no wasted reads.
void discardOthers(AVFormatContext* fmt, std::initializer_list<int> keep);

std::string pixFmtName(int fmt);
std::string sampleFmtName(int fmt);
std::string channelLayoutName(const AVChannelLayout& l);

}  // namespace ffb
