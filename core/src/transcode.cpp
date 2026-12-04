// transcode(): inputs → (decode → filter → encode | copy) → one output.
//
// One video and one audio stream are written (plus copied subtitles for a
// single input). Several inputs are joined end to end ("segments"); each may
// be trimmed. The encoders are opened once, from the first input, and later
// inputs are scaled/resampled to match, so any mix of sources can be joined.
//
// Timestamps: each segment's filter graph trims to [start, end) in the
// input's own clock and shifts so the segment starts at 0; the engine adds the
// running offset of the segments before it. Video and audio of one segment
// share that shift, so their sync survives (an audio track that starts 30 ms
// late still does).

#include <algorithm>
#include <set>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <exception>
#include <cstdlib>
#include <filesystem>
#include <functional>
#include <map>
#include <mutex>
#include <sstream>

#include "internal.hpp"

extern "C" {
#include <libavcodec/bsf.h>
}

extern "C" {
#include <libavutil/random_seed.h>
#include <libavutil/time.h>
}

#ifdef __ANDROID__
#include <unistd.h>
#endif

#if !defined(__EMSCRIPTEN__) || defined(__EMSCRIPTEN_PTHREADS__)
#include <thread>
#define FFB_PIPELINE 1
#endif

namespace ffb {
namespace {

// ---------------------------------------------------------------------------
// Options

struct VideoOpts {
  bool enabled = true;
  std::string codec;  // "" = choose for the container; "copy"
  std::string encoder;
  std::string hardware = "prefer";
  std::optional<int> quality, crf;
  std::optional<int64_t> bitrate, maxBitrate;
  std::string preset = "balanced";
  std::optional<int> width, height, maxWidth, maxHeight;
  std::string fit = "inside";
  std::optional<double> fps, maxFps;
  std::string pixelFormat;
  double keyframeInterval = 2.0;
  std::string profile;
  std::string filter;
  bool autoRotate = true;
  int stream = -1;
  json options = json::object();
  bool explicitlyRequested = false;
};

struct AudioOpts {
  bool enabled = true;
  std::string codec;
  std::string encoder;
  std::optional<int64_t> bitrate;
  std::optional<int> sampleRate, channels;
  std::optional<double> volume;
  bool normalize = false;
  std::string filter;
  int stream = -1;
  json options = json::object();
};

struct Segment {
  std::optional<double> start, end;
};

struct Limits {
  std::optional<double> maxDuration;
  std::optional<int> maxWidth, maxHeight;
  std::optional<int64_t> maxPixels, maxOutputBytes;
};

/// One input of a filter graph.
struct GraphInput {
  std::optional<double> start, end;
  bool loop = false;
  std::optional<double> loopFor;  // with loop: how long the repeats last
  std::optional<double> fps;      // a looped still picture's rate
  bool autoRotate = true;
};

/// Which graph output becomes the output's video or audio.
struct MapChoice {
  bool off = false;   // false: no such stream
  std::string label;  // "" = the graph's only unlabelled output of that type
};

struct Options {
  std::string format;
  // A filter graph over several inputs: transcode({ inputs, graph, map }).
  bool graphMode = false;
  std::string graph;
  MapChoice mapVideo, mapAudio;
  std::vector<GraphInput> graphInputs;
  std::vector<std::string> files;   // auxiliary files, after the media inputs
  std::optional<double> outDuration;
  VideoOpts video;
  AudioOpts audio;
  bool subtitles = false;
  bool subtitlesConvert = false;  // true: text subtitles the container can't hold are converted; "copy": copied only
  std::vector<Segment> segments;
  std::string metadataMode = "keep";
  json metadata = json::object();
  Limits limits;
  bool faststart = true;
  HwDecode decodeHw = HwDecode::Prefer;
  HwDecodeTest decodeTest;
};

std::string lower(std::string s) {
  for (auto& c : s) c = static_cast<char>(std::tolower(c));
  return s;
}

std::string stripLabel(std::string s) {
  if (s.size() >= 2 && s.front() == '[' && s.back() == ']') s = s.substr(1, s.size() - 2);
  return s;
}

/// The graph form's own options. `total` counts the auxiliary files too.
void parseGraph(const json& o, Options& opt, size_t total) {
  opt.graphMode = true;
  const json& ins = o["inputs"];
  if (!ins.is_array() || ins.empty()) throw Error(Code::InvalidArgument, "inputs must be a non-empty array");
  for (size_t i = 0; i < ins.size(); i++) {
    GraphInput g;
    const json& j = ins[i];
    if (j.is_object()) {
      g.start = optTime(j, "start");
      g.end = optTime(j, "end");
      auto d = optTime(j, "duration");
      g.loop = ffb::opt<bool>(j, "loop", false);
      if (g.loop) {
        if (!d) throw Error(Code::InvalidArgument, "inputs[" + std::to_string(i) + "]: loop needs a duration");
        if (*d <= 0) throw Error(Code::InvalidArgument, "inputs[" + std::to_string(i) + "].duration must be > 0");
        g.loopFor = d;
      } else if (d) {
        if (*d <= 0) throw Error(Code::InvalidArgument, "inputs[" + std::to_string(i) + "].duration must be > 0");
        g.end = g.start.value_or(0) + *d;
      }
      g.fps = optNumber(j, "fps", 1e-3, 1000);
      g.autoRotate = ffb::opt<bool>(j, "autoRotate", true);
      checkRange(g.start, g.end);
    }
    opt.graphInputs.push_back(g);
  }
  if (o.contains("files") && o["files"].is_array())
    for (const auto& f : o["files"]) opt.files.push_back(f.is_string() ? f.get<std::string>() : "");
  if (ins.size() + opt.files.size() != total)
    throw Error(Code::InvalidArgument, "expected " + std::to_string(ins.size() + opt.files.size()) + " inputs, got " + std::to_string(total));
  for (const auto& f : opt.files) {
    bool ok = !f.empty() && f.size() <= 200 && f.find("..") == std::string::npos;
    for (char c : f) ok &= std::isalnum(static_cast<unsigned char>(c)) || c == '.' || c == '_' || c == '-' || c == '/';
    if (!ok) throw Error(Code::InvalidArgument, "file name '" + f + "': letters, digits and . _ - / only");
  }
  auto g = o.find("graph");
  if (g != o.end() && !g->is_null()) {
    if (!g->is_string()) throw Error(Code::InvalidArgument, "graph must be a string");
    opt.graph = g->get<std::string>();
  }
  auto m = o.find("map");
  if (m != o.end() && !m->is_null()) {
    if (!m->is_object()) throw Error(Code::InvalidArgument, "map must be { video, audio }");
    auto one = [&](const char* key, MapChoice& c) {
      auto it = m->find(key);
      if (it == m->end() || it->is_null()) return;
      if (it->is_boolean()) { c.off = !it->get<bool>(); return; }
      if (!it->is_string()) throw Error(Code::InvalidArgument, std::string("map.") + key + " must be a label or false");
      c.label = stripLabel(it->get<std::string>());
    };
    one("video", opt.mapVideo);
    one("audio", opt.mapAudio);
  }
  if (o.contains("start") || o.contains("end") || o.contains("segments"))
    throw Error(Code::InvalidArgument, "with inputs, trim each input (inputs[i].start/end) or the graph; duration cuts the output");
  opt.outDuration = optTime(o, "duration");
  if (opt.outDuration && *opt.outDuration <= 0) throw Error(Code::InvalidArgument, "duration must be > 0");
  if (o.contains("subtitles") && o["subtitles"].is_boolean() && o["subtitles"].get<bool>())
    throw Error(Code::InvalidArgument, "subtitles aren't written with a filter graph");
}

Options parse(const json& o, size_t inputCount) {
  Options opt;
  opt.decodeHw = parseHwDecode(o);
  opt.decodeTest = parseHwDecodeTest(o);
  opt.format = opt.format.empty() ? ffb::opt<std::string>(o, "format", "") : opt.format;

  auto v = o.find("video");
  if (v != o.end()) {
    if (v->is_boolean()) opt.video.enabled = v->get<bool>();
    else if (v->is_string()) { opt.video.codec = lower(v->get<std::string>()); opt.video.explicitlyRequested = true; }
    else if (v->is_object()) {
      const json& j = *v;
      opt.video.explicitlyRequested = true;
      opt.video.codec = lower(ffb::opt<std::string>(j, "codec", ""));
      opt.video.encoder = ffb::opt<std::string>(j, "encoder", "");
      opt.video.hardware = ffb::opt<std::string>(j, "hardware", "prefer");
      opt.video.quality = optional<int>(j, "quality");
      opt.video.crf = optInt(j, "crf", 0, 63);
      opt.video.bitrate = optional<int64_t>(j, "bitrate");
      opt.video.maxBitrate = optional<int64_t>(j, "maxBitrate");
      if (opt.video.bitrate && (*opt.video.bitrate < 1 || *opt.video.bitrate > 1000000000))
        throw Error(Code::InvalidArgument, "video.bitrate must be between 1 and 1e9");
      if (opt.video.maxBitrate && (*opt.video.maxBitrate < 1 || *opt.video.maxBitrate > 1000000000))
        throw Error(Code::InvalidArgument, "video.maxBitrate must be between 1 and 1e9");
      opt.video.preset = ffb::opt<std::string>(j, "preset", "balanced");
      opt.video.width = optInt(j, "width", 1, kMaxDimension);
      opt.video.height = optInt(j, "height", 1, kMaxDimension);
      opt.video.maxWidth = optInt(j, "maxWidth", 1, INT32_MAX);
      opt.video.maxHeight = optInt(j, "maxHeight", 1, INT32_MAX);
      if (auto ms = optInt(j, "maxSize", 1, INT32_MAX)) {
        if (!opt.video.maxWidth) opt.video.maxWidth = *ms;
        if (!opt.video.maxHeight) opt.video.maxHeight = *ms;
      }
      opt.video.fit = ffb::opt<std::string>(j, "fit", "inside");
      opt.video.fps = optNumber(j, "fps", 1e-3, 1000);
      opt.video.maxFps = optNumber(j, "maxFps", 1e-3, 1000);
      opt.video.pixelFormat = ffb::opt<std::string>(j, "pixelFormat", "");
      opt.video.keyframeInterval = optNumber(j, "keyframeInterval", 0, 3600).value_or(2.0);
      opt.video.profile = ffb::opt<std::string>(j, "profile", "");
      opt.video.filter = ffb::opt<std::string>(j, "filter", "");
      opt.video.autoRotate = ffb::opt<bool>(j, "autoRotate", true);
      opt.video.stream = ffb::opt<int>(j, "stream", -1);
      if (j.contains("options") && j["options"].is_object()) opt.video.options = j["options"];
    } else if (!v->is_null()) throw Error(Code::InvalidArgument, "video must be false, a codec name or an object");
  }
  auto a = o.find("audio");
  if (a != o.end()) {
    if (a->is_boolean()) opt.audio.enabled = a->get<bool>();
    else if (a->is_string()) opt.audio.codec = lower(a->get<std::string>());
    else if (a->is_object()) {
      const json& j = *a;
      opt.audio.codec = lower(ffb::opt<std::string>(j, "codec", ""));
      opt.audio.encoder = ffb::opt<std::string>(j, "encoder", "");
      opt.audio.bitrate = optional<int64_t>(j, "bitrate");
      if (opt.audio.bitrate && (*opt.audio.bitrate < 1 || *opt.audio.bitrate > 10000000))
        throw Error(Code::InvalidArgument, "audio.bitrate must be between 1 and 1e7");
      opt.audio.sampleRate = optInt(j, "sampleRate", 1, 768000);
      opt.audio.channels = optInt(j, "channels", 1, 64);
      opt.audio.volume = optional<double>(j, "volume");
      opt.audio.normalize = ffb::opt<bool>(j, "normalize", false);
      opt.audio.filter = ffb::opt<std::string>(j, "filter", "");
      opt.audio.stream = ffb::opt<int>(j, "stream", -1);
      if (j.contains("options") && j["options"].is_object()) opt.audio.options = j["options"];
    } else if (!a->is_null()) throw Error(Code::InvalidArgument, "audio must be false, a codec name or an object");
  }
  auto s = o.find("subtitles");
  if (s != o.end() && !s->is_null()) {
    opt.subtitles = s->is_boolean() ? s->get<bool>() : s->is_string() && s->get<std::string>() == "copy";
    opt.subtitlesConvert = s->is_boolean() && s->get<bool>();
  }

  opt.segments.resize(inputCount);
  if (o.contains("segments") && o["segments"].is_array()) {
    const json& segs = o["segments"];
    for (size_t i = 0; i < segs.size() && i < inputCount; i++) {
      if (!segs[i].is_object()) continue;
      opt.segments[i].start = optTime(segs[i], "start");
      opt.segments[i].end = optTime(segs[i], "end");
      if (auto d = optTime(segs[i], "duration")) opt.segments[i].end = opt.segments[i].start.value_or(0) + *d;
    }
  }
  if (inputCount == 1) {
    if (auto t = optTime(o, "start")) opt.segments[0].start = t;
    if (auto t = optTime(o, "end")) opt.segments[0].end = t;
    if (auto d = optTime(o, "duration")) opt.segments[0].end = opt.segments[0].start.value_or(0) + *d;
  }
  for (const auto& seg : opt.segments) checkRange(seg.start, seg.end);

  auto m = o.find("metadata");
  if (m != o.end() && !m->is_null()) {
    if (m->is_string()) opt.metadataMode = m->get<std::string>();
    else if (m->is_object()) opt.metadata = *m;
    else if (m->is_boolean()) opt.metadataMode = m->get<bool>() ? "keep" : "strip";
  }
  if (o.contains("limits") && o["limits"].is_object()) {
    const json& l = o["limits"];
    opt.limits.maxDuration = optTime(l, "maxDuration");
    opt.limits.maxWidth = optInt(l, "maxWidth", 1, INT32_MAX);
    opt.limits.maxHeight = optInt(l, "maxHeight", 1, INT32_MAX);
    opt.limits.maxPixels = optional<int64_t>(l, "maxPixels");
    opt.limits.maxOutputBytes = optional<int64_t>(l, "maxOutputBytes");
    if (opt.limits.maxDuration && *opt.limits.maxDuration < 0) throw Error(Code::InvalidArgument, "limits.maxDuration must be ≥ 0");
    if (opt.limits.maxPixels && *opt.limits.maxPixels < 1) throw Error(Code::InvalidArgument, "limits.maxPixels must be ≥ 1");
    if (opt.limits.maxOutputBytes && *opt.limits.maxOutputBytes < 0) throw Error(Code::InvalidArgument, "limits.maxOutputBytes must be ≥ 0");
  }
  opt.faststart = ffb::opt<bool>(o, "faststart", true);
  return opt;
}

// ---------------------------------------------------------------------------
// Codec choices

struct Defaults { std::string video, audio; };

Defaults defaultsFor(const std::string& fmt) {
  // Never destroyed: process.exit() runs static destructors while job threads
  // may still be here (and one first built after init dies first).
  static const auto& table = *new const std::map<std::string, Defaults>{
      {"mp4", {"h264", "aac"}},    {"mov", {"h264", "aac"}},      {"3gp", {"h264", "aac"}},
      {"ipod", {"", "aac"}},       {"webm", {"vp9", "opus"}},     {"matroska", {"h264", "opus"}},
      {"ogg", {"", "opus"}},       {"opus", {"", "opus"}},        {"mp3", {"", "mp3"}},
      {"adts", {"", "aac"}},       {"wav", {"", "pcm_s16le"}},    {"flac", {"", "flac"}},
      {"aiff", {"", "pcm_s16be"}}, {"caf", {"", "alac"}},         {"gif", {"gif", ""}},
      {"apng", {"apng", ""}},      {"webp", {"libwebp_anim", ""}}, {"mpegts", {"h264", "aac"}},
      {"hls", {"h264", "aac"}},    {"ivf", {"vp9", ""}},          {"null", {"rawvideo", "pcm_s16le"}},
  };
  auto it = table.find(fmt);
  return it == table.end() ? Defaults{} : it->second;
}

struct Candidate { const AVCodec* codec; bool hardware; };

bool isHardwareEncoder(const AVCodec* c) {
  std::string n = c->name;
  for (const char* k : {"videotoolbox", "mediacodec", "vaapi", "nvenc", "qsv", "amf", "_mf", "v4l2m2m", "vulkan"})
    if (n.find(k) != std::string::npos) return true;
  return (c->capabilities & AV_CODEC_CAP_HARDWARE) != 0;
}

std::vector<Candidate> encoderCandidates(const std::string& codecIn, const std::string& encoder, const std::string& hardware, AVMediaType type) {
  std::vector<Candidate> out;
  if (!encoder.empty()) {
    const AVCodec* c = avcodec_find_encoder_by_name(encoder.c_str());
    if (!c || c->type != type) throw Error(Code::Unsupported, "this build has no encoder named '" + encoder + "'");
    out.push_back({c, isHardwareEncoder(c)});
    return out;
  }
  for (const char* h : {"prefer", "never"}) {
    std::string mode = hardware == "prefer" ? (std::string(h) == "prefer" ? "require" : "never") : hardware;
    const AVCodec* c = findEncoder(codecIn, mode, type);
    if (c && std::none_of(out.begin(), out.end(), [&](const Candidate& x) { return x.codec == c; }))
      out.push_back({c, isHardwareEncoder(c)});
    if (hardware != "prefer") break;
  }
  if (out.empty() && hardware != "require") {
    // findEncoder with "prefer" covers codecs it has no hardware table for.
    if (const AVCodec* c = findEncoder(codecIn, "prefer", type)) out.push_back({c, isHardwareEncoder(c)});
  }
  return out;
}

bool muxerTakes(const AVOutputFormat* of, AVCodecID id) {
  return avformat_query_codec(of, id, FF_COMPLIANCE_NORMAL) == 1;
}

bool isMovFamily(const AVOutputFormat* of) {
  std::string n = of->name;
  return n == "mp4" || n == "mov" || n == "ipod" || n == "3gp" || n == "3g2";
}

// ---------------------------------------------------------------------------
// The engine

/// What the encoder is set up from: a stream of the input, or a filter graph's output.
struct SourceVideo {
  int width = 0, height = 0;  // upright, square pixels
  AVRational frameRate{0, 1};
  AVPixelFormat format = AV_PIX_FMT_NONE;
  AVColorRange range = AVCOL_RANGE_UNSPECIFIED;
  AVColorPrimaries primaries = AVCOL_PRI_UNSPECIFIED;
  AVColorTransferCharacteristic trc = AVCOL_TRC_UNSPECIFIED;
  AVColorSpace space = AVCOL_SPC_UNSPECIFIED;
};

SourceVideo sourceVideo(InputFile& in, AVStream* ist, bool autoRotate) {
  SourceVideo s;
  int rot = autoRotate ? InputFile::rotation(ist) : 0;
  AVRational sar = av_guess_sample_aspect_ratio(in.fmt, ist, nullptr);
  s.width = displayWidth(ist->codecpar->width, sar);
  s.height = ist->codecpar->height;
  if (rot == 90 || rot == 270) std::swap(s.width, s.height);
  s.frameRate = av_guess_frame_rate(in.fmt, ist, nullptr);
  s.format = static_cast<AVPixelFormat>(ist->codecpar->format);
  s.range = safeColorRange(ist->codecpar->color_range);
  s.primaries = safeColorPrimaries(ist->codecpar->color_primaries);
  s.trc = safeColorTrc(ist->codecpar->color_trc);
  s.space = safeColorSpace(ist->codecpar->color_space);
  return s;
}

struct OutVideo {
  AVStream* st = nullptr;
  CodecPtr enc;
  bool copy = false;
  bool hardware = false;
  int width = 0, height = 0;
  AVPixelFormat pixFmt = AV_PIX_FMT_NONE;
  AVRational frameRate{0, 1};
  bool cfr = false;
  int64_t lastPts = INT64_MIN;
  int64_t frames = 0;
  bool palette = false;
  bool toneMap = false;  // HDR source, SDR output
  int sinkColorspace = -1, sinkRange = -1;  // what the filter graph must deliver: the encoder's tags
  // pts → duration of frames sent, for encoders that leave packet durations
  // out (VideoToolbox): without them the last frame wouldn't count.
  std::map<int64_t, int64_t> durations;
  bool external = false;  // encoded by the caller (enc is set up, never opened)
  int gop = 0;            // external: frames from one keyframe to the next
};

struct OutAudio {
  AVStream* st = nullptr;
  CodecPtr enc;
  bool copy = false;
  int sampleRate = 0;
  AVChannelLayout layout{};
  AVSampleFormat sampleFmt = AV_SAMPLE_FMT_NONE;
  int frameSize = 0;              // 0: the encoder takes any size
  AVAudioFifo* fifo = nullptr;    // samples waiting to fill an encoder frame
  int64_t nextPts = 0;            // pts (in samples) of the next sample encoded
  bool started = false;
  ~OutAudio() {
    av_channel_layout_uninit(&layout);
    if (fifo) av_audio_fifo_free(fifo);
  }
};

#ifdef FFB_PIPELINE
// The video encoder on a thread of its own, behind a short queue: decoding and
// filtering the next frames overlap with encoding this one, as in the ffmpeg
// CLI. Errors on the encoder thread surface on the next push or at finish().
class EncodeThread {
 public:
  EncodeThread(Job& job, std::function<void(AVFrame*)> encode) : job_(job), encode_(std::move(encode)) {
    thread_ = std::thread([this] { loop(); });
  }
  ~EncodeThread() { stop(); }

  /// Queues a reference to `frame` (nullptr: flush); waits while the queue is full.
  void push(AVFrame* frame) {
    FramePtr ref;
    if (frame) {
      ref.reset(av_frame_clone(frame));
      if (!ref) throw Error(Code::Internal, "out of memory");
    }
    std::unique_lock<std::mutex> l(m_);
    space_.wait(l, [this] { return q_.size() < kDepth || error_ || stopped_; });
    rethrow();
    q_.push_back({std::move(ref), frame == nullptr});
    ready_.notify_one();
  }

  /// Flushes the encoder and waits for it; rethrows what it threw.
  void finish() {
    push(nullptr);
    std::unique_lock<std::mutex> l(m_);
    space_.wait(l, [this] { return done_ || error_; });
    rethrow();
  }

 private:
  static constexpr size_t kDepth = 4;
  struct Item { FramePtr frame; bool flush; };

  void rethrow() {
    if (error_) {
      auto e = error_;
      error_ = nullptr;
      stopped_ = true;
      std::rethrow_exception(e);
    }
  }
  void stop() {
    {
      std::lock_guard<std::mutex> l(m_);
      stopped_ = true;
    }
    ready_.notify_all();
    space_.notify_all();
    if (thread_.joinable()) thread_.join();
  }
  void loop() {
    JobScope scope(job_);
    while (true) {
      Item item;
      {
        std::unique_lock<std::mutex> l(m_);
        ready_.wait(l, [this] { return !q_.empty() || stopped_; });
        if (stopped_ || q_.empty()) return;
        item = std::move(q_.front());
        q_.pop_front();
      }
      space_.notify_one();
      try {
        encode_(item.flush ? nullptr : item.frame.get());
      } catch (...) {
        std::lock_guard<std::mutex> l(m_);
        error_ = std::current_exception();
        q_.clear();
        space_.notify_all();
        return;
      }
      if (item.flush) {
        std::lock_guard<std::mutex> l(m_);
        done_ = true;
        space_.notify_all();
        return;
      }
    }
  }

  Job& job_;
  std::function<void(AVFrame*)> encode_;
  std::mutex m_;
  std::condition_variable ready_, space_;
  std::deque<Item> q_;
  std::exception_ptr error_;
  bool stopped_ = false, done_ = false;
  std::thread thread_;
};
#endif

struct GraphRun;
struct JoinRun;

class Engine {
 public:
  /// `external`: an eligible video stream (H.264 into MP4/MOV/Matroska) is
  /// encoded by the caller, frame by frame through nextExternal() and
  /// externalPacket(), instead of by an FFmpeg encoder.
  Engine(Job& job, const std::vector<Input>& inputs, const Output& output, Options opt, bool external = false);
  ~Engine();

  Result run() {
    start();
    while (advance()) {}
    return complete();
  }

  // The same job, step by step.
  /// Opens the inputs and the output, plans the streams.
  void start();
  /// One step: a packet read, a frame through the graphs. False once every input is through.
  bool advance();
  /// Flushes the encoders and writes the trailer.
  Result complete() {
    JobScope scope(job_);
    return finish(t0_);
  }

  // The external video encoder.
  bool external() const { return video_.external; }
  /// What the external encoder is to make: size, rate, bitrate, colour (JSON).
  std::string externalConfig() const;
  /// Runs until a frame for the external encoder is ready, or the end (nullopt).
  std::optional<EncoderFrame> nextExternal();
  /// One encoded frame back; `config` (avcC) comes with the first.
  void externalPacket(const uint8_t* data, size_t size, int64_t timestamp, bool keyframe, const uint8_t* config, size_t configSize);
  /// Writes the packets held back to measure the encoder's reordering.
  void externalDrain();
  void setExternalEncoder(std::string name, bool hardware) { externalName_ = std::move(name); video_.hardware = hardware; }

 private:
  Job& job_;
  const std::vector<Input>& inputs_;
  const Output& output_;
  Options opt_;
  bool externalWanted_ = false;
  int64_t t0_ = 0;
  bool graphMode_ = false;
  bool looping_ = true;  // advance(): still in the main loop, not the tail after it
  bool done_ = false;    // advance(): everything is read
  std::unique_ptr<GraphRun> graph_;
  std::unique_ptr<JoinRun> join_;
  // External encoding: frames waiting for the caller, and what each packet's
  // timestamp (µs) stands for in the stream's time base.
  std::deque<FramePtr> externalFrames_;
  struct ExternalTime { int64_t pts, duration; };
  std::map<int64_t, ExternalTime> externalTimes_;
  int64_t externalSinceKey_ = -1;
  int64_t externalLastDts_ = INT64_MIN;
  // Decode timestamps for an encoder that reorders (B-frames: WebCodecs gives
  // presentation times only). The first kExternalWindow packets are held to
  // measure the reorder depth K; packet i then decodes at the (i-K)-th
  // smallest presentation time, the first K before the first. K = 0 (no
  // reordering): dts = pts, as written without the window.
  static constexpr size_t kExternalWindow = 16;
  std::vector<PacketPtr> externalHeld_;
  std::multiset<int64_t> externalPts_;  // presentation times not yet used as a dts
  int externalDepth_ = -1;              // K; -1 while measuring
  int64_t externalCount_ = 0;           // packets given a dts
  int64_t externalFirstPts_ = 0;
  std::vector<int64_t> externalSeen_;  // the first presentation times, in decode order (for errors)
  void externalWrite(PacketPtr pkt);
  int64_t externalBitrate_ = 0;
  std::string externalName_ = "external";
  /// The caller has frames enough to work on: the steps stop pulling.
  bool backlog() const { return video_.external && externalFrames_.size() >= 2; }
  void openExternalVideo(const SourceVideo& src);

  void startJoin();
  bool stepJoin();
  void startGraph();
  bool stepGraph();
  bool stepGraphTail();
  void beginSegment(size_t index, InputFile& in, int vIdx, int aIdx, const Segment& seg);
  bool stepSegment();
  bool flushSegment();

  std::unique_ptr<OutputFile> out_;
  OutVideo video_;
  OutAudio audio_;
  std::vector<std::pair<int, AVStream*>> subtitleCopies_;  // input index → out stream
  // Text subtitles converted to the container's text format (mov_text ↔ SubRip/WebVTT).
  struct SubtitleConversion {
    int input;
    AVStream* st;
    CodecPtr dec, enc;
  };
  std::vector<SubtitleConversion> subtitleConversions_;
  void convertSubtitle(SubtitleConversion& c, AVPacket* pkt, double cut, std::optional<double> stop);
  int64_t offsetUs_ = 0;          // where the current segment starts in the output
  int64_t segmentEndUs_ = 0;      // furthest end written in this segment
  int64_t videoEndUs_ = 0;        // end of the last video frame encoded
  double totalDuration_ = 0;
  std::unique_ptr<ProgressMeter> meter_;
  double lastTime_ = 0;
  PacketPtr pkt_ = makePacket();
  json decoders_ = json::array();  // which decoder read what, for the result
  void noteDecoder(size_t input, const Decoder& d) {
    json j = d.info();
    j["input"] = input;
    j["type"] = d->codec_type == AVMEDIA_TYPE_VIDEO ? "video" : "audio";
    decoders_.push_back(j);
  }

  void planVideo(InputFile& in, int vIdx, const Segment& seg, bool multi);
  void planAudio(InputFile& in, int aIdx, const Segment& seg, bool multi);
  void openVideoEncoder(const SourceVideo& src);
  void openAudioEncoder(int srcRate, const AVChannelLayout& srcLayout);
  std::string videoChain(InputFile& in, AVStream* ist, double base, const Segment& seg) const;
  std::string audioChain(AVStream* ist, double base, const Segment& seg) const;
  void videoTail(std::vector<std::string>& f) const;
  void audioTail(std::vector<std::string>& f) const;
  Result finish(int64_t t0);
  void encodeVideo(AVFrame* frame);
  void encodeVideoNow(AVFrame* frame);
  void encodeAudio(AVFrame* frame);
  void queueAudio(AVFrame* frame, int64_t pts);
  void padAudioTo(int64_t pts);
  void padVideoTo(int64_t us);
  void sendAudio(bool flush);
  void drainEncoder(AVCodecContext* enc, AVStream* st);
  void sendFrame(AVCodecContext* enc, AVStream* st, AVFrame* frame, const char* what);
  void write(AVPacket* pkt, AVStream* st, AVRational from);
  void writeLocked(AVPacket* pkt, AVStream* st, AVRational from);
  void startHeldOutput();
  void checkOutputLimit();
  // The header waits for the first video packet when the muxer needs parameter
  // sets the encoder only gives in-band (MediaCodec H.264/HEVC into Matroska).
  struct HeldPacket { PacketPtr pkt; AVStream* st; AVRational from; };
  bool headerHeld_ = false;
  std::vector<HeldPacket> held_;
  AVStream* newStream() {
    AVStream* st = avformat_new_stream(out_->fmt, nullptr);
    if (!st) throw Error(Code::Internal, "out of memory");
    return st;
  }
  void fifoWrite(void** data, int n) {
    if (av_audio_fifo_write(audio_.fifo, data, n) < n) throw Error(Code::Internal, "out of memory");
  }

  std::mutex writeMutex_;  // the muxer and the meter: video packets come from the encoder thread
#ifdef FFB_PIPELINE
  std::unique_ptr<EncodeThread> encodeThread_;  // last member: stopped before anything it uses goes
#endif
};

/// One input of a join, between steps (see beginSegment).
struct SegmentRun {
  size_t index = 0;
  AVFormatContext* fmt = nullptr;
  Segment seg;
  double cut = 0;
  std::optional<double> stop;
  DecoderPtr vdec, adec;
  Graph vg, ag;
  AVStream* vst = nullptr;
  AVStream* ast = nullptr;
  FramePtr frame, filtered;
  int64_t offsetUs = 0;
  bool videoDone = false, audioDone = false, copyVideoStarted = false;
  std::function<void(bool)> pullVideo;
  std::function<void()> pullAudio;
  std::function<void(Decoder&, AVPacket*, Graph&, bool)> decodeInto;
  bool read = false;   // every packet is read: flushing
  int flushStage = 0;
};

/// Inputs joined end to end, between steps.
struct JoinRun {
  std::vector<std::unique_ptr<InputFile>> files;
  bool multi = false;
  size_t index = 0;                  // the input being read
  std::unique_ptr<SegmentRun> seg;   // its state; null between inputs
};

// -- planning ----------------------------------------------------------------

void Engine::planVideo(InputFile& in, int vIdx, const Segment& seg, bool multi) {
  AVStream* ist = in.fmt->streams[vIdx];
  const AVOutputFormat* of = out_->fmt->oformat;
  VideoOpts& v = opt_.video;
  bool changes = v.width || v.height || v.maxWidth || v.maxHeight || v.fps || v.maxFps || !v.filter.empty() ||
                 v.quality || v.crf || v.bitrate || !v.pixelFormat.empty() || !v.encoder.empty();
  bool trimmed = seg.start || seg.end;
  std::string codec = v.codec;
  if (codec.empty() && !changes && !trimmed && !multi && muxerTakes(of, ist->codecpar->codec_id) &&
      !(ist->disposition & AV_DISPOSITION_ATTACHED_PIC) && std::string(of->name) != "gif") {
    codec = "copy";
  }
  if (codec == "copy") {
    if (multi) throw Error(Code::InvalidArgument, "video can't be copied when joining several inputs; give a codec");
    if (!muxerTakes(of, ist->codecpar->codec_id) && avformat_query_codec(of, ist->codecpar->codec_id, FF_COMPLIANCE_NORMAL) == 0)
      throw Error(Code::Unsupported, std::string("the ") + of->name + " format can't hold " + avcodec_get_name(ist->codecpar->codec_id) + " video");
    video_.copy = true;
    video_.st = newStream();
    check(job_, avcodec_parameters_copy(video_.st->codecpar, ist->codecpar), Code::Internal, "copy video parameters");
    video_.st->codecpar->codec_tag = 0;
    if (ist->codecpar->codec_id == AV_CODEC_ID_HEVC && isMovFamily(of)) video_.st->codecpar->codec_tag = MKTAG('h', 'v', 'c', '1');
    video_.st->time_base = ist->time_base;
    video_.st->avg_frame_rate = ist->avg_frame_rate;
    video_.st->sample_aspect_ratio = ist->sample_aspect_ratio;
    video_.width = ist->codecpar->width;
    video_.height = ist->codecpar->height;
    return;
  }
  if (codec.empty()) codec = defaultsFor(of->name).video;
  if (codec.empty()) {
    enum AVCodecID id = av_guess_codec(of, nullptr, nullptr, nullptr, AVMEDIA_TYPE_VIDEO);
    if (id != AV_CODEC_ID_NONE) codec = avcodec_get_name(id);
  }
  v.codec = codec;
  openVideoEncoder(sourceVideo(in, ist, v.autoRotate));
}

void Engine::planAudio(InputFile& in, int aIdx, const Segment& seg, bool multi) {
  AVStream* ist = in.fmt->streams[aIdx];
  const AVOutputFormat* of = out_->fmt->oformat;
  AudioOpts& a = opt_.audio;
  bool changes = a.bitrate || a.sampleRate || a.channels || a.volume || a.normalize || !a.filter.empty() || !a.encoder.empty();
  bool trimmed = seg.start || seg.end;
  std::string codec = a.codec;
  if (codec.empty() && !changes && !trimmed && !multi && muxerTakes(of, ist->codecpar->codec_id)) {
    // Copy what the container takes, unless the default codec differs and
    // the input is PCM (a WAV into MP4 should become AAC, not stay PCM).
    const AVCodecDescriptor* d = avcodec_descriptor_get(ist->codecpar->codec_id);
    bool pcm = d && (d->props & AV_CODEC_PROP_LOSSLESS) && std::string(of->name) != "wav" && std::string(of->name) != "aiff" &&
               std::string(of->name) != "flac" && std::string(of->name) != "matroska";
    if (!pcm) codec = "copy";
  }
  if (codec == "copy") {
    if (multi) throw Error(Code::InvalidArgument, "audio can't be copied when joining several inputs; give a codec");
    audio_.copy = true;
    audio_.st = newStream();
    check(job_, avcodec_parameters_copy(audio_.st->codecpar, ist->codecpar), Code::Internal, "copy audio parameters");
    audio_.st->codecpar->codec_tag = 0;
    audio_.st->time_base = ist->time_base;
    return;
  }
  if (codec.empty()) {
    codec = defaultsFor(of->name).audio;
    // AIFF is big-endian PCM; builds without that encoder write AIFF-C 'sowt'.
    if (codec == "pcm_s16be" && !avcodec_find_encoder_by_name("pcm_s16be")) codec = "pcm_s16le";
  }
  if (codec.empty()) {
    enum AVCodecID id = av_guess_codec(of, nullptr, nullptr, nullptr, AVMEDIA_TYPE_AUDIO);
    if (id != AV_CODEC_ID_NONE) codec = avcodec_get_name(id);
  }
  a.codec = codec;
  openAudioEncoder(ist->codecpar->sample_rate, ist->codecpar->ch_layout);
}

int even(double v) { return std::max(2, static_cast<int>(std::lround(v / 2.0)) * 2); }

// Pick an output size from the source's display size and the options.
std::pair<int, int> targetSize(int sw, int sh, const VideoOpts& v, bool needsEven) {
  double w = sw, h = sh;
  auto rounder = [&](double x) { return needsEven ? even(x) : std::max(1, static_cast<int>(std::lround(x))); };
  if (v.width && v.height && v.fit == "fill") return {rounder(*v.width), rounder(*v.height)};
  if (v.width && v.height && (v.fit == "contain" || v.fit == "cover")) return {rounder(*v.width), rounder(*v.height)};
  if (v.width && v.height) {
    // inside: within the box, keep aspect
    double s = std::min(*v.width / w, *v.height / h);
    return {rounder(w * s), rounder(h * s)};
  }
  if (v.width) { h = h * *v.width / w; w = *v.width; }
  else if (v.height) { w = w * *v.height / h; h = *v.height; }
  double s = 1;
  if (v.maxWidth && w > *v.maxWidth) s = std::min(s, *v.maxWidth / w);
  if (v.maxHeight && h > *v.maxHeight) s = std::min(s, *v.maxHeight / h);
  int W = rounder(w * s), H = rounder(h * s);
  // Rounding to even for 4:2:0 never goes past a maximum or, for a side that
  // wasn't asked for, past the source (641x359 → 640x358, not 642x360).
  auto down = [&](int x) { return needsEven ? std::max(2, x & ~1) : std::max(1, x); };
  if (v.maxWidth && W > *v.maxWidth) W = down(*v.maxWidth);
  if (v.maxHeight && H > *v.maxHeight) H = down(*v.maxHeight);
  if (!v.width && W > static_cast<int>(std::floor(w * s + 1e-6))) W = down(static_cast<int>(std::floor(w * s + 1e-6)));
  if (!v.height && H > static_cast<int>(std::floor(h * s + 1e-6))) H = down(static_cast<int>(std::floor(h * s + 1e-6)));
  return {W, H};
}

AVPixelFormat choosePixFmt(const AVCodec* codec, const AVCodecContext* encCtx, AVPixelFormat src, const std::string& wanted, bool tenBit) {
  const void* cfg = nullptr;
  int n = 0;
  avcodec_get_supported_config(encCtx, codec, AV_CODEC_CONFIG_PIX_FORMAT, 0, &cfg, &n);
  const auto* list = static_cast<const AVPixelFormat*>(cfg);
  auto supported = [&](AVPixelFormat f) {
    if (!list) return true;
    for (int i = 0; i < n; i++) if (list[i] == f) return true;
    return false;
  };
  if (!wanted.empty()) {
    AVPixelFormat f = av_get_pix_fmt(wanted.c_str());
    if (f == AV_PIX_FMT_NONE) throw Error(Code::InvalidArgument, "unknown pixelFormat '" + wanted + "'");
    if (!supported(f)) throw Error(Code::Unsupported, std::string(codec->name) + " can't encode " + wanted);
    return f;
  }
  std::string name = codec->name;
  bool picture = name == "mjpeg" || name == "png" || name == "apng" || name == "gif" || name == "libwebp" ||
                 name == "libwebp_anim" || name == "ffv1" || name == "rawvideo" || name.find("prores") != std::string::npos;
  if (!picture) {
    // Delivery codecs: 4:2:0, which every player decodes; 10-bit for HDR.
    // VideoToolbox encodes from biplanar NV12: given planar yuv420p it converts
    // every frame itself first (a 30 s 1080p→720p job: ~27% slower).
    bool vt = name.find("videotoolbox") != std::string::npos;
    std::vector<AVPixelFormat> prefs = tenBit ? std::vector<AVPixelFormat>{AV_PIX_FMT_P010LE, AV_PIX_FMT_YUV420P10LE, AV_PIX_FMT_YUV420P, AV_PIX_FMT_NV12}
                                       : vt   ? std::vector<AVPixelFormat>{AV_PIX_FMT_NV12, AV_PIX_FMT_YUV420P}
                                              : std::vector<AVPixelFormat>{AV_PIX_FMT_YUV420P, AV_PIX_FMT_NV12};
    for (auto f : prefs) if (supported(f)) return f;
  }
  if (name == "mjpeg" && supported(AV_PIX_FMT_YUVJ420P)) return AV_PIX_FMT_YUVJ420P;
  if (name == "gif" && supported(AV_PIX_FMT_PAL8)) return AV_PIX_FMT_PAL8;
  if (!list) return src;
  int loss = 0;
  AVPixelFormat best = avcodec_find_best_pix_fmt_of_list(list, src, 0, &loss);
  return best == AV_PIX_FMT_NONE ? list[0] : best;
}

// A quality in 0–100 → the encoder's own scale, or a bitrate.
void applyRateControl(AVCodecContext* c, const VideoOpts& v, AVDictionary** dict, double fps) {
  std::string name = c->codec->name;
  int q = std::clamp(v.quality.value_or(70), 0, 100);
  double pixelsPerSecond = static_cast<double>(c->width) * c->height * std::max(1.0, fps);
  bool efficient = name.find("hevc") != std::string::npos || name.find("vp9") != std::string::npos || name.find("av1") != std::string::npos;
  double bpp = 0.01 * std::pow(2.0, q / 20.0) * (efficient ? 0.6 : 1.0);
  int64_t estimated = static_cast<int64_t>(pixelsPerSecond * bpp);

  auto setInt = [&](const char* k, int64_t val) { av_dict_set_int(dict, k, val, 0); };
  if (v.bitrate) {
    c->bit_rate = *v.bitrate;
    if (name == "libvpx-vp9" || name == "libvpx") setInt("crf", 0), av_dict_set(dict, "crf", nullptr, 0);
  } else if (name == "libx264" || name == "libx265") {
    setInt("crf", v.crf.value_or(static_cast<int>(std::lround(51 - q * 0.4))));
  } else if (name == "libvpx-vp9" || name == "libvpx" || name == "libaom-av1" || name == "libsvtav1") {
    int crf = v.crf.value_or(static_cast<int>(std::lround(63 - q * 0.45)));
    setInt("crf", std::clamp(crf, name == "libvpx" ? 4 : 0, 63));
    if (name != "libsvtav1") c->bit_rate = 0;
    if (name == "libvpx") c->bit_rate = estimated;  // VP8 needs a target with crf
  } else if (name == "mjpeg") {
    c->flags |= AV_CODEC_FLAG_QSCALE;
    c->global_quality = FF_QP2LAMBDA * std::clamp(static_cast<int>(std::lround(31 - q * 0.29)), 2, 31);
  } else if (name == "libwebp" || name == "libwebp_anim") {
    av_dict_set(dict, "quality", std::to_string(q).c_str(), 0);
  } else if (name == "gif" || name == "apng" || name == "png" || name == "ffv1" || name == "rawvideo" || name == "wrapped_avframe") {
    // Lossless or palette: no rate control.
  } else {
    c->bit_rate = estimated;  // videotoolbox, mediacodec, openh264, mpeg4…
  }
  if (v.maxBitrate) {
    c->rc_max_rate = *v.maxBitrate;
    c->rc_buffer_size = static_cast<int>(std::min<int64_t>(*v.maxBitrate * 2, INT32_MAX));
  }
}

void applyPreset(AVCodecContext* c, const VideoOpts& v, AVDictionary** dict, bool hardware) {
  std::string name = c->codec->name;
  const std::string& p = v.preset;
  if (name == "libx264" || name == "libx265") {
    const char* x = p == "fastest" ? "ultrafast" : p == "fast" ? "veryfast" : p == "quality" ? "slow" : p == "best" ? "veryslow" : "medium";
    av_dict_set(dict, "preset", x, 0);
  } else if (name == "libvpx-vp9" || name == "libvpx") {
    bool rt = p == "fastest" || p == "fast" || p == "balanced";
    av_dict_set(dict, "deadline", rt ? "realtime" : (p == "best" ? "best" : "good"), 0);
    av_dict_set(dict, "cpu-used", p == "fastest" ? "8" : p == "fast" ? "7" : p == "balanced" ? "6" : p == "quality" ? "2" : "0", 0);
    av_dict_set(dict, "row-mt", "1", 0);
    av_dict_set(dict, "tile-columns", c->width >= 1280 ? "2" : "1", 0);
    av_dict_set(dict, "frame-parallel", "0", 0);
    av_dict_set(dict, "lag-in-frames", rt ? "0" : "25", 0);
  } else if (name == "libsvtav1") {
    av_dict_set(dict, "preset", p == "fastest" ? "12" : p == "fast" ? "10" : p == "balanced" ? "8" : p == "quality" ? "5" : "3", 0);
  } else if (hardware && name.find("videotoolbox") != std::string::npos) {
    if (p == "fastest" || p == "fast") av_dict_set(dict, "prio_speed", "1", 0);
    if (p == "fastest") av_dict_set(dict, "realtime", "1", 0);
  } else if (name == "libopenh264") {
    av_dict_set(dict, "allow_skip_frames", "0", 0);
  } else if (name == "libwebp" || name == "libwebp_anim") {
    av_dict_set(dict, "compression_level", p == "fastest" ? "0" : p == "fast" ? "2" : p == "balanced" ? "4" : "6", 0);
  }
}

void Engine::openVideoEncoder(const SourceVideo& src) {
  VideoOpts& v = opt_.video;
  const AVOutputFormat* of = out_->fmt->oformat;
  if (externalWanted_ && v.codec == "h264" && v.encoder.empty() && v.hardware != "never" && v.options.empty() &&
      (v.pixelFormat.empty() || v.pixelFormat == "yuv420p") && (isMovFamily(of) || std::string(of->name) == "matroska")) {
    openExternalVideo(src);
    return;
  }
  auto candidates = encoderCandidates(v.codec, v.encoder, v.hardware, AVMEDIA_TYPE_VIDEO);
  if (candidates.empty()) {
    if (v.hardware == "require") throw Error(Code::Unsupported, "no hardware " + v.codec + " encoder on this device");
    throw Error(Code::Unsupported, "this build has no " + v.codec + " encoder");
  }

  int sw = src.width, sh = src.height;
  if (sw <= 0 || sh <= 0) throw Error(Code::InvalidInput, "the video has no size");

  AVRational srcRate = src.frameRate;
  double fps = v.fps.value_or(srcRate.num > 0 && srcRate.den > 0 ? av_q2d(srcRate) : 30.0);
  if (v.maxFps && fps > *v.maxFps) fps = *v.maxFps;
  if (fps <= 0 || fps > 1000) fps = 30;
  video_.cfr = v.fps.has_value() || (v.maxFps && av_q2d(srcRate) > *v.maxFps);
  // IVF stores one time base for the file and counts its length in frames: constant rate.
  if (std::string(of->name) == "ivf") video_.cfr = true;
  video_.frameRate = av_d2q(fps, 1001000);

  const AVPixFmtDescriptor* sd = av_pix_fmt_desc_get(src.format);
  const bool srcHdr = src.trc == AVCOL_TRC_SMPTE2084 || src.trc == AVCOL_TRC_ARIB_STD_B67;
  bool tenBit = sd && sd->comp[0].depth > 8 && srcHdr;

  std::string lastError;
  for (size_t i = 0; i < candidates.size(); i++) {
    const AVCodec* codec = candidates[i].codec;
    CodecPtr c(avcodec_alloc_context3(codec));
    if (!c) throw Error(Code::Internal, "out of memory");
    AVPixelFormat pf;
    try {
      pf = choosePixFmt(codec, c.get(), src.format, v.pixelFormat,
                        tenBit && std::string(codec->name).find("hevc") != std::string::npos);
    } catch (const Error& e) {
      // A pixel format the hardware encoder can't take: the software one may.
      if (e.code != Code::Unsupported || i + 1 >= candidates.size()) throw;
      job_.log(AV_LOG_VERBOSE, std::string("[muxen] ") + e.what() + "; trying the next encoder");
      continue;
    }
    if (pf == AV_PIX_FMT_NONE) throw Error(Code::InvalidInput, "the video has no pixel format");
    const AVPixFmtDescriptor* pd = av_pix_fmt_desc_get(pf);
    bool needsEven = pd && (pd->log2_chroma_w > 0 || pd->log2_chroma_h > 0);
    auto [w, h] = targetSize(sw, sh, v, needsEven);
    if (opt_.limits.maxWidth && w > *opt_.limits.maxWidth) throw Error(Code::Limit, "the output is wider than limits.maxWidth");
    if (opt_.limits.maxHeight && h > *opt_.limits.maxHeight) throw Error(Code::Limit, "the output is taller than limits.maxHeight");
    c->width = w;
    c->height = h;
    c->pix_fmt = pf;
    c->sample_aspect_ratio = {1, 1};
    c->framerate = video_.frameRate;
    std::string name = codec->name;
    if (name == "gif") c->time_base = {1, 100};
    else if (video_.cfr) c->time_base = av_inv_q(video_.frameRate);
    else if (name == "mjpeg" || name == "png" || name == "libwebp") c->time_base = av_inv_q(video_.frameRate);
    else c->time_base = {1, 90000};
    if (name.find("mpeg4") != std::string::npos || name == "h263") c->time_base = av_inv_q(video_.frameRate);
    c->gop_size = std::max(1, static_cast<int>(std::lround(fps * v.keyframeInterval)));
    // Frame durations are rescaled to the encoder's time base (pullVideo): let
    // the packets carry them, so the last frame counts and VFR stays exact.
    c->flags |= AV_CODEC_FLAG_FRAME_DURATION;
    c->thread_count = job_.threads;
    // Keep the source's colour description.
    c->color_range = src.range;
    c->color_primaries = src.primaries;
    c->color_trc = src.trc;
    c->colorspace = src.space;
    if (c->color_range == AVCOL_RANGE_UNSPECIFIED) {
      const AVPixFmtDescriptor* cd = av_pix_fmt_desc_get(pf);
      bool rgb = cd && (cd->flags & (AV_PIX_FMT_FLAG_RGB | AV_PIX_FMT_FLAG_PAL));
      if (!rgb) c->color_range = pf == AV_PIX_FMT_YUVJ420P ? AVCOL_RANGE_JPEG : AVCOL_RANGE_MPEG;
    }
    const AVPixFmtDescriptor* od = av_pix_fmt_desc_get(pf);
    bool outRgb = od && (od->flags & (AV_PIX_FMT_FLAG_RGB | AV_PIX_FMT_FLAG_PAL));
    // HDR stays HDR only as 10-bit HEVC; anything else is tone mapped to SDR BT.709.
    bool toneMap = srcHdr && !(od && od->comp[0].depth > 8 && name.find("hevc") != std::string::npos);
    if (toneMap) {
      c->color_trc = outRgb ? AVCOL_TRC_IEC61966_2_1 : AVCOL_TRC_BT709;
      c->color_primaries = AVCOL_PRI_BT709;
      c->colorspace = outRgb ? AVCOL_SPC_RGB : AVCOL_SPC_BT709;
      c->color_range = outRgb ? AVCOL_RANGE_UNSPECIFIED : AVCOL_RANGE_MPEG;
    }
    // An RGB source (PNG, GIF) encoded as YUV: BT.709, limited range (the RGB
    // matrix tag doesn't apply, and VP9 refuses it with 4:2:0).
    const AVPixFmtDescriptor* sdesc = av_pix_fmt_desc_get(src.format);
    bool srcRgb = src.space == AVCOL_SPC_RGB || (sdesc && (sdesc->flags & (AV_PIX_FMT_FLAG_RGB | AV_PIX_FMT_FLAG_PAL)));
    if (srcRgb && !outRgb) {
      c->colorspace = AVCOL_SPC_BT709;
      if (pf != AV_PIX_FMT_YUVJ420P) c->color_range = AVCOL_RANGE_MPEG;
    }
    if (outRgb) c->colorspace = c->colorspace == AVCOL_SPC_RGB ? AVCOL_SPC_RGB : AVCOL_SPC_UNSPECIFIED;
    // MediaCodec makes a global header by encoding a dummy frame, sending EOS
    // and flushing; Codec2's software encoders never take input again after
    // that. MP4/MOV read the parameter sets from the first packet; for other
    // muxers the header waits for that packet (see headerHeld_).
    bool mediacodec = std::strstr(codec->name, "_mediacodec") != nullptr;
    if ((out_->fmt->oformat->flags & AVFMT_GLOBALHEADER) && !mediacodec) c->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;

    AVDictionary* dict = nullptr;
    applyPreset(c.get(), v, &dict, candidates[i].hardware);
    applyRateControl(c.get(), v, &dict, fps);
    if (!v.profile.empty()) av_dict_set(&dict, "profile", v.profile.c_str(), 0);
    for (auto& [k, val] : v.options.items()) av_dict_set(&dict, k.c_str(), val.is_string() ? val.get<std::string>().c_str() : val.dump().c_str(), 0);

    JobScope scope(job_);
    int ret = avcodec_open2(c.get(), codec, &dict);
    av_dict_free(&dict);
    if (ret < 0) {
      lastError = std::string(codec->name) + ": " + averrString(ret);
      job_.log(AV_LOG_WARNING, "[muxen] " + lastError + (i + 1 < candidates.size() ? "; trying the next encoder" : ""));
      if (job_.cancelled()) throw Error(Code::Aborted, "aborted");
      continue;
    }
    video_.enc = std::move(c);
    video_.hardware = candidates[i].hardware;
    video_.width = w;
    video_.height = h;
    video_.pixFmt = pf;
    video_.palette = pf == AV_PIX_FMT_PAL8;
    video_.toneMap = toneMap;
    if (!outRgb && !video_.palette) {
      video_.sinkColorspace = video_.enc->colorspace != AVCOL_SPC_UNSPECIFIED ? video_.enc->colorspace : -1;
      video_.sinkRange = video_.enc->color_range != AVCOL_RANGE_UNSPECIFIED ? video_.enc->color_range : -1;
    }
    video_.st = newStream();
    check(job_, avcodec_parameters_from_context(video_.st->codecpar, video_.enc.get()), Code::Internal, "video parameters");
    if (video_.enc->codec_id == AV_CODEC_ID_HEVC && isMovFamily(of)) video_.st->codecpar->codec_tag = MKTAG('h', 'v', 'c', '1');
    video_.st->time_base = video_.enc->time_base;
    video_.st->avg_frame_rate = video_.frameRate;
    return;
  }
  throw Error(Code::Unsupported, "can't open a " + v.codec + " encoder (" + lastError + ")\n" + job_.logTail());
}

void Engine::openAudioEncoder(int srcRate, const AVChannelLayout& srcLayout) {
  AudioOpts& a = opt_.audio;
  auto candidates = encoderCandidates(a.codec, a.encoder, "never", AVMEDIA_TYPE_AUDIO);
  if (candidates.empty()) throw Error(Code::Unsupported, "this build has no " + a.codec + " encoder");
  const AVCodec* codec = candidates[0].codec;
  CodecPtr c(avcodec_alloc_context3(codec));
  if (!c) throw Error(Code::Internal, "out of memory");

  // Sample rate: asked for, else the source's, then the nearest the encoder takes.
  int rate = a.sampleRate.value_or(srcRate > 0 ? srcRate : 48000);
  // Opus always plays back at 48 kHz (it's what every decoder outputs and what
  // probe reports); a lower coding rate is only bandwidth: 48000 unless asked.
  if (!a.sampleRate && codec->id == AV_CODEC_ID_OPUS) rate = 48000;
  const void* cfg = nullptr;
  int n = 0;
  avcodec_get_supported_config(c.get(), codec, AV_CODEC_CONFIG_SAMPLE_RATE, 0, &cfg, &n);
  if (cfg && n > 0) {
    const int* rates = static_cast<const int*>(cfg);
    int best = rates[0];
    for (int i = 0; i < n; i++)
      if (std::abs(rates[i] - rate) < std::abs(best - rate) || (rates[i] >= rate && best < rate && std::abs(rates[i] - rate) <= std::abs(best - rate)))
        best = rates[i];
    bool exact = false;
    for (int i = 0; i < n; i++) exact |= rates[i] == rate;
    if (!exact) rate = best;
  }
  int channels = a.channels.value_or(srcLayout.nb_channels > 0 ? srcLayout.nb_channels : 2);
  std::string name = codec->name;
  if (name == "libmp3lame" || name == "libopus" || name == "opus" || name == "aac_at") channels = std::min(channels, name == "libopus" ? 8 : 2);
  AVChannelLayout layout{};
  if (!a.channels && srcLayout.nb_channels == channels && srcLayout.order == AV_CHANNEL_ORDER_NATIVE)
    av_channel_layout_copy(&layout, &srcLayout);
  else
    av_channel_layout_default(&layout, channels);
  // The encoder's supported layouts, if it lists them.
  avcodec_get_supported_config(c.get(), codec, AV_CODEC_CONFIG_CHANNEL_LAYOUT, 0, &cfg, &n);
  if (cfg && n > 0) {
    const auto* layouts = static_cast<const AVChannelLayout*>(cfg);
    bool ok = false;
    for (int i = 0; i < n; i++) ok |= av_channel_layout_compare(&layouts[i], &layout) == 0;
    if (!ok) {
      av_channel_layout_uninit(&layout);
      bool found = false;
      for (int i = 0; i < n && !found; i++)
        if (layouts[i].nb_channels == channels) { av_channel_layout_copy(&layout, &layouts[i]); found = true; }
      if (!found) av_channel_layout_copy(&layout, &layouts[0]);
    }
  }
  avcodec_get_supported_config(c.get(), codec, AV_CODEC_CONFIG_SAMPLE_FORMAT, 0, &cfg, &n);
  AVSampleFormat sf = cfg && n > 0 ? static_cast<const AVSampleFormat*>(cfg)[0] : AV_SAMPLE_FMT_FLTP;
  if (cfg && n > 0) {
    // Prefer float formats when offered (no extra quantisation step).
    const auto* fmts = static_cast<const AVSampleFormat*>(cfg);
    for (int i = 0; i < n; i++) if (fmts[i] == AV_SAMPLE_FMT_FLTP || fmts[i] == AV_SAMPLE_FMT_FLT) { sf = fmts[i]; break; }
  }

  c->sample_rate = rate;
  c->sample_fmt = sf;
  av_channel_layout_copy(&c->ch_layout, &layout);
  c->time_base = {1, rate};
  c->thread_count = job_.threads;
  bool lossless = name == "flac" || name == "alac" || name.rfind("pcm_", 0) == 0 || name == "wavpack";
  if (!lossless) {
    int perChannel = name == "libopus" || name == "opus" ? 48000 : 64000;
    c->bit_rate = a.bitrate.value_or(std::min<int64_t>(perChannel * std::min(channels, 2) + (channels > 2 ? 32000 * (channels - 2) : 0), 512000));
  }
  if (out_->fmt->oformat->flags & AVFMT_GLOBALHEADER) c->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
  if (name == "opus") c->strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL;
  AVDictionary* dict = nullptr;
  for (auto& [k, val] : a.options.items()) av_dict_set(&dict, k.c_str(), val.is_string() ? val.get<std::string>().c_str() : val.dump().c_str(), 0);
  JobScope scope(job_);
  int ret = avcodec_open2(c.get(), codec, &dict);
  av_dict_free(&dict);
  av_channel_layout_uninit(&layout);
  check(job_, ret, Code::Unsupported, std::string("can't open the ") + codec->name + " encoder");
  audio_.enc = std::move(c);
  audio_.sampleRate = rate;
  av_channel_layout_copy(&audio_.layout, &audio_.enc->ch_layout);
  audio_.sampleFmt = sf;
  audio_.frameSize = (audio_.enc->codec->capabilities & AV_CODEC_CAP_VARIABLE_FRAME_SIZE) ? 0 : audio_.enc->frame_size;
  audio_.fifo = av_audio_fifo_alloc(sf, audio_.enc->ch_layout.nb_channels, std::max(audio_.frameSize, 1024) * 4);
  if (!audio_.fifo) throw Error(Code::Internal, "out of memory");
  audio_.st = newStream();
  check(job_, avcodec_parameters_from_context(audio_.st->codecpar, audio_.enc.get()), Code::Internal, "audio parameters");
  audio_.st->time_base = audio_.enc->time_base;
}

// -- filter chains -------------------------------------------------------------

std::string Engine::videoChain(InputFile& in, AVStream* ist, double base, const Segment& seg) const {
  const VideoOpts& v = opt_.video;
  std::vector<std::string> f;
  if (seg.start || seg.end) {
    std::string t = "trim=";
    t += "start=" + fmtDouble(base + seg.start.value_or(0));
    if (seg.end) t += ":end=" + fmtDouble(base + *seg.end);
    f.push_back(t);
  }
  f.push_back("setpts=PTS-" + fmtDouble(base + seg.start.value_or(0)) + "/TB");
  std::string deint = deinterlaceFilter(ist->codecpar);
  if (!deint.empty()) f.push_back(deint);
  if (video_.toneMap && isHdr(ist->codecpar)) f.push_back(toneMapFilter());
  int rot = v.autoRotate ? InputFile::rotation(ist) : 0;
  if (rot) f.push_back(rotationFilter(rot));
  if (!v.filter.empty()) f.push_back(v.filter);
  videoTail(f);
  (void)in;
  return joinFilters(f);
}

// Fits frames into the encoder's: size, square pixels, rate, pixel format.
void Engine::videoTail(std::vector<std::string>& f) const {
  const VideoOpts& v = opt_.video;
  int W = video_.width, H = video_.height;
  std::string flags = ":flags=bicubic";
  if (v.fit == "cover" && v.width && v.height) {
    f.push_back("scale=" + std::to_string(W) + ":" + std::to_string(H) + ":force_original_aspect_ratio=increase:reset_sar=1" + flags);
    f.push_back("crop=" + std::to_string(W) + ":" + std::to_string(H));
  } else if (v.fit == "fill") {
    f.push_back("scale=" + std::to_string(W) + ":" + std::to_string(H) + flags);
  } else {
    // inside / contain, and every later segment of a join: letterbox to W×H.
    f.push_back("scale=" + std::to_string(W) + ":" + std::to_string(H) + ":force_original_aspect_ratio=decrease:reset_sar=1" + flags);
    f.push_back("pad=" + std::to_string(W) + ":" + std::to_string(H) + ":(ow-iw)/2:(oh-ih)/2:color=black");
  }
  f.push_back("setsar=1");
  if (video_.cfr) f.push_back("fps=" + std::to_string(video_.frameRate.num) + "/" + std::to_string(video_.frameRate.den));
  if (video_.palette) {
    f.push_back("split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle");
  } else {
    f.push_back(std::string("format=") + av_get_pix_fmt_name(video_.pixFmt));
  }
}

std::string Engine::audioChain(AVStream* ist, double base, const Segment& seg) const {
  const AudioOpts& a = opt_.audio;
  std::vector<std::string> f;
  if (seg.start || seg.end) {
    std::string t = "atrim=start=" + fmtDouble(base + seg.start.value_or(0));
    if (seg.end) t += ":end=" + fmtDouble(base + *seg.end);
    f.push_back(t);
  }
  f.push_back("asetpts=PTS-" + fmtDouble(base + seg.start.value_or(0)) + "/TB");
  if (a.volume) f.push_back("volume=" + fmtDouble(*a.volume));
  if (a.normalize) f.push_back("loudnorm=I=-16:TP=-1.5:LRA=11");
  if (!a.filter.empty()) f.push_back(a.filter);
  audioTail(f);
  (void)ist;
  return joinFilters(f);
}

// Converts samples to what the encoder takes.
void Engine::audioTail(std::vector<std::string>& f) const {
  f.push_back("aresample=" + std::to_string(audio_.sampleRate));
  char layout[128] = {0};
  av_channel_layout_describe(&audio_.layout, layout, sizeof layout);
  f.push_back(std::string("aformat=sample_fmts=") + av_get_sample_fmt_name(audio_.sampleFmt) +
              ":sample_rates=" + std::to_string(audio_.sampleRate) + ":channel_layouts=" + layout);
}

// -- writing -------------------------------------------------------------------

namespace {
/** Copies the parameter sets in an encoded packet (H.264/HEVC, Annex B) into par->extradata. */
bool extradataFromPacket(AVCodecParameters* par, const AVPacket* in) {
  const AVBitStreamFilter* f = av_bsf_get_by_name("extract_extradata");
  AVBSFContext* bsf = nullptr;
  if (!f || av_bsf_alloc(f, &bsf) < 0) return false;
  bool ok = false;
  PacketPtr p = makePacket();
  if (avcodec_parameters_copy(bsf->par_in, par) >= 0 && av_bsf_init(bsf) >= 0 && av_packet_ref(p.get(), in) >= 0 &&
      av_bsf_send_packet(bsf, p.get()) >= 0 && av_bsf_receive_packet(bsf, p.get()) >= 0) {
    size_t n = 0;
    const uint8_t* d = av_packet_get_side_data(p.get(), AV_PKT_DATA_NEW_EXTRADATA, &n);
    if (d && n > 0 && n < (1u << 20)) {
      av_freep(&par->extradata);
      par->extradata = static_cast<uint8_t*>(av_mallocz(n + AV_INPUT_BUFFER_PADDING_SIZE));
      if (par->extradata) {
        std::memcpy(par->extradata, d, n);
        par->extradata_size = static_cast<int>(n);
        ok = true;
      }
    }
  }
  av_bsf_free(&bsf);
  return ok;
}
}  // namespace

void Engine::startHeldOutput() {
  // Called with writeMutex_ held.
  headerHeld_ = false;
  AVDictionary* opts = nullptr;
  try {
    out_->writeHeader(&opts);
  } catch (...) {
    av_dict_free(&opts);
    throw;
  }
  av_dict_free(&opts);
  auto held = std::move(held_);
  held_.clear();
  for (auto& h : held) writeLocked(h.pkt.get(), h.st, h.from);
}

void Engine::write(AVPacket* pkt, AVStream* st, AVRational from) {
  std::lock_guard<std::mutex> lock(writeMutex_);
  if (headerHeld_) {
    if (st != video_.st) {
      // Audio and subtitles before the first video packet wait with the header.
      PacketPtr copy = makePacket();
      check(job_, av_packet_ref(copy.get(), pkt), Code::Internal, "holding a packet");
      held_.push_back({std::move(copy), st, from});
      return;
    }
    if (video_.st->codecpar->extradata_size == 0 && !extradataFromPacket(video_.st->codecpar, pkt))
      job_.log(AV_LOG_WARNING, "[muxen] the first video packet has no parameter sets");
    startHeldOutput();
  }
  writeLocked(pkt, st, from);
}

void Engine::writeLocked(AVPacket* pkt, AVStream* st, AVRational from) {
  pkt->stream_index = st->index;
  if (st == video_.st && !video_.copy && pkt->pts != AV_NOPTS_VALUE) {
    auto it = video_.durations.find(pkt->pts);
    if (it != video_.durations.end()) {
      if (pkt->duration <= 0) pkt->duration = it->second;
      video_.durations.erase(it);
    }
  }
  av_packet_rescale_ts(pkt, from, st->time_base);
  double t = toSeconds(pkt->pts != AV_NOPTS_VALUE ? pkt->pts + pkt->duration : pkt->dts, st->time_base);
  if (std::isfinite(t)) lastTime_ = std::max(lastTime_, t);
  JobScope scope(job_);
  int ret = av_interleaved_write_frame(out_->fmt, pkt);
  if (ret < 0 && out_->overLimit()) throw Error(Code::Limit, "the output grew past limits.maxOutputBytes");
  check(job_, ret, Code::Io, "writing the output");
  checkOutputLimit();
  meter_->update(lastTime_, video_.frames, out_->bytesWritten());
}

void Engine::checkOutputLimit() {
  if (opt_.limits.maxOutputBytes && out_->bytesWritten() > *opt_.limits.maxOutputBytes)
    throw Error(Code::Limit, "the output grew past limits.maxOutputBytes");
  if (opt_.limits.maxDuration && lastTime_ > *opt_.limits.maxDuration + 0.5)
    throw Error(Code::Limit, "the output is longer than limits.maxDuration");
}

void Engine::drainEncoder(AVCodecContext* enc, AVStream* st) {
  // One packet per thread: video drains on the encoder thread, audio here.
  thread_local PacketPtr pkt = makePacket();
  while (true) {
    int ret = avcodec_receive_packet(enc, pkt.get());
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) return;
    check(job_, ret, Code::Internal, "encoding");
    write(pkt.get(), st, enc->time_base);
    av_packet_unref(pkt.get());
  }
}

void Engine::encodeVideo(AVFrame* frame) {
  if (video_.external) {
    if (!frame) return;  // the caller flushes its encoder
    if (frame->pts <= video_.lastPts) frame->pts = video_.lastPts + 1;
    video_.lastPts = frame->pts;
    FramePtr ref(av_frame_clone(frame));
    if (!ref) throw Error(Code::Internal, "out of memory");
    externalFrames_.push_back(std::move(ref));
    std::lock_guard<std::mutex> lock(writeMutex_);  // the meter reads it
    video_.frames++;
    return;
  }
#ifdef FFB_PIPELINE
  if (job_.threads != 1) {
    if (!encodeThread_) encodeThread_ = std::make_unique<EncodeThread>(job_, [this](AVFrame* f) { encodeVideoNow(f); });
    if (frame) encodeThread_->push(frame);
    else encodeThread_->finish();
    return;
  }
#endif
  encodeVideoNow(frame);
}

void Engine::encodeVideoNow(AVFrame* frame) {
  AVCodecContext* enc = video_.enc.get();
  if (frame) {
    frame->pict_type = AV_PICTURE_TYPE_NONE;
    if (frame->pts <= video_.lastPts) frame->pts = video_.lastPts + 1;
    video_.lastPts = frame->pts;
    std::lock_guard<std::mutex> lock(writeMutex_);  // the meter reads it
    video_.frames++;
    if (frame->duration > 0) video_.durations[frame->pts] = frame->duration;
    if (video_.durations.size() > 512) video_.durations.erase(video_.durations.begin());  // dropped frames
  }
  JobScope scope(job_);
  sendFrame(enc, video_.st, frame, "encoding video");
}

void Engine::encodeAudio(AVFrame* frame) {
  AVCodecContext* enc = audio_.enc.get();
  JobScope scope(job_);
  sendFrame(enc, audio_.st, frame, "encoding audio");
}

// Hardware encoders (MediaCodec) take a frame only when they have room and
// emit packets when they're ready: EAGAIN on send means "collect output, then
// offer it again", and after the flush, EAGAIN on receive means "not yet".
// Software encoders never hit either path.
void Engine::sendFrame(AVCodecContext* enc, AVStream* st, AVFrame* frame, const char* what) {
  while (true) {
    int ret = avcodec_send_frame(enc, frame);
    if (ret == AVERROR_EOF) return;
    if (ret != AVERROR(EAGAIN)) {
      check(job_, ret, Code::Internal, what);
      break;
    }
    job_.throwIfCancelled();
    drainEncoder(enc, st);
    av_usleep(1000);
  }
  if (frame) {
    drainEncoder(enc, st);
    return;
  }
  // Flushing: take every last packet, up to the encoder's EOF.
  thread_local PacketPtr pkt = makePacket();
  for (int idle = 0;;) {
    int ret = avcodec_receive_packet(enc, pkt.get());
    if (ret == AVERROR_EOF) return;
    if (ret == AVERROR(EAGAIN)) {
      job_.throwIfCancelled();
      if (++idle > 5000) throw Error(Code::Internal, std::string(what) + ": the encoder never finished");
      av_usleep(1000);
      continue;
    }
    check(job_, ret, Code::Internal, what);
    idle = 0;
    write(pkt.get(), st, enc->time_base);
    av_packet_unref(pkt.get());
  }
}

// Filtered samples go through a FIFO so the encoder always gets whole frames,
// across segment boundaries too. Timestamps are a running sample count: the
// track stays gapless, and a gap in the source becomes silence.
void Engine::queueAudio(AVFrame* frame, int64_t pts) {
  if (!audio_.started) {
    audio_.nextPts = std::max<int64_t>(pts, 0);
    audio_.started = true;
  }
  int64_t queuedEnd = audio_.nextPts + av_audio_fifo_size(audio_.fifo);
  int skip = 0;
  if (pts > queuedEnd + audio_.sampleRate / 50) {
    padAudioTo(pts);  // > 20 ms gap
  } else if (pts + frame->nb_samples <= queuedEnd - audio_.sampleRate / 50) {
    return;           // entirely in the past: drop
  } else if (pts < queuedEnd - audio_.sampleRate / 50) {
    skip = static_cast<int>(queuedEnd - pts);  // overlaps: drop the overlap
  }
  int n = frame->nb_samples - skip;
  if (n <= 0) return;
  if (skip > 0) {
    std::vector<uint8_t*> planes(frame->ch_layout.nb_channels > 8 ? frame->ch_layout.nb_channels : 8);
    int bps = av_get_bytes_per_sample(static_cast<AVSampleFormat>(frame->format));
    bool planar = av_sample_fmt_is_planar(static_cast<AVSampleFormat>(frame->format));
    int nplanes = planar ? frame->ch_layout.nb_channels : 1;
    int stride = planar ? bps : bps * frame->ch_layout.nb_channels;
    for (int p = 0; p < nplanes; p++) planes[p] = frame->extended_data[p] + skip * stride;
    fifoWrite(reinterpret_cast<void**>(planes.data()), n);
  } else {
    fifoWrite(reinterpret_cast<void**>(frame->extended_data), n);
  }
  sendAudio(false);
}

void Engine::padAudioTo(int64_t pts) {
  int64_t queuedEnd = audio_.nextPts + av_audio_fifo_size(audio_.fifo);
  if (!audio_.started) {
    // No audio yet (a join that starts with a silent input): silence from the start.
    audio_.nextPts = 0;
    audio_.started = true;
    queuedEnd = 0;
  }
  int64_t missing = pts - queuedEnd;
  auto silent = makeFrame();
  while (missing > 0) {
    int n = static_cast<int>(std::min<int64_t>(missing, 4096));
    silent->nb_samples = n;
    silent->format = audio_.sampleFmt;
    silent->sample_rate = audio_.sampleRate;
    av_channel_layout_copy(&silent->ch_layout, &audio_.layout);
    check(job_, av_frame_get_buffer(silent.get(), 0), Code::Internal, "silence");
    av_samples_set_silence(silent->extended_data, 0, n, silent->ch_layout.nb_channels, audio_.sampleFmt);
    fifoWrite(reinterpret_cast<void**>(silent->extended_data), n);
    av_frame_unref(silent.get());
    missing -= n;
    sendAudio(false);
  }
}

// Black frames up to `us` (output time): a joined input with no video.
void Engine::padVideoTo(int64_t us) {
  if (!video_.enc || video_.palette || video_.frameRate.num <= 0) return;
  int64_t step = av_rescale_q(1, av_inv_q(video_.frameRate), AV_TIME_BASE_Q);
  if (step <= 0 || videoEndUs_ + step / 2 >= us) return;
  auto black = makeFrame();
  black->format = video_.pixFmt;
  black->width = video_.width;
  black->height = video_.height;
  black->color_range = video_.enc->color_range;
  black->colorspace = video_.enc->colorspace;
  check(job_, av_frame_get_buffer(black.get(), 0), Code::Internal, "black frame");
  ptrdiff_t lines[4] = {black->linesize[0], black->linesize[1], black->linesize[2], black->linesize[3]};
  check(job_, av_image_fill_black(black->data, lines, video_.pixFmt, video_.enc->color_range, video_.width, video_.height),
        Code::Internal, "black frame");
  AVRational tb = video_.enc->time_base;
  while (videoEndUs_ + step / 2 < us) {
    job_.throwIfCancelled();
    black->pts = av_rescale_q(videoEndUs_, AV_TIME_BASE_Q, tb);
    black->duration = av_rescale_q(step, AV_TIME_BASE_Q, tb);
    encodeVideo(black.get());
    videoEndUs_ += step;
  }
}

void Engine::sendAudio(bool flush) {
  int want = audio_.frameSize > 0 ? audio_.frameSize : 4096;
  auto f = makeFrame();
  while (av_audio_fifo_size(audio_.fifo) >= want || (flush && av_audio_fifo_size(audio_.fifo) > 0)) {
    int n = std::min(want, av_audio_fifo_size(audio_.fifo));
    f->nb_samples = n;
    f->format = audio_.sampleFmt;
    f->sample_rate = audio_.sampleRate;
    av_channel_layout_copy(&f->ch_layout, &audio_.layout);
    check(job_, av_frame_get_buffer(f.get(), 0), Code::Internal, "audio frame");
    av_audio_fifo_read(audio_.fifo, reinterpret_cast<void**>(f->extended_data), n);
    f->pts = audio_.nextPts;
    audio_.nextPts += n;
    encodeAudio(f.get());
    av_frame_unref(f.get());
  }
}

// A text subtitle, decoded and encoded again in the output's format, its
// times shifted like the rest of the segment and clipped to the trim.
void Engine::convertSubtitle(SubtitleConversion& c, AVPacket* pkt, double cut, std::optional<double> stop) {
  AVSubtitle sub{};
  int got = 0;
  JobScope scope(job_);
  if (avcodec_decode_subtitle2(c.dec.get(), &sub, &got, pkt) < 0 || !got) return;
  struct Free { AVSubtitle* s; ~Free() { avsubtitle_free(s); } } freeSub{&sub};
  if (sub.pts == AV_NOPTS_VALUE) return;
  int64_t startUs = sub.pts + int64_t(sub.start_display_time) * 1000;
  int64_t endUs = sub.end_display_time > sub.start_display_time ? sub.pts + int64_t(sub.end_display_time) * 1000
                  : pkt->duration > 0 ? startUs + av_rescale_q(pkt->duration, c.dec->pkt_timebase, AV_TIME_BASE_Q)
                                      : startUs + 2 * AV_TIME_BASE;
  int64_t cutUs = secondsToAv(cut);
  if (stop) endUs = std::min(endUs, secondsToAv(*stop));
  startUs = std::max(startUs, cutUs);
  if (endUs <= startUs) return;
  sub.pts = startUs - cutUs;
  sub.start_display_time = 0;
  sub.end_display_time = static_cast<uint32_t>((endUs - startUs) / 1000);
  std::vector<uint8_t> buf(1 << 16);
  int n = avcodec_encode_subtitle(c.enc.get(), buf.data(), static_cast<int>(buf.size()), &sub);
  if (n <= 0) {
    job_.log(AV_LOG_WARNING, "[muxen] skipped a subtitle that couldn't be converted");
    return;
  }
  PacketPtr out = makePacket();
  check(job_, av_new_packet(out.get(), n), Code::Internal, "subtitle");
  std::memcpy(out->data, buf.data(), n);
  out->pts = out->dts = sub.pts;
  out->duration = int64_t(sub.end_display_time) * 1000;
  write(out.get(), c.st, AV_TIME_BASE_Q);
}

// -- one input -------------------------------------------------------------------

// The state of one segment lives in join_->seg (SegmentRun) between steps;
// the names below are references to it, so the lambdas, which capture them,
// stay valid from one step to the next.
#define FFB_SEGMENT_STATE(S)                                                              \
  auto& index = S.index;                                                                  \
  auto& fmt = S.fmt;                                                                      \
  auto& seg = S.seg;                                                                      \
  auto& cut = S.cut;                                                                      \
  auto& stop = S.stop;                                                                    \
  auto& vdec = S.vdec;                                                                    \
  auto& adec = S.adec;                                                                    \
  auto& vg = S.vg;                                                                        \
  auto& ag = S.ag;                                                                        \
  auto& vst = S.vst;                                                                      \
  auto& ast = S.ast;                                                                      \
  auto& videoDone = S.videoDone;                                                          \
  auto& audioDone = S.audioDone;                                                          \
  auto& copyVideoStarted = S.copyVideoStarted;                                            \
  auto& pullVideo = S.pullVideo;                                                          \
  auto& pullAudio = S.pullAudio;                                                          \
  auto& decodeInto = S.decodeInto;                                                        \
  auto& frame = S.frame;                                                                  \
  auto& filtered = S.filtered;                                                            \
  auto& offsetUs = S.offsetUs;                                                            \
  (void)frame, (void)filtered, (void)offsetUs, (void)index, (void)fmt, (void)seg, (void)cut, (void)stop, (void)vdec, (void)adec, (void)vg, \
      (void)ag, (void)vst, (void)ast, (void)videoDone, (void)audioDone, (void)copyVideoStarted, \
      (void)pullVideo, (void)pullAudio, (void)decodeInto

void Engine::beginSegment(size_t segIndex, InputFile& in, int vIdx, int aIdx, const Segment& segment) {
  join_->seg = std::make_unique<SegmentRun>();
  SegmentRun& S = *join_->seg;
  FFB_SEGMENT_STATE(S);
  index = segIndex;
  seg = segment;
  fmt = in.fmt;
  double base = fmt->start_time != AV_NOPTS_VALUE ? static_cast<double>(fmt->start_time) / AV_TIME_BASE : 0;
  cut = base + seg.start.value_or(0);
  if (seg.end) stop = base + *seg.end;

  // Decoders and graphs for what we encode.
  vst = vIdx >= 0 ? fmt->streams[vIdx] : nullptr;
  ast = aIdx >= 0 ? fmt->streams[aIdx] : nullptr;
  if (vst && video_.enc) {
    vdec = std::make_unique<Decoder>(job_, vst, opt_.decodeHw, opt_.limits.maxPixels.value_or(0));
    vdec->test = opt_.decodeTest;
    std::string args = videoSourceArgs(vdec->get(), vst->time_base, vdec->outputFormat());
    vg = buildGraph(job_, "buffer", args, "buffersink", videoChain(in, vst, base, seg), video_.sinkColorspace, video_.sinkRange);
  }
  if (ast && audio_.enc) {
    adec = std::make_unique<Decoder>(job_, ast);
    std::string args = audioSourceArgs(adec->get(), ast->time_base);
    ag = buildGraph(job_, "abuffer", args, "abuffersink", audioChain(ast, base, seg));
  }
  if (seg.start && *seg.start > 0) {
    if (!seekBefore(job_, fmt, vIdx, cut)) {
      // Unseekable input: decode from the start; the trim filter discards.
      job_.log(AV_LOG_VERBOSE, "[muxen] input not seekable, reading from the start");
    }
  }

  S.frame = makeFrame();
  S.filtered = makeFrame();
  S.offsetUs = offsetUs_;
  videoDone = !vst;
  audioDone = !ast;

  pullVideo = [&](bool flush) {
    while (!vg.eof && !backlog()) {
      JobScope scope(job_);
      int ret = av_buffersink_get_frame(vg.sink, filtered.get());
      if (ret == AVERROR(EAGAIN)) return;
      if (ret == AVERROR_EOF) { vg.eof = true; videoDone = true; return; }
      check(job_, ret, Code::Internal, "filtering video");
      AVRational tb = av_buffersink_get_time_base(vg.sink);
      int64_t pts = filtered->pts == AV_NOPTS_VALUE ? 0 : filtered->pts;
      int64_t end = av_rescale_q(pts + std::max<int64_t>(filtered->duration, 0), tb, AV_TIME_BASE_Q) + offsetUs;
      filtered->pts = av_rescale_q(pts, tb, video_.enc->time_base) + av_rescale_q(offsetUs, AV_TIME_BASE_Q, video_.enc->time_base);
      filtered->duration = av_rescale_q(filtered->duration, tb, video_.enc->time_base);
      segmentEndUs_ = std::max(segmentEndUs_, end);
      videoEndUs_ = std::max(videoEndUs_, end);
      encodeVideo(filtered.get());
      av_frame_unref(filtered.get());
    }
    (void)flush;
  };
  pullAudio = [&]() {
    while (!ag.eof) {
      JobScope scope(job_);
      int ret = av_buffersink_get_frame(ag.sink, filtered.get());
      if (ret == AVERROR(EAGAIN)) return;
      if (ret == AVERROR_EOF) { ag.eof = true; audioDone = true; return; }
      check(job_, ret, Code::Internal, "filtering audio");
      AVRational tb = av_buffersink_get_time_base(ag.sink);
      int64_t pts = filtered->pts == AV_NOPTS_VALUE ? audio_.nextPts : filtered->pts;
      AVRational etb = audio_.enc->time_base;
      int64_t outPts = av_rescale_q(pts, tb, etb) + av_rescale_q(offsetUs, AV_TIME_BASE_Q, etb);
      int64_t end = av_rescale_q(outPts + filtered->nb_samples, etb, AV_TIME_BASE_Q);
      segmentEndUs_ = std::max(segmentEndUs_, end);
      queueAudio(filtered.get(), outPts);
      av_frame_unref(filtered.get());
    }
  };
  decodeInto = [&](Decoder& d, AVPacket* pkt, Graph& g, bool isVideo) {
    JobScope scope(job_);
    int ret = d.send(pkt);
    AVCodecContext* dec = d.get();
    auto overPixels = [&] {
      // The decoder refuses pictures over max_pixels before allocating them;
      // that shows here as a decode error.
      return isVideo && opt_.limits.maxPixels && static_cast<int64_t>(dec->width) * dec->height > *opt_.limits.maxPixels;
    };
    if (ret < 0 && ret != AVERROR(EAGAIN) && ret != AVERROR_EOF) {
      if (job_.cancelled()) throw Error(Code::Aborted, "aborted");
      if (overPixels()) throw Error(Code::Limit, "the video has more pixels than limits.maxPixels");
      // A damaged packet: skip it, as ffmpeg does, rather than fail the job.
      job_.log(AV_LOG_WARNING, std::string("[muxen] skipped a damaged ") + (isVideo ? "video" : "audio") + " packet: " + averrString(ret));
      return;
    }
    while (true) {
      ret = d.receive(frame.get());
      dec = d.get();
      if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) break;
      if (ret < 0) {
        if (overPixels()) throw Error(Code::Limit, "the video has more pixels than limits.maxPixels");
        job_.log(AV_LOG_WARNING, std::string("[muxen] decode error: ") + averrString(ret));
        break;
      }
      frame->pts = frame->best_effort_timestamp;
      if (!g.eof) {
        int r = av_buffersrc_add_frame_flags(g.src, frame.get(), AV_BUFFERSRC_FLAG_KEEP_REF);
        if (r < 0 && r != AVERROR_EOF) check(job_, r, Code::Internal, "filter input");
      }
      av_frame_unref(frame.get());
      if (isVideo) pullVideo(false); else pullAudio();
    }
  };

}

// Demux: one packet. False when the segment is read.
bool Engine::stepSegment() {
  SegmentRun& S = *join_->seg;
  FFB_SEGMENT_STATE(S);
  {
    job_.throwIfCancelled();
    // Frames the external encoder had no room for yet.
    if (video_.external && vg.graph && !vg.eof) {
      pullVideo(false);
      if (backlog()) return true;
    }
    bool encodedDone = (!vg.graph || videoDone) && (!ag.graph || audioDone);
    bool copyDone = (!video_.copy || videoDone) && (!audio_.copy || audioDone);
    if (encodedDone && copyDone && (vg.graph || ag.graph || video_.copy || audio_.copy)) return false;
    int ret;
    {
      JobScope scope(job_);
      ret = av_read_frame(fmt, pkt_.get());
    }
    if (ret == AVERROR_EOF || (ret == AVERROR(EIO) && avio_feof(fmt->pb))) return false;
    if (ret < 0) {
      if (job_.cancelled()) throw Error(Code::Aborted, "aborted");
      if (ret == AVERROR_INVALIDDATA) { job_.log(AV_LOG_WARNING, "[muxen] skipped damaged data"); return true; }
      check(job_, ret, Code::InvalidInput, "reading the input");
    }
    AVPacket* pkt = pkt_.get();
    AVStream* st = fmt->streams[pkt->stream_index];
    if (st == vst && vdec && !videoDone) {
      // The trim filter drops what is before the cut; the half second before
      // it decodes whole (timestamps may jitter around it).
      if (seg.start && *seg.start > 0) skipNonRefBefore(vdec->get(), pkt, vst, cut - 0.5);
      decodeInto(*vdec, pkt, vg, true);
    } else if (st == ast && adec && !audioDone) {
      decodeInto(*adec, pkt, ag, false);
    } else if ((st == vst && video_.copy && !videoDone) || (st == ast && audio_.copy && !audioDone)) {
      bool isV = st == vst;
      double t = toSeconds(pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts, st->time_base);
      if (stop && std::isfinite(t) && t >= *stop) {
        (isV ? videoDone : audioDone) = true;
      } else if (isV && !copyVideoStarted && !(pkt->flags & AV_PKT_FLAG_KEY)) {
        // A copied video must start on a keyframe.
      } else {
        if (isV) { copyVideoStarted = true; video_.frames++; }
        int64_t shift = av_rescale_q(secondsToAv(cut), AV_TIME_BASE_Q, st->time_base);
        if (pkt->pts != AV_NOPTS_VALUE) pkt->pts -= shift;
        if (pkt->dts != AV_NOPTS_VALUE) pkt->dts -= shift;
        double end = toSeconds((pkt->pts != AV_NOPTS_VALUE ? pkt->pts : 0) + pkt->duration, st->time_base);
        if (std::isfinite(end)) segmentEndUs_ = std::max(segmentEndUs_, secondsToAv(end) + offsetUs);
        write(pkt, isV ? video_.st : audio_.st, st->time_base);
      }
    } else if (index == 0) {
      for (size_t i = 0; i < subtitleCopies_.size(); i++) {
        if (subtitleCopies_[i].first == pkt->stream_index) {
          double t = toSeconds(pkt->pts, st->time_base);
          if (stop && std::isfinite(t) && t >= *stop) continue;  // past the end of the trim
          int64_t shift = av_rescale_q(secondsToAv(cut), AV_TIME_BASE_Q, st->time_base);
          if (pkt->pts != AV_NOPTS_VALUE) pkt->pts -= shift;
          if (pkt->dts != AV_NOPTS_VALUE) pkt->dts -= shift;
          if (pkt->pts == AV_NOPTS_VALUE || pkt->pts >= 0) write(pkt, subtitleCopies_[i].second, st->time_base);
        }
      }
      for (auto& c : subtitleConversions_)
        if (c.input == pkt->stream_index) convertSubtitle(c, pkt, cut, stop);
    }
    av_packet_unref(pkt);
  }
  return true;
}

// Flushes the segment's decoders and graphs (the encoders stay open). True while there's more.
bool Engine::flushSegment() {
  SegmentRun& S = *join_->seg;
  FFB_SEGMENT_STATE(S);
  if (index + 1 == opt_.segments.size()) meter_->stage("graph");
  if (S.flushStage == 0) {
    S.flushStage = 1;
    if (vdec && !vg.eof) {
      decodeInto(*vdec, nullptr, vg, true);
      JobScope scope(job_);
      (void)av_buffersrc_add_frame(vg.src, nullptr);
      pullVideo(true);
    }
  }
  if (S.flushStage == 1) {
    // The external encoder took frames one batch at a time: the rest.
    if (vdec && !vg.eof && video_.external) {
      pullVideo(true);
      if (!vg.eof && backlog()) return true;
    }
    S.flushStage = 2;
  }
  if (adec && !ag.eof) {
    decodeInto(*adec, nullptr, ag, false);
    JobScope scope(job_);
    (void)av_buffersrc_add_frame(ag.src, nullptr);
    pullAudio();
  }
  if (vdec) noteDecoder(index, *vdec);
  if (adec) noteDecoder(index, *adec);
  return false;
}

#undef FFB_SEGMENT_STATE


// -- the external video encoder ------------------------------------------------------
//
// The caller (WebCodecs in a browser) encodes the video: the encoder context
// is set up as for an FFmpeg encoder, for the stream's parameters and the
// graphs' target, but never opened. Frames queue in externalFrames_ until
// the caller takes them; its packets are muxed in write() like any others.

namespace {
const char* webPrimaries(int p) {
  switch (p) {
    case AVCOL_PRI_BT709: return "bt709";
    case AVCOL_PRI_BT470BG: return "bt470bg";
    case AVCOL_PRI_SMPTE170M: return "smpte170m";
    case AVCOL_PRI_BT2020: return "bt2020";
    case AVCOL_PRI_SMPTE432: return "smpte432";
    default: return nullptr;
  }
}
const char* webTransfer(int t) {
  switch (t) {
    case AVCOL_TRC_BT709: return "bt709";
    case AVCOL_TRC_SMPTE170M: return "smpte170m";
    case AVCOL_TRC_IEC61966_2_1: return "iec61966-2-1";
    case AVCOL_TRC_LINEAR: return "linear";
    case AVCOL_TRC_SMPTE2084: return "pq";
    case AVCOL_TRC_ARIB_STD_B67: return "hlg";
    default: return nullptr;
  }
}
const char* webMatrix(int m) {
  switch (m) {
    case AVCOL_SPC_RGB: return "rgb";
    case AVCOL_SPC_BT709: return "bt709";
    case AVCOL_SPC_BT470BG: return "bt470bg";
    case AVCOL_SPC_SMPTE170M: return "smpte170m";
    case AVCOL_SPC_BT2020_NCL: return "bt2020-ncl";
    default: return nullptr;
  }
}
}  // namespace

void Engine::openExternalVideo(const SourceVideo& src) {
  VideoOpts& v = opt_.video;
  int sw = src.width, sh = src.height;
  if (sw <= 0 || sh <= 0) throw Error(Code::InvalidInput, "the video has no size");
  AVRational srcRate = src.frameRate;
  double fps = v.fps.value_or(srcRate.num > 0 && srcRate.den > 0 ? av_q2d(srcRate) : 30.0);
  if (v.maxFps && fps > *v.maxFps) fps = *v.maxFps;
  if (fps <= 0 || fps > 1000) fps = 30;
  video_.cfr = v.fps.has_value() || (v.maxFps && av_q2d(srcRate) > *v.maxFps);
  video_.frameRate = av_d2q(fps, 1001000);
  auto [w, h] = targetSize(sw, sh, v, true);
  if (opt_.limits.maxWidth && w > *opt_.limits.maxWidth) throw Error(Code::Limit, "the output is wider than limits.maxWidth");
  if (opt_.limits.maxHeight && h > *opt_.limits.maxHeight) throw Error(Code::Limit, "the output is taller than limits.maxHeight");

  CodecPtr c(avcodec_alloc_context3(nullptr));
  if (!c) throw Error(Code::Internal, "out of memory");
  c->codec_type = AVMEDIA_TYPE_VIDEO;
  c->codec_id = AV_CODEC_ID_H264;
  c->width = w;
  c->height = h;
  c->pix_fmt = AV_PIX_FMT_YUV420P;
  c->sample_aspect_ratio = {1, 1};
  c->framerate = video_.frameRate;
  c->time_base = video_.cfr ? av_inv_q(video_.frameRate) : AVRational{1, 90000};
  // As for an FFmpeg encoder: the source's colour, SDR BT.709 from HDR, BT.709 from RGB.
  c->color_range = src.range == AVCOL_RANGE_UNSPECIFIED ? AVCOL_RANGE_MPEG : src.range;
  c->color_primaries = src.primaries;
  c->color_trc = src.trc;
  c->colorspace = src.space;
  const bool srcHdr = src.trc == AVCOL_TRC_SMPTE2084 || src.trc == AVCOL_TRC_ARIB_STD_B67;
  if (srcHdr) {
    c->color_trc = AVCOL_TRC_BT709;
    c->color_primaries = AVCOL_PRI_BT709;
    c->colorspace = AVCOL_SPC_BT709;
    c->color_range = AVCOL_RANGE_MPEG;
  }
  const AVPixFmtDescriptor* sdesc = av_pix_fmt_desc_get(src.format);
  bool srcRgb = src.space == AVCOL_SPC_RGB || (sdesc && (sdesc->flags & (AV_PIX_FMT_FLAG_RGB | AV_PIX_FMT_FLAG_PAL)));
  if (srcRgb) {
    c->colorspace = AVCOL_SPC_BT709;
    c->color_range = AVCOL_RANGE_MPEG;
  }
  video_.toneMap = srcHdr;
  // Browsers' encoders write the colour they're told: the stream is always
  // tagged. Untagged pictures are BT.709 in HD and BT.601 below, as players
  // take them; the graph converts them to it (FFmpeg reads untagged as BT.601),
  // so they look as they did.
  bool hd = w >= 1280 || h >= 720;
  if (c->colorspace == AVCOL_SPC_UNSPECIFIED) c->colorspace = hd ? AVCOL_SPC_BT709 : AVCOL_SPC_SMPTE170M;
  if (c->color_primaries == AVCOL_PRI_UNSPECIFIED) c->color_primaries = hd ? AVCOL_PRI_BT709 : AVCOL_PRI_SMPTE170M;
  if (c->color_trc == AVCOL_TRC_UNSPECIFIED) c->color_trc = hd ? AVCOL_TRC_BT709 : AVCOL_TRC_SMPTE170M;
  video_.sinkColorspace = c->colorspace;
  video_.sinkRange = c->color_range;

  double pixelsPerSecond = static_cast<double>(w) * h * std::max(1.0, fps);
  int q = std::clamp(v.quality.value_or(70), 0, 100);
  externalBitrate_ = v.bitrate.value_or(static_cast<int64_t>(pixelsPerSecond * 0.01 * std::pow(2.0, q / 20.0)));
  if (v.maxBitrate) externalBitrate_ = std::min(externalBitrate_, *v.maxBitrate);
  c->bit_rate = externalBitrate_;
  if (v.crf) job_.log(AV_LOG_VERBOSE, "[muxen] crf doesn't apply to the external encoder: quality sets its bitrate");

  video_.external = true;
  video_.gop = std::max(1, static_cast<int>(std::lround(fps * v.keyframeInterval)));
  video_.width = w;
  video_.height = h;
  video_.pixFmt = AV_PIX_FMT_YUV420P;
  video_.st = newStream();
  check(job_, avcodec_parameters_from_context(video_.st->codecpar, c.get()), Code::Internal, "video parameters");
  video_.st->time_base = c->time_base;
  video_.st->avg_frame_rate = video_.frameRate;
  video_.enc = std::move(c);
}

std::string Engine::externalConfig() const {
  const AVCodecContext* c = video_.enc.get();
  json colour = json::object();
  if (auto p = webPrimaries(c->color_primaries)) colour["primaries"] = p;
  if (auto t = webTransfer(c->color_trc)) colour["transfer"] = t;
  if (auto m = webMatrix(c->colorspace)) colour["matrix"] = m;
  colour["fullRange"] = c->color_range == AVCOL_RANGE_JPEG;
  json j = {{"codec", "h264"},
            {"width", video_.width},
            {"height", video_.height},
            {"frameRate", av_q2d(video_.frameRate)},
            {"bitrate", externalBitrate_},
            {"keyframeInterval", opt_.video.keyframeInterval},
            {"gop", video_.gop},
            {"profile", opt_.video.profile},
            {"preset", opt_.video.preset},
            {"hardware", opt_.video.hardware},
            {"colour", colour}};
  return j.dump();
}

std::optional<EncoderFrame> Engine::nextExternal() {
  while (externalFrames_.empty() && advance()) {}
  if (externalFrames_.empty()) return std::nullopt;
  FramePtr f = std::move(externalFrames_.front());
  externalFrames_.pop_front();
  if (f->format != AV_PIX_FMT_YUV420P) throw Error(Code::Internal, "a frame for the external encoder isn't yuv420p");
  AVRational tb = video_.enc->time_base;
  int64_t dur = f->duration > 0 ? f->duration : std::max<int64_t>(1, av_rescale_q(1, av_inv_q(video_.frameRate), tb));
  EncoderFrame out;
  out.timestamp = av_rescale_q(f->pts, tb, AVRational{1, 1000000});
  out.duration = av_rescale_q(dur, tb, AVRational{1, 1000000});
  externalTimes_[out.timestamp] = {f->pts, dur};
  if (externalTimes_.size() > 4096) externalTimes_.erase(externalTimes_.begin());  // frames the encoder dropped
  out.keyframe = externalSinceKey_ < 0 || externalSinceKey_ + 1 >= video_.gop;
  externalSinceKey_ = out.keyframe ? 0 : externalSinceKey_ + 1;
  out.width = f->width;
  out.height = f->height;
  int size = av_image_get_buffer_size(AV_PIX_FMT_YUV420P, f->width, f->height, 1);
  if (size < 0) throw Error(Code::Internal, "a frame for the external encoder has no size");
  out.data.resize(size);
  check(job_, av_image_copy_to_buffer(out.data.data(), size, f->data, f->linesize, AV_PIX_FMT_YUV420P, f->width, f->height, 1),
        Code::Internal, "copying a frame");
  return out;
}

void Engine::externalPacket(const uint8_t* data, size_t size, int64_t timestamp, bool keyframe, const uint8_t* config, size_t configSize) {
  JobScope scope(job_);
  if (!video_.external) throw Error(Code::Internal, "no external encoder");
  auto it = externalTimes_.find(timestamp);
  if (it == externalTimes_.end())
    throw Error(Code::Internal, "the external encoder returned a frame it wasn't given (" + std::to_string(timestamp) + " µs)");
  ExternalTime t = it->second;
  externalTimes_.erase(it);
  AVCodecParameters* par = video_.st->codecpar;
  if (config && configSize > 0 && par->extradata_size == 0) {
    if (configSize > (1u << 20)) throw Error(Code::Internal, "the external encoder's configuration is too large");
    par->extradata = static_cast<uint8_t*>(av_mallocz(configSize + AV_INPUT_BUFFER_PADDING_SIZE));
    if (!par->extradata) throw Error(Code::Internal, "out of memory");
    std::memcpy(par->extradata, config, configSize);
    par->extradata_size = static_cast<int>(configSize);
  }
  if (par->extradata_size == 0) throw Error(Code::Internal, "the external encoder gave no avcC with its first frame");
  if (size == 0 || size > static_cast<size_t>(INT32_MAX - AV_INPUT_BUFFER_PADDING_SIZE)) throw Error(Code::Internal, "an empty or oversized packet");
  PacketPtr pkt = makePacket();
  check(job_, av_new_packet(pkt.get(), static_cast<int>(size)), Code::Internal, "a packet");
  std::memcpy(pkt->data, data, size);
  pkt->pts = pkt->dts = t.pts;
  pkt->duration = t.duration;
  if (keyframe) pkt->flags |= AV_PKT_FLAG_KEY;
  if (externalDepth_ >= 0) return externalWrite(std::move(pkt));
  externalHeld_.push_back(std::move(pkt));
  if (externalHeld_.size() >= kExternalWindow) externalDrain();
}

void Engine::externalDrain() {
  if (externalDepth_ >= 0 || !video_.external) return;
  // K: how far a packet's place in decode order is past its place in
  // presentation order, at most (0 without B-frames).
  std::vector<int64_t> sorted;
  for (auto& p : externalHeld_) sorted.push_back(p->pts);
  std::sort(sorted.begin(), sorted.end());
  int depth = 0;
  for (size_t i = 0; i < externalHeld_.size(); i++) {
    auto rank = std::lower_bound(sorted.begin(), sorted.end(), externalHeld_[i]->pts) - sorted.begin();
    depth = std::max(depth, static_cast<int>(static_cast<int64_t>(i) - rank));
  }
  // Seen reordering at all: allow for more later (a B-pyramid that deepens).
  // A larger K is always safe: earlier decode times, still in order.
  if (depth > 0) depth = std::max(depth, 4);
  externalDepth_ = depth;
  if (depth > 0) job_.log(AV_LOG_VERBOSE, "[muxen] the external encoder reorders frames (depth " + std::to_string(depth) + ")");
  if (!externalHeld_.empty()) externalFirstPts_ = sorted.front();
  std::vector<PacketPtr> held = std::move(externalHeld_);
  externalHeld_.clear();
  for (auto& p : held) externalWrite(std::move(p));
}

void Engine::externalWrite(PacketPtr pkt) {
  if (externalDepth_ > 0) {
    externalPts_.insert(pkt->pts);
    int64_t i = externalCount_++;
    if (i < externalDepth_) {
      // Before the first frame shown, one frame duration apart.
      pkt->dts = externalFirstPts_ - (externalDepth_ - i) * std::max<int64_t>(1, pkt->duration);
    } else {
      pkt->dts = *externalPts_.begin();
      externalPts_.erase(externalPts_.begin());
    }
  }
  if (externalSeen_.size() < 48) externalSeen_.push_back(pkt->pts);
  if (pkt->dts <= externalLastDts_ || pkt->dts > pkt->pts) {
    std::string seen;
    for (int64_t p : externalSeen_) seen += (seen.empty() ? "" : " ") + std::to_string(p);
    throw Error(Code::Unsupported, "the external encoder reorders frames further than its first " +
                                       std::to_string(kExternalWindow) + " showed (B-frames; depth " + std::to_string(externalDepth_) +
                                       ", presentation times in decode order: " + seen + ")");
  }
  externalLastDts_ = pkt->dts;
  write(pkt.get(), video_.st, video_.enc->time_base);
}

// -- the whole job -----------------------------------------------------------------

void Engine::startJoin() {
  join_ = std::make_unique<JoinRun>();
  // Open every input first: fail fast on a bad one, and know the total length.
  auto& files = join_->files;
  for (const auto& in : inputs_) files.push_back(std::make_unique<InputFile>(job_, in, true));
  for (size_t i = 0; i < files.size(); i++) {
    double d = files[i]->duration();
    const Segment& s = opt_.segments[i];
    if (s.start && d > 0 && *s.start >= d)
      throw Error(Code::InvalidArgument, "start (" + fmtDouble(*s.start) + " s) is past the end" +
                                             (files.size() > 1 ? " of input " + std::to_string(i + 1) : std::string()) + " (" + fmtDouble(d) + " s)");
    double len = s.end ? *s.end - s.start.value_or(0) : d - s.start.value_or(0);
    if (s.end && d > 0) len = std::min(*s.end, d) - s.start.value_or(0);
    totalDuration_ += std::max(0.0, len);
  }
  if (opt_.limits.maxDuration && totalDuration_ > *opt_.limits.maxDuration + 0.5)
    throw Error(Code::Limit, "the input is longer than limits.maxDuration (" + fmtDouble(totalDuration_) + " s)");

  out_ = std::make_unique<OutputFile>(job_, output_, opt_.format.empty() ? "mp4" : opt_.format);
  // In memory or to a sink, a write past the limit is refused, so the output
  // never holds more; a file is checked after each packet.
  if (opt_.limits.maxOutputBytes) out_->setMaxBytes(*opt_.limits.maxOutputBytes);
  const AVOutputFormat* of = out_->fmt->oformat;
  bool multi = files.size() > 1;

  // Streams of the first input decide what the output has.
  InputFile& first = *files[0];
  int vIdx = opt_.video.enabled && of->video_codec != AV_CODEC_ID_NONE ? first.bestStream(AVMEDIA_TYPE_VIDEO, opt_.video.stream) : -1;
  int aIdx = opt_.audio.enabled && of->audio_codec != AV_CODEC_ID_NONE ? first.bestStream(AVMEDIA_TYPE_AUDIO, opt_.audio.stream) : -1;
  // An image or GIF muxer has no audio_codec; an audio-only container no video.
  if (std::string(of->name) == "image2" || std::string(of->name) == "image2pipe") aIdx = -1;
  // Audio containers that can carry a picture or a video track (M4A, MP3,
  // FLAC, Ogg, WAV…): video only when asked for. (A cover is still kept.)
  bool audioContainer = defaultsFor(of->name).video.empty() && !defaultsFor(of->name).audio.empty();
  // A cover picture (album art) is not a video: it's copied as the output's
  // cover where the container has one (MP4/MOV/M4A, MP3, FLAC), else dropped.
  int coverIdx = -1;
  bool coverOnly = false;
  if (vIdx >= 0 && (first.fmt->streams[vIdx]->disposition & AV_DISPOSITION_ATTACHED_PIC)) {
    const std::string& vc = opt_.video.codec;
    if (!vc.empty() && vc != "copy" && !multi)
      throw Error(Code::NoStream, "the input has no video, only a cover picture (use thumbnail() to get it)");
    std::string n = of->name;
    if (!multi && (isMovFamily(of) || n == "mp3" || n == "flac")) coverIdx = vIdx;
    vIdx = -1;
    coverOnly = true;
  }
  bool wantVideo = !audioContainer || opt_.video.explicitlyRequested;
  if (!wantVideo) vIdx = -1;
  if (opt_.video.stream >= 0 && vIdx < 0 && !coverOnly) throw Error(Code::NoStream, "stream " + std::to_string(opt_.video.stream) + " is not a video stream");
  if (opt_.audio.stream >= 0 && aIdx < 0) throw Error(Code::NoStream, "stream " + std::to_string(opt_.audio.stream) + " is not an audio stream");
  // Joining: the encoders are set up from the first input that has each kind
  // (an audio-only input may come first; inputs without it get black/silence).
  size_t vFile = 0, aFile = 0;
  if (multi && vIdx < 0 && wantVideo && opt_.video.enabled && of->video_codec != AV_CODEC_ID_NONE && std::string(of->name) != "image2") {
    for (size_t k = 1; k < files.size() && vIdx < 0; k++) {
      int idx = files[k]->bestStream(AVMEDIA_TYPE_VIDEO);
      if (idx >= 0 && !(files[k]->fmt->streams[idx]->disposition & AV_DISPOSITION_ATTACHED_PIC)) { vIdx = idx; vFile = k; }
    }
  }
  if (multi && aIdx < 0 && opt_.audio.enabled && of->audio_codec != AV_CODEC_ID_NONE && std::string(of->name).rfind("image2", 0) != 0) {
    for (size_t k = 1; k < files.size() && aIdx < 0; k++) {
      int idx = files[k]->bestStream(AVMEDIA_TYPE_AUDIO);
      if (idx >= 0) { aIdx = idx; aFile = k; }
    }
  }
  if (opt_.video.explicitlyRequested && opt_.video.enabled && vIdx < 0 && !coverOnly && of->video_codec != AV_CODEC_ID_NONE)
    throw Error(Code::NoStream, multi ? "none of the inputs has video" : "the input has no video");
  if (vIdx < 0 && aIdx < 0 && coverIdx < 0) throw Error(Code::NoStream, "nothing to write: the input has no video or audio this format can hold");

  if (vIdx >= 0) {
    AVStream* st = files[vFile]->fmt->streams[vIdx];
    int64_t px = static_cast<int64_t>(st->codecpar->width) * st->codecpar->height;
    if (opt_.limits.maxPixels && px > *opt_.limits.maxPixels) throw Error(Code::Limit, "the video has more pixels than limits.maxPixels");
    planVideo(*files[vFile], vIdx, opt_.segments[vFile], multi);
  }
  if (aIdx >= 0) planAudio(*files[aFile], aIdx, opt_.segments[aFile], multi);
  AVStream* coverOut = nullptr;
  if (coverIdx >= 0 && first.fmt->streams[coverIdx]->attached_pic.size > 0) {
    AVStream* ist = first.fmt->streams[coverIdx];
    coverOut = newStream();
    check(job_, avcodec_parameters_copy(coverOut->codecpar, ist->codecpar), Code::Internal, "copy the cover");
    coverOut->codecpar->codec_tag = 0;
    coverOut->disposition = AV_DISPOSITION_ATTACHED_PIC;
    coverOut->time_base = ist->time_base;
    if (opt_.metadataMode != "strip") av_dict_copy(&coverOut->metadata, ist->metadata, 0);
  }
  if (opt_.subtitles && !multi) {
    for (unsigned i = 0; i < first.fmt->nb_streams; i++) {
      AVStream* st = first.fmt->streams[i];
      if (st->codecpar->codec_type != AVMEDIA_TYPE_SUBTITLE) continue;
      if (!muxerTakes(of, st->codecpar->codec_id)) {
        // Text the container can't hold as is: convert it to its own text format.
        const AVCodecDescriptor* d = avcodec_descriptor_get(st->codecpar->codec_id);
        if (!opt_.subtitlesConvert || !d || !(d->props & AV_CODEC_PROP_TEXT_SUB)) continue;
        std::string n = of->name;
        AVCodecID target = isMovFamily(of) ? AV_CODEC_ID_MOV_TEXT : n == "webm" ? AV_CODEC_ID_WEBVTT
                           : n == "matroska" ? AV_CODEC_ID_SUBRIP : of->subtitle_codec;
        const AVCodec* ec = target != AV_CODEC_ID_NONE ? avcodec_find_encoder(target) : nullptr;
        if (!ec || !muxerTakes(of, target)) continue;
        SubtitleConversion conv{static_cast<int>(i), nullptr, openDecoder(job_, st), CodecPtr(avcodec_alloc_context3(ec))};
        conv.enc->time_base = AV_TIME_BASE_Q;
        if (conv.dec->subtitle_header_size > 0) {
          conv.enc->subtitle_header = static_cast<uint8_t*>(av_mallocz(conv.dec->subtitle_header_size + 1));
          if (!conv.enc->subtitle_header) throw Error(Code::Internal, "out of memory");
          std::memcpy(conv.enc->subtitle_header, conv.dec->subtitle_header, conv.dec->subtitle_header_size);
          conv.enc->subtitle_header_size = conv.dec->subtitle_header_size;
        }
        {
          JobScope scope(job_);
          if (avcodec_open2(conv.enc.get(), ec, nullptr) < 0) continue;
        }
        conv.st = newStream();
        check(job_, avcodec_parameters_from_context(conv.st->codecpar, conv.enc.get()), Code::Internal, "subtitle parameters");
        conv.st->time_base = {1, 1000};
        av_dict_copy(&conv.st->metadata, st->metadata, 0);
        conv.st->disposition = st->disposition;
        subtitleConversions_.push_back(std::move(conv));
        continue;
      }
      AVStream* ost = newStream();
      check(job_, avcodec_parameters_copy(ost->codecpar, st->codecpar), Code::Internal, "copy subtitle parameters");
      ost->codecpar->codec_tag = 0;
      ost->time_base = st->time_base;
      av_dict_copy(&ost->metadata, st->metadata, 0);
      subtitleCopies_.push_back({static_cast<int>(i), ost});
    }
  }

  // Metadata.
  if (opt_.metadataMode != "strip") av_dict_copy(&out_->fmt->metadata, first.fmt->metadata, 0);
  for (auto& [k, val] : opt_.metadata.items())
    av_dict_set(&out_->fmt->metadata, k.c_str(), val.is_null() ? nullptr : (val.is_string() ? val.get<std::string>() : val.dump()).c_str(), 0);
  av_dict_set(&out_->fmt->metadata, "encoder", nullptr, 0);
  if (vIdx >= 0 && opt_.metadataMode != "strip") {
    if (auto* l = av_dict_get(files[vFile]->fmt->streams[vIdx]->metadata, "language", nullptr, 0)) av_dict_set(&video_.st->metadata, "language", l->value, 0);
  }
  if (aIdx >= 0 && opt_.metadataMode != "strip") {
    if (auto* l = av_dict_get(files[aFile]->fmt->streams[aIdx]->metadata, "language", nullptr, 0)) av_dict_set(&audio_.st->metadata, "language", l->value, 0);
  }

  // Chapters (with "keep"): of a single input, shifted and clipped like its trim.
  if (opt_.metadataMode != "strip" && !multi && first.fmt->nb_chapters > 0) {
    double base = first.fmt->start_time != AV_NOPTS_VALUE ? static_cast<double>(first.fmt->start_time) / AV_TIME_BASE : 0;
    const Segment& seg = opt_.segments[0];
    double from = seg.start.value_or(0), to = seg.end.value_or(INFINITY);
    for (unsigned i = 0; i < first.fmt->nb_chapters; i++) {
      const AVChapter* c = first.fmt->chapters[i];
      double s = toSeconds(c->start, c->time_base) - base, e = toSeconds(c->end, c->time_base) - base;
      s = std::max(s, from);
      e = std::min(e, to);
      if (!std::isfinite(s) || !(e > s)) continue;
      auto* ch = static_cast<AVChapter*>(av_mallocz(sizeof(AVChapter)));
      if (!ch) throw Error(Code::Internal, "out of memory");
      ch->id = c->id;
      ch->time_base = {1, 1000};
      ch->start = std::llround((s - from) * 1000);
      ch->end = std::isfinite(e) ? std::llround((e - from) * 1000) : ch->start;
      av_dict_copy(&ch->metadata, c->metadata, 0);
      if (av_dynarray_add_nofree(&out_->fmt->chapters, reinterpret_cast<int*>(&out_->fmt->nb_chapters), ch) < 0) {
        av_dict_free(&ch->metadata);
        av_free(ch);
        throw Error(Code::Internal, "out of memory");
      }
    }
  }

  AVDictionary* muxOpts = nullptr;
  if (!opt_.faststart) av_dict_set(&muxOpts, "movflags", "", 0);
  meter_ = std::make_unique<ProgressMeter>(job_, totalDuration_);
  if (video_.external ||
      (video_.enc && !video_.copy && !coverOut && video_.st->codecpar->extradata_size == 0 &&
       (out_->fmt->oformat->flags & AVFMT_GLOBALHEADER) && !isMovFamily(out_->fmt->oformat) &&
       (video_.st->codecpar->codec_id == AV_CODEC_ID_H264 || video_.st->codecpar->codec_id == AV_CODEC_ID_HEVC)))
    headerHeld_ = true;  // external: the avcC comes with the first packet  // MP4/MOV take the avcC from the first packet themselves (delay_moov / moov-last)
  else
    out_->writeHeader(&muxOpts);
  av_dict_free(&muxOpts);
  if (coverOut) {
    // The picture goes first: MP3 and FLAC hold the audio back until they have it.
    PacketPtr pic = makePacket();
    check(job_, av_packet_ref(pic.get(), &first.fmt->streams[coverIdx]->attached_pic), Code::Internal, "the cover");
    pic->stream_index = coverOut->index;
    pic->pts = pic->dts = 0;
    pic->duration = 0;
    JobScope scope(job_);
    check(job_, av_write_frame(out_->fmt, pic.get()), Code::Io, "writing the cover");
  }

  join_->multi = multi;
}

// The inputs one after another: a segment's packets, its flush, then what follows it.
bool Engine::stepJoin() {
  JoinRun& J = *join_;
  auto& files = J.files;
  size_t i = J.index;
  if (!J.seg) {
    if (i >= files.size()) return false;
    InputFile& in = *files[i];
    int vi = video_.st ? in.bestStream(AVMEDIA_TYPE_VIDEO, i == 0 ? opt_.video.stream : -1) : -1;
    if (vi >= 0 && (in.fmt->streams[vi]->disposition & AV_DISPOSITION_ATTACHED_PIC)) vi = -1;  // a cover is no video
    int ai = audio_.st ? in.bestStream(AVMEDIA_TYPE_AUDIO, i == 0 ? opt_.audio.stream : -1) : -1;
    segmentEndUs_ = offsetUs_;
    beginSegment(i, in, vi, ai, opt_.segments[i]);
    return true;
  }
  if (!J.seg->read) {
    if (!stepSegment()) J.seg->read = true;
    return true;
  }
  if (flushSegment()) return true;
  J.seg.reset();
  // A joined input with no video: black, as long as its audio.
  if (J.multi && segmentEndUs_ > offsetUs_) padVideoTo(segmentEndUs_);
  if (audio_.enc && segmentEndUs_ > offsetUs_) {
    // Keep the audio as long as the video: silence where this input had none
    // (or less than its video).
    padAudioTo(av_rescale_q(segmentEndUs_, AV_TIME_BASE_Q, audio_.enc->time_base));
  }
  offsetUs_ = std::max(segmentEndUs_, offsetUs_);
  files[i].reset();  // release the input as soon as it's done
  J.index++;
  return true;
}

// Flushes the encoders, closes the output and describes it.
Result Engine::finish(int64_t t0) {
  const AVOutputFormat* of = out_->fmt->oformat;
  meter_->stage("encode");
  if (video_.enc) encodeVideo(nullptr);
  if (audio_.enc) {
    sendAudio(true);
    encodeAudio(nullptr);
  }
  if (headerHeld_) {
    std::lock_guard<std::mutex> lock(writeMutex_);
    startHeldOutput();  // no video packet came: the muxer says what it thinks of that
  }
  meter_->stage("mux");
  out_->writeTrailer();
  checkOutputLimit();
  meter_->update(lastTime_, video_.frames, out_->bytesWritten(), true);

  double elapsed = (av_gettime_relative() - t0) / 1e6;
  json r = json::object();
  r["format"] = of->name;
  r["duration"] = lastTime_;
  r["size"] = out_->bytesWritten();
  if (video_.st) {
    json v = json::object();
    v["codec"] = avcodec_get_name(video_.st->codecpar->codec_id);
    v["encoder"] = video_.copy ? json(nullptr) : video_.external ? json(externalName_) : json(video_.enc->codec->name);
    v["copied"] = video_.copy;
    v["hardware"] = video_.hardware;
    v["width"] = video_.st->codecpar->width;
    v["height"] = video_.st->codecpar->height;
    // What the stream holds: hardware encoders take semi-planar frames (NV12,
    // P010) and code them exactly as their planar equivalents.
    auto coded = [](int f) {
      switch (f) {
        case AV_PIX_FMT_NV12: return static_cast<int>(AV_PIX_FMT_YUV420P);
        case AV_PIX_FMT_P010LE: return static_cast<int>(AV_PIX_FMT_YUV420P10LE);
        case AV_PIX_FMT_NV16: return static_cast<int>(AV_PIX_FMT_YUV422P);
        case AV_PIX_FMT_NV24: return static_cast<int>(AV_PIX_FMT_YUV444P);
        default: return f;
      }
    };
    v["pixelFormat"] = video_.copy ? json(pixFmtName(video_.st->codecpar->format)) : json(pixFmtName(coded(video_.pixFmt)));
    v["frameRate"] = video_.frameRate.num > 0 ? json(av_q2d(video_.frameRate)) : json(nullptr);
    v["frames"] = video_.frames;
    r["video"] = v;
  } else {
    r["video"] = nullptr;
  }
  if (audio_.st) {
    json a = json::object();
    a["codec"] = avcodec_get_name(audio_.st->codecpar->codec_id);
    a["encoder"] = audio_.copy ? json(nullptr) : json(audio_.enc->codec->name);
    a["copied"] = audio_.copy;
    // Opus plays back at 48 kHz whatever rate it was coded at.
    a["sampleRate"] = audio_.st->codecpar->codec_id == AV_CODEC_ID_OPUS ? 48000 : audio_.st->codecpar->sample_rate;
    a["channels"] = audio_.st->codecpar->ch_layout.nb_channels;
    a["bitRate"] = audio_.st->codecpar->bit_rate > 0 ? json(audio_.st->codecpar->bit_rate) : json(nullptr);
    r["audio"] = a;
  } else {
    r["audio"] = nullptr;
  }
  r["decoders"] = decoders_;
  r["elapsed"] = elapsed;
  r["speed"] = elapsed > 0 ? lastTime_ / elapsed : 0;
  Result res;
  if (out_->inMemory()) res.bytes = out_->take();
  res.json = dumpJson(r);
  return res;
}

// -- auxiliary files -----------------------------------------------------------------
//
// Files a graph's filters open by name (lut3d's .cube, a curves preset): the
// bytes come in as inputs like media (a path, bytes, a Blob…), are written to a
// directory of the job's own and named in the graph as {name}. On the web
// that directory is in the module's memory file system.

int auxInterrupt(void* j) { return static_cast<Job*>(j)->cancelled() ? 1 : 0; }

std::vector<uint8_t> readWhole(Job& job, const Input& in, const std::string& name) {
  constexpr size_t kMax = size_t(256) << 20;
  auto tooBig = [&] { return Error(Code::Limit, "the file '" + name + "' is larger than 256 MB"); };
  std::vector<uint8_t> out;
  std::vector<uint8_t> buf(1 << 16);
  if (in.source) {
    if (in.source->seekable()) in.source->seek(0, SEEK_SET);
    while (true) {
      job.throwIfCancelled();
      int n = in.source->read(buf.data(), static_cast<int>(buf.size()));
      if (n < 0) throw Error(Code::Io, "reading the file '" + name + "' failed");
      if (n == 0) break;
      out.insert(out.end(), buf.data(), buf.data() + n);
      if (out.size() > kMax) throw tooBig();
    }
    return out;
  }
  AVIOInterruptCB cb{auxInterrupt, &job};
  AVDictionary* opts = nullptr;
  av_dict_set(&opts, "protocol_whitelist", "file,http,https,tcp,tls,crypto,data", 0);
  AVIOContext* pb = nullptr;
  JobScope scope(job);
  int ret = avio_open2(&pb, in.url.c_str(), AVIO_FLAG_READ, &cb, &opts);
  av_dict_free(&opts);
  check(job, ret, Code::Io, "opening the file '" + name + "'");
  struct Close { AVIOContext** p; ~Close() { avio_closep(p); } } close{&pb};
  while (true) {
    int n = avio_read(pb, buf.data(), static_cast<int>(buf.size()));
    if (n == AVERROR_EOF || n == 0) break;
    check(job, n, Code::Io, "reading the file '" + name + "'");
    out.insert(out.end(), buf.data(), buf.data() + n);
    if (out.size() > kMax) throw tooBig();
  }
  return out;
}

/// A path as a value inside a filter's options inside a graph: escaped once
/// for the option parser and once more for the graph's.
std::string graphEscape(const std::string& s) {
  std::string o;
  for (char c : s) {
    if (c == '\\' || c == '\'' || c == ':') o += "\\\\\\";
    else if (c == ',' || c == ';' || c == '[' || c == ']') o += '\\';
    o += c;
  }
  return o;
}

/// Where a job may write its files: $TMPDIR (Node.js, iOS apps, the web's
/// memory file system), else on Android the app's own cache directory.
std::filesystem::path tempRoot() {
  std::error_code ec;
  const char* env = std::getenv("TMPDIR");
  if (env && *env) return env;
#ifdef __ANDROID__
  // No TMPDIR in an app process; its package name is its command line.
  if (FILE* f = std::fopen("/proc/self/cmdline", "rb")) {
    char name[256] = {0};
    size_t n = std::fread(name, 1, sizeof name - 1, f);
    std::fclose(f);
    std::string pkg(name, strnlen(name, n));
    pkg = pkg.substr(0, pkg.find(':'));  // "com.app:service"
    if (!pkg.empty()) {
      for (std::string d : {"/data/user/" + std::to_string(getuid() / 100000) + "/" + pkg + "/cache", "/data/data/" + pkg + "/cache"})
        if (std::filesystem::is_directory(d, ec)) return d;
    }
  }
#endif
  std::filesystem::path p = std::filesystem::temp_directory_path(ec);
  return ec || p.empty() ? std::filesystem::path("/tmp") : p;
}

class AuxFiles {
 public:
  AuxFiles(Job& job, const std::vector<Input>& inputs, size_t first, const std::vector<std::string>& names) : names_(names) {
    if (names.empty()) return;
    std::error_code ec;
    std::filesystem::path tmp = tempRoot();
    char id[40];
    std::snprintf(id, sizeof id, "muxen-%08x%08x", av_get_random_seed(), av_get_random_seed());
    dir_ = tmp / id;
    if (!std::filesystem::create_directories(dir_, ec) || ec)
      throw Error(Code::Io, "can't make a directory for the graph's files in " + tmp.string() + " (set TMPDIR)");
    for (size_t i = 0; i < names.size(); i++) {
      std::vector<uint8_t> bytes = readWhole(job, inputs[first + i], names[i]);
      // The extension stays: filters choose a parser by it (.cube, .3dl, .acv).
      std::string ext;
      auto slash = names[i].rfind('/');
      auto dot = names[i].rfind('.');
      if (dot != std::string::npos && (slash == std::string::npos || dot > slash)) ext = names[i].substr(dot);
      std::filesystem::path p = dir_ / (std::to_string(i) + ext);
      FILE* f = std::fopen(p.string().c_str(), "wb");
      bool ok = f && (bytes.empty() || std::fwrite(bytes.data(), 1, bytes.size(), f) == bytes.size());
      if (f && std::fclose(f) != 0) ok = false;
      if (!ok) throw Error(Code::Io, "can't write the file '" + names[i] + "' to " + p.string());
      paths_.push_back(p.string());
    }
  }
  ~AuxFiles() {
    std::error_code ec;
    if (!dir_.empty()) std::filesystem::remove_all(dir_, ec);
  }
  AuxFiles(const AuxFiles&) = delete;

  /// `{name}` → the file's path, escaped for the graph.
  std::string substitute(std::string graph) const {
    for (size_t i = 0; i < paths_.size(); i++) {
      std::string key = "{" + names_[i] + "}", value = graphEscape(paths_[i]);
      for (size_t at = graph.find(key); at != std::string::npos; at = graph.find(key, at + value.size()))
        graph.replace(at, key.size(), value);
    }
    return graph;
  }

 private:
  std::vector<std::string> names_, paths_;
  std::filesystem::path dir_;
};

// -- a filter graph over several inputs ----------------------------------------------
//
// The inputs are demuxed and decoded on demand: whichever buffer source the
// graph last asked for (its failed requests) gets the next packet, so a
// concat reads its inputs one after another and an overlay reads them side by
// side, with little queued. Each referenced stream enters through
// buffer → [trim, shift to 0, deinterlace, tone map, rotate, square pixels];
// the graph's mapped outputs go through a second small graph that fits them
// to the encoders (size, rate, pixel/sample format), as a single input's do.

struct GStream {
  int index = -1;
  AVStream* st = nullptr;
  DecoderPtr dec;
  std::vector<AVFilterContext*> srcs;
  bool closed = false;
  int64_t frames = 0;
};

struct GIn {
  std::unique_ptr<InputFile> file;
  GraphInput o;
  double base = 0;          // the input's start time
  double length = 0;        // seconds it lasts in the output, 0 if unknown
  std::vector<std::unique_ptr<GStream>> streams;
  bool finished = false;
  double fed = 0;           // furthest output time handed to the graph
  // loop
  double offset = 0;        // where this pass starts in the output
  double passEnd = 0;       // furthest end in this pass
  bool image = false;       // a still picture
  double fps = 30;
  FramePtr still;           // its picture, repeated
  bool stillMode = false;
  int64_t stillIndex = 0;
};

bool isImageInput(const InputFile& f, const AVStream* st) {
  AVCodecID id = st->codecpar->codec_id;
  bool pic = id == AV_CODEC_ID_PNG || id == AV_CODEC_ID_MJPEG || id == AV_CODEC_ID_WEBP || id == AV_CODEC_ID_BMP || id == AV_CODEC_ID_TIFF;
  std::string n = f.fmt->iformat->name;
  return pic && (n.find("_pipe") != std::string::npos || n == "image2" || (st->disposition & AV_DISPOSITION_ATTACHED_PIC));
}

/// A filter graph over several inputs, between steps (see startGraph).
struct GraphRun {
  std::unique_ptr<AuxFiles> aux;
  std::vector<GIn> ins;
  Graph g;
  AVFilterContext* vsink = nullptr;
  AVFilterContext* asink = nullptr;
  Graph vt, at;
  AVChromaLocation tailChroma = AVCHROMA_LOC_UNSPECIFIED;
  FramePtr mainFrame, tailFrame, frame;
  bool vMainEof = true, aMainEof = true;
  bool tailClosed[2] = {false, false};
  std::function<void(bool)> drainTail, pullMain;
  std::function<void(GIn&, GStream&)> updateStreamState;
  std::function<void(GIn&, GStream&, AVFrame*)> push;
  std::function<void(GIn&)> closeInput, feed;
  std::function<bool(GIn&)> allClosed;
  std::function<void(GIn&, GStream&, AVPacket*)> decode;
  std::function<double()> estimate;
};

Engine::Engine(Job& job, const std::vector<Input>& inputs, const Output& output, Options opt, bool external)
    : job_(job), inputs_(inputs), output_(output), opt_(std::move(opt)), externalWanted_(external) {
  graphMode_ = opt_.graphMode;
}

Engine::~Engine() {
  // Inputs, decoders and graphs go before the output and the encoders, as they would at the end of a run.
  graph_.reset();
  join_.reset();
}

void Engine::start() {
  JobScope scope(job_);
  t0_ = av_gettime_relative();
  if (graphMode_) startGraph();
  else startJoin();
}

bool Engine::advance() {
  if (done_) return false;
  JobScope scope(job_);
  if (!graphMode_) {
    done_ = !stepJoin();
  } else if (looping_) {
    if (!stepGraph()) looping_ = false;
  } else {
    done_ = !stepGraphTail();
  }
  return !done_;
}

void Engine::startGraph() {
  graph_ = std::make_unique<GraphRun>();
  GraphRun& R = *graph_;
  const size_t n = opt_.graphInputs.size();
  R.aux = std::make_unique<AuxFiles>(job_, inputs_, n, opt_.files);
  AuxFiles& aux = *R.aux;
  const std::string desc = aux.substitute(opt_.graph);

  // Inputs: opened first, so a bad one fails before anything is written.
  auto& ins = R.ins;
  ins.resize(n);
  for (size_t i = 0; i < n; i++) {
    GIn& in = ins[i];
    in.o = opt_.graphInputs[i];
    in.file = std::make_unique<InputFile>(job_, inputs_[i], true);
    AVFormatContext* fmt = in.file->fmt;
    in.base = fmt->start_time != AV_NOPTS_VALUE ? static_cast<double>(fmt->start_time) / AV_TIME_BASE : 0;
    double d = in.file->duration();
    double start = in.o.start.value_or(0);
    if (in.o.start && d > 0 && *in.o.start >= d)
      throw Error(Code::InvalidArgument, "inputs[" + std::to_string(i) + "].start (" + fmtDouble(*in.o.start) + " s) is past its end (" + fmtDouble(d) + " s)");
    if (in.o.loop) in.length = *in.o.loopFor;
    else if (in.o.end) in.length = (d > 0 ? std::min(*in.o.end, d) : *in.o.end) - start;
    else in.length = d > 0 ? d - start : 0;
    for (unsigned s = 0; s < fmt->nb_streams; s++) fmt->streams[s]->discard = AVDISCARD_ALL;
  }
  if (opt_.limits.maxDuration && opt_.outDuration && *opt_.outDuration > *opt_.limits.maxDuration + 0.5)
    throw Error(Code::Limit, "duration is longer than limits.maxDuration");
  for (size_t i = 0; i < n; i++)
    if (opt_.limits.maxDuration && ins[i].o.loopFor && *ins[i].o.loopFor > *opt_.limits.maxDuration + 0.5)
      throw Error(Code::Limit, "inputs[" + std::to_string(i) + "].duration is longer than limits.maxDuration");

  out_ = std::make_unique<OutputFile>(job_, output_, opt_.format.empty() ? "mp4" : opt_.format);
  if (opt_.limits.maxOutputBytes) out_->setMaxBytes(*opt_.limits.maxOutputBytes);
  const AVOutputFormat* of = out_->fmt->oformat;
  const std::string ofName = of->name;
  bool audioContainer = defaultsFor(ofName).video.empty() && !defaultsFor(ofName).audio.empty();
  bool wantVideo = opt_.video.enabled && !opt_.mapVideo.off && of->video_codec != AV_CODEC_ID_NONE &&
                   (!audioContainer || opt_.video.explicitlyRequested);
  bool wantAudio = opt_.audio.enabled && !opt_.mapAudio.off && of->audio_codec != AV_CODEC_ID_NONE && ofName.rfind("image2", 0) != 0;

  R.g = newGraph(job_);
  Graph& g = R.g;
  AVFilterGraph* fg = g.graph.get();
  int filterCount = 0;
  auto uniq = [&](const char* p) { return std::string(p) + "_" + std::to_string(filterCount++); };
  struct InOut {
    AVFilterInOut* p = nullptr;
    ~InOut() { avfilter_inout_free(&p); }
  };
  auto typeName = [](AVMediaType t) { return t == AVMEDIA_TYPE_VIDEO ? "video" : t == AVMEDIA_TYPE_AUDIO ? "audio" : "data"; };

  // "1:v", "1:a:0", "1:3", "1" → input and stream.
  auto resolve = [&](const std::string& label, AVMediaType padType) -> std::pair<size_t, int> {
    std::vector<std::string> parts;
    for (size_t at = 0;;) {
      size_t c = label.find(':', at);
      parts.push_back(label.substr(at, c == std::string::npos ? std::string::npos : c - at));
      if (c == std::string::npos) break;
      at = c + 1;
    }
    auto num = [](const std::string& s, int& v) {
      if (s.empty() || s.size() > 6 || !std::all_of(s.begin(), s.end(), [](char c) { return c >= '0' && c <= '9'; })) return false;
      v = std::stoi(s);
      return true;
    };
    int i = -1;
    if (parts.size() > 3 || !num(parts[0], i) || i >= static_cast<int>(n))
      throw Error(Code::InvalidArgument, "[" + label + "]: there is no input " + parts[0] + " (inputs are numbered from 0)");
    AVFormatContext* fmt = ins[i].file->fmt;
    AVMediaType type = padType;
    int nth = -1, absolute = -1;
    if (parts.size() >= 2) {
      if (parts[1] == "v") type = AVMEDIA_TYPE_VIDEO;
      else if (parts[1] == "a") type = AVMEDIA_TYPE_AUDIO;
      else if (parts.size() > 2 || !num(parts[1], absolute)) throw Error(Code::InvalidArgument, "[" + label + "]: not a stream (use N:v, N:a, N:v:K or N:K)");
    }
    if (parts.size() == 3 && !num(parts[2], nth)) throw Error(Code::InvalidArgument, "[" + label + "]: not a stream");
    int idx = -1;
    if (absolute >= 0) {
      idx = absolute < static_cast<int>(fmt->nb_streams) ? absolute : -1;
    } else if (nth >= 0) {
      for (unsigned s = 0, k = 0; s < fmt->nb_streams; s++)
        if (fmt->streams[s]->codecpar->codec_type == type && k++ == static_cast<unsigned>(nth)) { idx = static_cast<int>(s); break; }
    } else {
      idx = ins[i].file->bestStream(type);
      if (idx < 0 && type == AVMEDIA_TYPE_VIDEO)  // a cover picture is a picture too
        for (unsigned s = 0; s < fmt->nb_streams; s++)
          if (fmt->streams[s]->codecpar->codec_type == AVMEDIA_TYPE_VIDEO) { idx = static_cast<int>(s); break; }
    }
    if (idx < 0) throw Error(Code::NoStream, "[" + label + "]: input " + std::to_string(i) + " has no such " + typeName(type) + " stream");
    AVMediaType actual = fmt->streams[idx]->codecpar->codec_type;
    if (actual != padType)
      throw Error(Code::InvalidArgument, "[" + label + "] is " + typeName(actual) + " but goes into a " + typeName(padType) + " input");
    return {static_cast<size_t>(i), idx};
  };

  auto streamFor = [&](size_t i, int idx) -> GStream& {
    for (auto& s : ins[i].streams) if (s->index == idx) return *s;
    AVStream* st = ins[i].file->fmt->streams[idx];
    if (st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO && opt_.limits.maxPixels &&
        static_cast<int64_t>(st->codecpar->width) * st->codecpar->height > *opt_.limits.maxPixels)
      throw Error(Code::Limit, "input " + std::to_string(i) + " has more pixels than limits.maxPixels");
    auto s = std::make_unique<GStream>();
    s->index = idx;
    s->st = st;
    s->dec = std::make_unique<Decoder>(job_, st, opt_.decodeHw, opt_.limits.maxPixels.value_or(0));
    s->dec->test = opt_.decodeTest;
    st->discard = AVDISCARD_DEFAULT;
    if (st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO) {
      ins[i].image = isImageInput(*ins[i].file, st);
      AVRational fr = av_guess_frame_rate(ins[i].file->fmt, st, nullptr);
      ins[i].fps = ins[i].o.fps.value_or(ins[i].image || fr.num <= 0 || fr.den <= 0 ? 30.0 : av_q2d(fr));
    }
    ins[i].streams.push_back(std::move(s));
    return *ins[i].streams.back();
  };

  // A buffer source for `label` and the chain every input stream goes through; returns its open end.
  auto source = [&](const std::string& label, AVMediaType type) -> std::pair<AVFilterContext*, unsigned> {
    auto [i, idx] = resolve(label, type);
    GIn& in = ins[i];
    GStream& gs = streamFor(i, idx);
    AVStream* st = gs.st;
    bool video = type == AVMEDIA_TYPE_VIDEO;
    AVRational tb = in.o.loop ? AVRational{1, 1000000} : st->time_base;
    std::string args = video ? videoSourceArgs(gs.dec->get(), tb, gs.dec->outputFormat()) : audioSourceArgs(gs.dec->get(), tb);
    if (video) {
      AVRational fr = in.o.loop || in.o.fps ? av_d2q(in.fps, 1001000) : av_guess_frame_rate(in.file->fmt, st, nullptr);
      if (fr.num > 0 && fr.den > 0) args += ":frame_rate=" + std::to_string(fr.num) + "/" + std::to_string(fr.den);
    }
    AVFilterContext* src = nullptr;
    {
      JobScope s(job_);
      check(job_, avfilter_graph_create_filter(&src, avfilter_get_by_name(video ? "buffer" : "abuffer"), uniq("in").c_str(), args.c_str(), nullptr, fg),
            Code::Internal, "the source for [" + label + "]");
    }
    gs.srcs.push_back(src);
    std::vector<std::string> f;
    const std::string a = video ? "" : "a";
    double cut = in.base + in.o.start.value_or(0);
    if (in.o.loop) {
      // The reader cuts and shifts each pass; the repeats end here.
      f.push_back(a + "trim=end=" + fmtDouble(*in.o.loopFor));
    } else {
      if (in.o.start || in.o.end) {
        std::string t = a + "trim=start=" + fmtDouble(cut);
        if (in.o.end) t += ":end=" + fmtDouble(in.base + *in.o.end);
        f.push_back(t);
      }
      f.push_back(a + "setpts=PTS-" + fmtDouble(cut) + "/TB");
    }
    if (video) {
      f.push_back(deinterlaceFilter(st->codecpar));
      if (isHdr(st->codecpar)) f.push_back(toneMapFilter());
      int rot = in.o.autoRotate ? InputFile::rotation(st) : 0;
      if (rot) f.push_back(rotationFilter(rot));
      AVRational sar = av_guess_sample_aspect_ratio(in.file->fmt, st, nullptr);
      if (sar.num > 0 && sar.den > 0 && sar.num != sar.den) f.push_back("scale=trunc(iw*sar/2)*2:ih,setsar=1");
    }
    InOut ci, co;
    std::string chain = joinFilters(f);
    int ret;
    {
      JobScope s(job_);
      ret = avfilter_graph_parse2(fg, chain.c_str(), &ci.p, &co.p);
    }
    check(job_, ret, Code::Internal, "the chain for [" + label + "]");
    if (!ci.p || !co.p) throw Error(Code::Internal, "the chain for [" + label + "] has no ends");
    check(job_, avfilter_link(src, 0, ci.p->filter_ctx, ci.p->pad_idx), Code::Internal, "linking [" + label + "]");
    return {co.p->filter_ctx, static_cast<unsigned>(co.p->pad_idx)};
  };

  auto& vsink = R.vsink;
  auto& asink = R.asink;
  auto makeSink = [&](AVMediaType t) {
    AVFilterContext* s = nullptr;
    const char* name = t == AVMEDIA_TYPE_VIDEO ? "buffersink" : t == AVMEDIA_TYPE_AUDIO ? "abuffersink" : nullptr;
    if (!name) throw Error(Code::InvalidArgument, "the graph has an output that is neither video nor audio");
    JobScope s2(job_);
    check(job_, avfilter_graph_create_filter(&s, avfilter_get_by_name(name), uniq("out").c_str(), nullptr, nullptr, fg), Code::Internal, "a graph output");
    return s;
  };
  auto nullSink = [&](AVMediaType t) {
    AVFilterContext* s = nullptr;
    JobScope s2(job_);
    check(job_, avfilter_graph_create_filter(&s, avfilter_get_by_name(t == AVMEDIA_TYPE_VIDEO ? "nullsink" : "anullsink"), uniq("unused").c_str(), nullptr, nullptr, fg),
          Code::Internal, "a graph output");
    return s;
  };

  {
    InOut gin, gout;
    if (!desc.empty()) {
      int ret;
      {
        JobScope s(job_);
        ret = avfilter_graph_parse2(fg, desc.c_str(), &gin.p, &gout.p);
      }
      if (ret < 0) {
        job_.throwIfCancelled();
        throw Error(Code::InvalidArgument, "the graph: " + averrString(ret) + "\n" + job_.logTail(), ret);
      }
    }
    for (AVFilterInOut* x = gin.p; x; x = x->next) {
      if (!x->name) throw Error(Code::InvalidArgument, "every input of the graph needs a label: [0:v], [1:a]…");
      AVMediaType t = avfilter_pad_get_type(x->filter_ctx->input_pads, x->pad_idx);
      auto [c, pad] = source(x->name, t);
      check(job_, avfilter_link(c, pad, x->filter_ctx, x->pad_idx), Code::InvalidArgument, std::string("linking [") + x->name + "]");
    }
    auto chosen = [](const MapChoice& m, const char* name) { return m.label.empty() || (name && m.label == name); };
    for (AVFilterInOut* x = gout.p; x; x = x->next) {
      AVMediaType t = avfilter_pad_get_type(x->filter_ctx->output_pads, x->pad_idx);
      AVFilterContext* to;
      if (t == AVMEDIA_TYPE_VIDEO && !vsink && wantVideo && chosen(opt_.mapVideo, x->name)) to = vsink = makeSink(t);
      else if (t == AVMEDIA_TYPE_AUDIO && !asink && wantAudio && chosen(opt_.mapAudio, x->name)) to = asink = makeSink(t);
      else to = nullSink(t);
      check(job_, avfilter_link(x->filter_ctx, x->pad_idx, to, 0), Code::InvalidArgument,
            std::string("the graph's output") + (x->name ? std::string(" [") + x->name + "]" : std::string()));
    }
  }
  // A map that names an input stream ("[1:a]" straight through), or no graph at all.
  auto direct = [&](const MapChoice& m, AVMediaType t, AVFilterContext*& sink) {
    std::string label = m.label;
    if (label.empty()) {
      if (!desc.empty()) return;
      label = t == AVMEDIA_TYPE_VIDEO ? "0:v" : "0:a";
      int idx = ins[0].file->bestStream(t);
      if (idx < 0) return;
    } else if (!(label[0] >= '0' && label[0] <= '9')) {
      throw Error(Code::InvalidArgument, std::string("map.") + (t == AVMEDIA_TYPE_VIDEO ? "video" : "audio") + ": the graph has no " + typeName(t) + " output [" + label + "]");
    }
    auto [c, pad] = source(label, t);
    sink = makeSink(t);
    check(job_, avfilter_link(c, pad, sink, 0), Code::InvalidArgument, "map [" + label + "]");
  };
  if (wantVideo && !vsink) direct(opt_.mapVideo, AVMEDIA_TYPE_VIDEO, vsink);
  if (wantAudio && !asink) direct(opt_.mapAudio, AVMEDIA_TYPE_AUDIO, asink);
  if (opt_.video.explicitlyRequested && opt_.video.enabled && !vsink && wantVideo)
    throw Error(Code::NoStream, "the graph has no video output");
  if (!vsink && !asink) throw Error(Code::NoStream, "nothing to write: the graph has no video or audio output this format can hold");
  {
    JobScope s(job_);
    int ret = avfilter_graph_config(fg, nullptr);
    if (ret < 0) {
      job_.throwIfCancelled();
      throw Error(Code::InvalidArgument, "the graph: " + averrString(ret) + "\n" + job_.logTail(), ret);
    }
  }

  // Encoders, from what the graph puts out; then the small graphs fitting frames to them.
  auto& vt = R.vt;
  auto& at = R.at;
  auto& tailChroma = R.tailChroma;
  if (vsink) {
    VideoOpts& v = opt_.video;
    if (v.codec == "copy") throw Error(Code::InvalidArgument, "video can't be copied through a filter graph; give a codec");
    if (v.codec.empty()) v.codec = defaultsFor(ofName).video;
    if (v.codec.empty()) {
      AVCodecID id = av_guess_codec(of, nullptr, nullptr, nullptr, AVMEDIA_TYPE_VIDEO);
      if (id != AV_CODEC_ID_NONE) v.codec = avcodec_get_name(id);
    }
    SourceVideo s;
    AVRational sar = av_buffersink_get_sample_aspect_ratio(vsink);
    s.width = displayWidth(av_buffersink_get_w(vsink), sar);
    s.height = av_buffersink_get_h(vsink);
    s.frameRate = av_buffersink_get_frame_rate(vsink);
    s.format = static_cast<AVPixelFormat>(av_buffersink_get_format(vsink));
    s.space = safeColorSpace(av_buffersink_get_colorspace(vsink));
    s.range = safeColorRange(av_buffersink_get_color_range(vsink));
    openVideoEncoder(s);
    std::vector<std::string> f;
    if (opt_.outDuration) f.push_back("trim=end=" + fmtDouble(*opt_.outDuration));
    if (!v.filter.empty()) f.push_back(v.filter);
    videoTail(f);
    AVRational tb = av_buffersink_get_time_base(vsink);
    if (sar.num <= 0 || sar.den <= 0) sar = {1, 1};
    std::string args = "video_size=" + std::to_string(av_buffersink_get_w(vsink)) + "x" + std::to_string(s.height) +
                       ":pix_fmt=" + std::to_string(s.format) + ":time_base=" + std::to_string(tb.num) + "/" + std::to_string(tb.den) +
                       ":pixel_aspect=" + std::to_string(sar.num) + "/" + std::to_string(sar.den);
    if (s.space != AVCOL_SPC_UNSPECIFIED) args += ":colorspace=" + std::to_string(s.space);
    if (s.range != AVCOL_RANGE_UNSPECIFIED) args += ":range=" + std::to_string(s.range);
    if (s.frameRate.num > 0 && s.frameRate.den > 0) args += ":frame_rate=" + std::to_string(s.frameRate.num) + "/" + std::to_string(s.frameRate.den);
    tailChroma = av_buffersink_get_chroma_location(vsink);
    if (tailChroma > AVCHROMA_LOC_UNSPECIFIED && tailChroma < AVCHROMA_LOC_NB) args += ":chroma_location=" + std::to_string(tailChroma);
    vt = buildGraph(job_, "buffer", args, "buffersink", joinFilters(f), video_.sinkColorspace, video_.sinkRange);
  }
  if (asink) {
    AudioOpts& a = opt_.audio;
    if (a.codec == "copy") throw Error(Code::InvalidArgument, "audio can't be copied through a filter graph; give a codec");
    if (a.codec.empty()) {
      a.codec = defaultsFor(ofName).audio;
      if (a.codec == "pcm_s16be" && !avcodec_find_encoder_by_name("pcm_s16be")) a.codec = "pcm_s16le";
    }
    if (a.codec.empty()) {
      AVCodecID id = av_guess_codec(of, nullptr, nullptr, nullptr, AVMEDIA_TYPE_AUDIO);
      if (id != AV_CODEC_ID_NONE) a.codec = avcodec_get_name(id);
    }
    AVChannelLayout layout{};
    check(job_, av_buffersink_get_ch_layout(asink, &layout), Code::Internal, "the graph's audio");
    int rate = av_buffersink_get_sample_rate(asink);
    try {
      openAudioEncoder(rate, layout);
    } catch (...) {
      av_channel_layout_uninit(&layout);
      throw;
    }
    char desc2[128] = {0};
    av_channel_layout_describe(&layout, desc2, sizeof desc2);
    av_channel_layout_uninit(&layout);
    std::vector<std::string> f;
    if (opt_.outDuration) f.push_back("atrim=end=" + fmtDouble(*opt_.outDuration));
    if (a.volume) f.push_back("volume=" + fmtDouble(*a.volume));
    if (a.normalize) f.push_back("loudnorm=I=-16:TP=-1.5:LRA=11");
    if (!a.filter.empty()) f.push_back(a.filter);
    audioTail(f);
    AVRational tb = av_buffersink_get_time_base(asink);
    const char* sf = av_get_sample_fmt_name(static_cast<AVSampleFormat>(av_buffersink_get_format(asink)));
    std::string args = "time_base=" + std::to_string(tb.num) + "/" + std::to_string(tb.den) + ":sample_rate=" + std::to_string(rate) +
                       ":sample_fmt=" + (sf ? sf : "fltp") + ":channel_layout=" + desc2;
    at = buildGraph(job_, "abuffer", args, "abuffersink", joinFilters(f));
  }

  // Metadata: the first input's tags, as a single input's are kept.
  if (opt_.metadataMode != "strip") av_dict_copy(&out_->fmt->metadata, ins[0].file->fmt->metadata, 0);
  for (auto& [k, val] : opt_.metadata.items())
    av_dict_set(&out_->fmt->metadata, k.c_str(), val.is_null() ? nullptr : (val.is_string() ? val.get<std::string>() : val.dump()).c_str(), 0);
  av_dict_set(&out_->fmt->metadata, "encoder", nullptr, 0);

  AVDictionary* muxOpts = nullptr;
  if (!opt_.faststart) av_dict_set(&muxOpts, "movflags", "", 0);
  meter_ = std::make_unique<ProgressMeter>(job_, opt_.outDuration.value_or(0));
  if (video_.external || (video_.enc && video_.st->codecpar->extradata_size == 0 && (of->flags & AVFMT_GLOBALHEADER) && !isMovFamily(of) &&
                           (video_.st->codecpar->codec_id == AV_CODEC_ID_H264 || video_.st->codecpar->codec_id == AV_CODEC_ID_HEVC)))
    headerHeld_ = true;
  else {
    try {
      out_->writeHeader(&muxOpts);
    } catch (...) {
      av_dict_free(&muxOpts);
      throw;
    }
  }
  av_dict_free(&muxOpts);

  // -- running it

  R.mainFrame = makeFrame();
  R.tailFrame = makeFrame();
  R.frame = makeFrame();
  auto& mainFrame = R.mainFrame;
  auto& tailFrame = R.tailFrame;
  auto& frame = R.frame;
  auto& vMainEof = R.vMainEof;
  auto& aMainEof = R.aMainEof;
  vMainEof = !vsink;
  aMainEof = !asink;

  auto& drainTail = R.drainTail;
  drainTail = [&](bool video) {
    Graph& t = video ? vt : at;
    while (!t.eof && !(video && backlog())) {
      int r;
      {
        JobScope s(job_);
        r = av_buffersink_get_frame(t.sink, tailFrame.get());
      }
      if (r == AVERROR(EAGAIN)) return;
      if (r == AVERROR_EOF) { t.eof = true; return; }
      check(job_, r, Code::Internal, video ? "filtering video" : "filtering audio");
      AVRational tb = av_buffersink_get_time_base(t.sink);
      if (video) {
        int64_t pts = tailFrame->pts == AV_NOPTS_VALUE ? 0 : tailFrame->pts;
        int64_t end = av_rescale_q(pts + std::max<int64_t>(tailFrame->duration, 0), tb, AV_TIME_BASE_Q);
        tailFrame->pts = av_rescale_q(pts, tb, video_.enc->time_base);
        tailFrame->duration = av_rescale_q(tailFrame->duration, tb, video_.enc->time_base);
        videoEndUs_ = std::max(videoEndUs_, end);
        encodeVideo(tailFrame.get());
      } else {
        AVRational etb = audio_.enc->time_base;
        int64_t pts = tailFrame->pts == AV_NOPTS_VALUE ? audio_.nextPts + av_audio_fifo_size(audio_.fifo) : av_rescale_q(tailFrame->pts, tb, etb);
        queueAudio(tailFrame.get(), pts);
      }
      av_frame_unref(tailFrame.get());
    }
  };
  // Takes what the graph has for one output, until it needs input (EAGAIN) or ends.
  auto& pullMain = R.pullMain;
  pullMain = [&](bool video) {
    AVFilterContext* sink = video ? vsink : asink;
    bool& eof = video ? vMainEof : aMainEof;
    Graph& t = video ? vt : at;
    while (!eof) {
      job_.throwIfCancelled();
      if (backlog()) return;
      int r;
      {
        JobScope s(job_);
        r = av_buffersink_get_frame_flags(sink, mainFrame.get(), 0);
      }
      if (r == AVERROR(EAGAIN)) return;
      if (r == AVERROR_EOF) {
        eof = true;
        if (!t.eof) {
          JobScope s(job_);
          (void)av_buffersrc_add_frame(t.src, nullptr);
        }
        drainTail(video);
        return;
      }
      check(job_, r, Code::Internal, video ? "filtering video" : "filtering audio");
      // Filters that don't say where chroma sits pass on the decoder's tag:
      // what the link says is what the next graph expects.
      if (video) mainFrame->chroma_location = tailChroma;
      if (!t.eof) {
        int rr;
        {
          JobScope s(job_);
          rr = av_buffersrc_add_frame_flags(t.src, mainFrame.get(), 0);
        }
        if (rr < 0 && rr != AVERROR_EOF) check(job_, rr, Code::Internal, "filter input");
        drainTail(video);
      }
      av_frame_unref(mainFrame.get());
      if (t.eof) eof = true;  // the output's duration is reached: the rest isn't needed
    }
  };

  auto& updateStreamState = R.updateStreamState;
  updateStreamState = [&](GIn& in, GStream& gs) {
    bool all = true;
    for (auto* s : gs.srcs) all &= av_buffersrc_get_status(s) != 0;
    if (all && !gs.closed) {
      gs.closed = true;
      gs.st->discard = AVDISCARD_ALL;
    }
    (void)in;
  };
  auto& push = R.push;
  push = [&](GIn& in, GStream& gs, AVFrame* f) {
    for (auto* s : gs.srcs) {
      if (av_buffersrc_get_status(s)) continue;
      int r;
      {
        JobScope sc(job_);
        r = av_buffersrc_add_frame_flags(s, f, AV_BUFFERSRC_FLAG_KEEP_REF);
      }
      if (r < 0 && r != AVERROR_EOF) check(job_, r, Code::Internal, "filter input");
    }
    updateStreamState(in, gs);
  };
  auto& closeInput = R.closeInput;
  closeInput = [&](GIn& in) {
    for (auto& gs : in.streams) {
      for (auto* s : gs->srcs)
        if (!av_buffersrc_get_status(s)) {
          JobScope sc(job_);
          (void)av_buffersrc_add_frame(s, nullptr);
        }
      gs->closed = true;
      if (gs->dec) noteDecoder(static_cast<size_t>(&in - ins.data()), *gs->dec);
      gs->dec.reset();
      gs->st = nullptr;
    }
    in.finished = true;
    in.still.reset();
    in.file.reset();  // released as soon as it's done
  };
  auto& allClosed = R.allClosed;
  allClosed = [](GIn& in) {
    return std::all_of(in.streams.begin(), in.streams.end(), [](const std::unique_ptr<GStream>& s) { return s->closed; });
  };
  auto& decode = R.decode;
  decode = [&](GIn& in, GStream& gs, AVPacket* pkt) {
    AVStream* st = gs.st;
    bool video = st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO;
    int ret = gs.dec->send(pkt);
    AVCodecContext* dec = gs.dec->get();
    if (ret < 0 && ret != AVERROR(EAGAIN) && ret != AVERROR_EOF) {
      if (job_.cancelled()) throw Error(Code::Aborted, "aborted");
      if (video && opt_.limits.maxPixels && static_cast<int64_t>(dec->width) * dec->height > *opt_.limits.maxPixels)
        throw Error(Code::Limit, "the video has more pixels than limits.maxPixels");
      job_.log(AV_LOG_WARNING, std::string("[muxen] skipped a damaged packet: ") + averrString(ret));
      return;
    }
    const double cut = in.base + in.o.start.value_or(0);
    while (!gs.closed) {
      ret = gs.dec->receive(frame.get());
      if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) break;
      if (ret < 0) {
        job_.log(AV_LOG_WARNING, std::string("[muxen] decode error: ") + averrString(ret));
        break;
      }
      frame->pts = frame->best_effort_timestamp;
      double t = toSeconds(frame->pts, st->time_base);
      if (in.o.loop) {
        if (std::isfinite(t)) {
          if (t < cut - 1e-6 || (in.o.end && t >= in.base + *in.o.end)) { av_frame_unref(frame.get()); continue; }
          double dur = frame->duration > 0 ? toSeconds(frame->duration, st->time_base)
                       : video ? 1.0 / in.fps : static_cast<double>(frame->nb_samples) / std::max(1, frame->sample_rate);
          double rel = t - cut + in.offset;
          in.passEnd = std::max(in.passEnd, t - cut + dur);
          frame->pts = std::llround(rel * 1e6);
          frame->duration = std::llround(dur * 1e6);
          in.fed = std::max(in.fed, rel);
        }
        if (video && gs.frames == 0 && in.offset == 0 && in.image) in.still.reset(av_frame_clone(frame.get()));
      } else if (std::isfinite(t)) {
        in.fed = std::max(in.fed, t - cut);
      }
      gs.frames++;
      push(in, gs, frame.get());
      av_frame_unref(frame.get());
    }
  };
  auto& feed = R.feed;
  feed = [&](GIn& in) {
    if (in.stillMode) {
      GStream& gs = *in.streams[0];
      double t = static_cast<double>(in.stillIndex) / in.fps;
      if (t >= *in.o.loopFor - 1e-9 || gs.closed) { closeInput(in); return; }
      FramePtr c(av_frame_clone(in.still.get()));
      if (!c) throw Error(Code::Internal, "out of memory");
      c->pts = std::llround(t * 1e6);
      c->duration = std::llround(1e6 / in.fps);
      in.fed = t;
      in.stillIndex++;
      push(in, gs, c.get());
      if (allClosed(in)) closeInput(in);
      return;
    }
    AVFormatContext* fmt = in.file->fmt;
    int ret;
    {
      JobScope sc(job_);
      ret = av_read_frame(fmt, pkt_.get());
    }
    if (ret == AVERROR_EOF || (ret == AVERROR(EIO) && avio_feof(fmt->pb))) {
      for (auto& gs : in.streams) if (!gs->closed) decode(in, *gs, nullptr);
      if (in.o.loop && !allClosed(in) && in.passEnd > 1e-6 && in.offset + in.passEnd < *in.o.loopFor - 1e-6) {
        bool picture = in.image && in.still && in.streams.size() == 1 && in.streams[0]->frames == 1;
        if (picture) {
          // A still picture: repeated from memory, not decoded again.
          in.stillMode = true;
          in.stillIndex = 1;  // frame k at k / fps
          return;
        }
        in.offset += in.passEnd;
        in.passEnd = 0;
        int64_t ts = secondsToAv(in.base + in.o.start.value_or(0));
        JobScope sc(job_);
        if (avformat_seek_file(fmt, -1, INT64_MIN, ts, ts, 0) < 0) {
          job_.log(AV_LOG_WARNING, "[muxen] a looped input can't seek back: it plays once");
          closeInput(in);
          return;
        }
        for (auto& gs : in.streams) gs->dec->flush();
        return;
      }
      closeInput(in);
      return;
    }
    if (ret < 0) {
      if (job_.cancelled()) throw Error(Code::Aborted, "aborted");
      if (ret == AVERROR_INVALIDDATA) { job_.log(AV_LOG_WARNING, "[muxen] skipped damaged data"); return; }
      check(job_, ret, Code::InvalidInput, "reading an input");
    }
    for (auto& gs : in.streams)
      if (gs->index == pkt_->stream_index && !gs->closed) { decode(in, *gs, pkt_.get()); break; }
    av_packet_unref(pkt_.get());
    if (allClosed(in)) closeInput(in);
  };
  auto& estimate = R.estimate;
  estimate = [&]() {
    double total = 0, done = 0;
    for (auto& in : ins) {
      if (in.length <= 0) continue;
      total += in.length;
      done += in.finished ? in.length : std::clamp(in.fed, 0.0, in.length);
    }
    return total > 0 ? done / total : -1.0;
  };

}

// The graph's state lives in graph_ (GraphRun) between steps; these names
// are references to it, as the lambdas that capture them were made with.
#define FFB_GRAPH_STATE(R)                 \
  auto& ins = R.ins;                       \
  auto& vt = R.vt;                         \
  auto& at = R.at;                         \
  auto& vMainEof = R.vMainEof;             \
  auto& aMainEof = R.aMainEof;             \
  auto& drainTail = R.drainTail;           \
  auto& pullMain = R.pullMain;             \
  auto& feed = R.feed;                     \
  auto& estimate = R.estimate;             \
  (void)ins, (void)vt, (void)at, (void)vMainEof, (void)aMainEof, (void)drainTail, (void)pullMain, (void)feed, (void)estimate

// One turn: take what the graph has, then feed it one packet. False when its outputs have ended.
bool Engine::stepGraph() {
  GraphRun& R = *graph_;
  FFB_GRAPH_STATE(R);
  if (vMainEof && aMainEof) return false;
  {
    job_.throwIfCancelled();
    // Frames the external encoder had no room for yet.
    if (video_.external && vt.graph && !vt.eof) {
      drainTail(true);
      if (backlog()) return true;
    }
    if (!vMainEof) pullMain(true);
    if (backlog()) return true;
    if (!aMainEof) pullMain(false);
    if (vMainEof && aMainEof) return false;
    // Feed the input the graph is waiting for; else the one furthest behind.
    GIn* pick = nullptr;
    unsigned best = 0;
    for (auto& in : ins) {
      if (in.finished) continue;
      unsigned failed = 0;
      for (auto& gs : in.streams)
        if (!gs->closed)
          for (auto* s : gs->srcs) failed += av_buffersrc_get_nb_failed_requests(s);
      if (failed > best) { best = failed; pick = &in; }
    }
    if (!pick)
      for (auto& in : ins)
        if (!in.finished && (!pick || in.fed < pick->fed)) pick = &in;
    if (!pick) {
      // Every input is read and closed, and the graph still wants more: a sink
      // fed by nothing. Nothing more will come.
      job_.log(AV_LOG_VERBOSE, "[muxen] the graph waits for input that has ended");
      return false;
    }
    feed(*pick);
    if (!opt_.outDuration) {
      double e = estimate();
      if (e >= 0) meter_->setEstimate(e);
    }
  }
  return true;
}

// After the loop: what the fitting graphs still hold. True while there's more.
bool Engine::stepGraphTail() {
  GraphRun& R = *graph_;
  FFB_GRAPH_STATE(R);
  meter_->stage("graph");
  for (bool video : {true, false}) {
    Graph& t = video ? vt : at;
    if (!t.graph || t.eof) continue;
    if (!R.tailClosed[video]) {
      R.tailClosed[video] = true;
      JobScope s(job_);
      (void)av_buffersrc_add_frame(t.src, nullptr);
    }
    drainTail(video);
    if (video && !t.eof && backlog()) return true;
  }
  // Audio as long as the video: silence where the graph's audio ended first.
  if (audio_.enc && video_.enc && videoEndUs_ > 0)
    padAudioTo(av_rescale_q(videoEndUs_, AV_TIME_BASE_Q, audio_.enc->time_base));
  for (size_t i = 0; i < ins.size(); i++)
    for (auto& gs : ins[i].streams)
      if (gs->dec) noteDecoder(i, *gs->dec);
  ins.clear();
  return false;
}

#undef FFB_GRAPH_STATE

Options parseTranscode(const std::vector<Input>& inputs, const std::string& options) {
  if (inputs.empty()) throw Error(Code::InvalidArgument, "transcode needs at least one input");
  json o = parseOptions(options);
  if (o.is_object() && o.contains("inputs")) {
    json rest = o;
    for (const char* k : {"start", "end", "duration", "segments"}) rest.erase(k);
    Options opt = parse(rest, 1);
    parseGraph(o, opt, inputs.size());
    return opt;
  }
  return parse(o, inputs.size());
}

class Session final : public TranscodeSession {
 public:
  Session(Job& job, std::vector<Input> inputs, Output output, Options opt)
      : inputs_(std::move(inputs)), output_(std::move(output)), engine_(job, inputs_, output_, std::move(opt), true) {
    engine_.start();
  }
  std::string config() override { return engine_.external() ? engine_.externalConfig() : "null"; }
  std::optional<EncoderFrame> next() override { return engine_.nextExternal(); }
  void packet(const uint8_t* data, size_t size, int64_t timestamp, bool keyframe, const uint8_t* config, size_t configSize) override {
    engine_.externalPacket(data, size, timestamp, keyframe, config, configSize);
  }
  Result finish(const std::string& encoder, bool hardware) override {
    if (engine_.external()) engine_.setExternalEncoder(encoder, hardware);
    engine_.externalDrain();  // a stream shorter than the window
    while (engine_.advance()) {}
    return engine_.complete();
  }

 private:
  std::vector<Input> inputs_;
  Output output_;
  Engine engine_;
};

}  // namespace

Result transcode(Job& job, const std::vector<Input>& inputs, const Output& output, const std::string& options) {
  Engine engine(job, inputs, output, parseTranscode(inputs, options));
  return engine.run();
}

std::unique_ptr<TranscodeSession> openTranscode(Job& job, std::vector<Input> inputs, Output output, const std::string& options) {
  Options opt = parseTranscode(inputs, options);
  return std::make_unique<Session>(job, std::move(inputs), std::move(output), std::move(opt));
}

}  // namespace ffb
