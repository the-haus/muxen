#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cctype>
#include <cstdarg>
#include <cstdlib>
#include <cstdio>
#include <mutex>
#include <sstream>
#include <thread>

#include "internal.hpp"

extern "C" {
#include <libavutil/cpu.h>
}

namespace ffb {

// ---------------------------------------------------------------------------
// Errors

const char* codeName(Code c) {
  switch (c) {
    case Code::InvalidArgument: return "INVALID_ARGUMENT";
    case Code::InvalidInput: return "INVALID_INPUT";
    case Code::NoStream: return "NO_STREAM";
    case Code::Unsupported: return "UNSUPPORTED";
    case Code::Aborted: return "ABORTED";
    case Code::Limit: return "LIMIT";
    case Code::Io: return "IO";
    case Code::Internal: return "INTERNAL";
  }
  return "INTERNAL";
}

std::string averrString(int err) {
  char buf[AV_ERROR_MAX_STRING_SIZE] = {0};
  av_strerror(err, buf, sizeof buf);
  return buf;
}

void check(Job& job, int ret, Code code, const std::string& what) {
  if (ret >= 0) return;
  if (job.cancelled() || ret == AVERROR_EXIT) throw Error(Code::Aborted, "aborted", ret);
  Code c = code;
  if (ret == AVERROR(EIO) || ret == AVERROR(ENOENT) || ret == AVERROR(EACCES) || ret == AVERROR(ENOSPC)) c = Code::Io;
  // HTTP statuses and network failures are I/O too (FFmpeg opening a URL itself).
  if (ret == AVERROR_HTTP_BAD_REQUEST || ret == AVERROR_HTTP_UNAUTHORIZED || ret == AVERROR_HTTP_FORBIDDEN ||
      ret == AVERROR_HTTP_NOT_FOUND || ret == AVERROR_HTTP_TOO_MANY_REQUESTS || ret == AVERROR_HTTP_OTHER_4XX ||
      ret == AVERROR_HTTP_SERVER_ERROR || ret == AVERROR(ECONNREFUSED) || ret == AVERROR(ECONNRESET) ||
      ret == AVERROR(ETIMEDOUT) || ret == AVERROR(EHOSTUNREACH) || ret == AVERROR(ENETUNREACH))
    c = Code::Io;
  if (ret == AVERROR_INVALIDDATA && code != Code::InvalidArgument) c = Code::InvalidInput;
  if (ret == AVERROR_DECODER_NOT_FOUND || ret == AVERROR_ENCODER_NOT_FOUND || ret == AVERROR_DEMUXER_NOT_FOUND ||
      ret == AVERROR_MUXER_NOT_FOUND || ret == AVERROR_FILTER_NOT_FOUND || ret == AVERROR_PROTOCOL_NOT_FOUND)
    c = Code::Unsupported;
  if (ret == AVERROR(ENOMEM)) c = Code::Limit;
  if (ret == AVERROR_PATCHWELCOME) c = Code::Unsupported;  // a codec the muxer can't write yet (AAC in CAF)
  std::string msg = what + ": " + averrString(ret);
  std::string tail = job.logTail();
  if (!tail.empty()) msg += "\n" + tail;
  throw Error(c, msg, ret);
}

// ---------------------------------------------------------------------------
// Jobs and logging

Job::Job() { ensureInit(); }
Job::~Job() = default;

void Job::throwIfCancelled() const {
  if (cancelled()) throw Error(Code::Aborted, "aborted");
}

void Job::log(int level, const std::string& line) {
  if (level <= AV_LOG_WARNING) {
    std::lock_guard<std::mutex> lock(logMutex_);
    tail_.push_back(line);
    if (tail_.size() > 12) tail_.erase(tail_.begin());
  }
  if (onLog && level <= logLevel) onLog(level, line);
}

std::string Job::logTail() const {
  std::lock_guard<std::mutex> lock(logMutex_);
  std::string out;
  for (const auto& l : tail_) {
    if (!out.empty()) out += "\n";
    out += l;
  }
  return out;
}

static thread_local Job* tlsJob = nullptr;
Job* currentJob() { return tlsJob; }
JobScope::JobScope(Job& job) : previous(tlsJob) { tlsJob = &job; }
JobScope::~JobScope() { tlsJob = previous; }

static void logCallback(void* avcl, int level, const char* fmt, va_list vl) {
  Job* job = tlsJob;
  if (!job) return;  // FFmpeg's own worker threads: not attributable, dropped
  if (level > job->logLevel && level > AV_LOG_WARNING) return;
  thread_local int printPrefix = 1;
  char line[1024];
  av_log_format_line2(avcl, level, fmt, vl, line, sizeof line, &printPrefix);
  std::string s(line);
  while (!s.empty() && (s.back() == '\n' || s.back() == '\r')) s.pop_back();
  if (!s.empty()) job->log(level, s);
}

void ensureInit() {
  static std::once_flag once;
  std::call_once(once, [] {
    av_log_set_level(AV_LOG_VERBOSE);
    av_log_set_callback(logCallback);
  });
}

// ---------------------------------------------------------------------------
// Options

json parseOptions(const std::string& text) {
  if (text.empty()) return json::object();
  try {
    json j = json::parse(text);
    if (j.is_null()) return json::object();
    if (!j.is_object()) throw Error(Code::InvalidArgument, "options must be an object");
    return j;
  } catch (const json::exception& e) {
    throw Error(Code::InvalidArgument, std::string("options are not valid JSON: ") + e.what());
  }
}

// Times beyond this many seconds (~317 years) are errors: in microseconds
// they would overflow int64 arithmetic in FFmpeg and here.
static constexpr double kMaxTime = 1e10;

static double checkedTime(double d, const char* key) {
  if (!std::isfinite(d)) throw Error(Code::InvalidArgument, std::string(key) + " must be finite");
  if (std::fabs(d) > kMaxTime) throw Error(Code::InvalidArgument, std::string(key) + " is out of range");
  return d;
}

double parseTime(const json& v, const char* key) {
  if (v.is_number()) return checkedTime(v.get<double>(), key);
  if (v.is_string()) {
    std::string s = v.get<std::string>();
    if (s.size() > 2 && s.substr(s.size() - 2) == "ms") {
      // strtod, not stod: no exceptions, and the whole number must parse.
      std::string n = s.substr(0, s.size() - 2);
      char* end = nullptr;
      double ms = std::strtod(n.c_str(), &end);
      if (n.empty() || !end || *end || std::isspace(static_cast<unsigned char>(n[0])))
        throw Error(Code::InvalidArgument, std::string(key) + ": '" + s + "' is not a time (seconds, \"1:02.5\" or \"1500ms\")");
      return checkedTime(ms / 1000.0, key);
    }
    int64_t us = 0;
    if (av_parse_time(&us, s.c_str(), 1) < 0)
      throw Error(Code::InvalidArgument, std::string(key) + ": '" + s + "' is not a time (seconds, \"1:02.5\" or \"1500ms\")");
    return checkedTime(static_cast<double>(us) / 1e6, key);
  }
  throw Error(Code::InvalidArgument, std::string(key) + " must be seconds or a time string");
}

void checkRange(const std::optional<double>& start, const std::optional<double>& end) {
  if (start && *start < 0) throw Error(Code::InvalidArgument, "start must be ≥ 0");
  if (end && *end <= start.value_or(0))
    throw Error(Code::InvalidArgument, start ? "end must be after start (duration > 0)" : "end must be > 0 (duration > 0)");
}

std::optional<int> optInt(const json& o, const char* key, int lo, int hi) {
  auto v = optional<int64_t>(o, key);
  if (!v) return std::nullopt;
  if (*v < lo || *v > hi)
    throw Error(Code::InvalidArgument, std::string(key) + " must be between " + std::to_string(lo) + " and " + std::to_string(hi));
  return static_cast<int>(*v);
}

std::optional<double> optNumber(const json& o, const char* key, double lo, double hi) {
  auto v = optional<double>(o, key);
  if (!v) return std::nullopt;
  if (*v < lo || *v > hi)
    throw Error(Code::InvalidArgument, std::string(key) + " must be between " + fmtDouble(lo) + " and " + fmtDouble(hi));
  return v;
}

std::optional<double> optTime(const json& o, const char* key) {
  auto it = o.find(key);
  if (it == o.end() || it->is_null()) return std::nullopt;
  return parseTime(*it, key);
}

// ---------------------------------------------------------------------------
// Inputs

int MemorySource::read(uint8_t* buf, int size) {
  if (pos_ >= size_) return 0;
  size_t n = std::min(static_cast<size_t>(size), size_ - pos_);
  std::memcpy(buf, data_ + pos_, n);
  pos_ += n;
  return static_cast<int>(n);
}
int64_t MemorySource::seek(int64_t offset, int whence) {
  int64_t base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? static_cast<int64_t>(pos_) : static_cast<int64_t>(size_);
  if (offset > INT64_MAX / 2 || offset < INT64_MIN / 2) return -1;
  int64_t to = base + offset;
  if (to < 0) return -1;
  pos_ = static_cast<size_t>(to);
  return to;
}

struct InputFile::Opaque {
  Job* job;
  ByteSource* src;
};

static int interruptCb(void* opaque) { return static_cast<Job*>(opaque)->cancelled() ? 1 : 0; }

static int readPacket(void* o, uint8_t* buf, int size) {
  auto* op = static_cast<InputFile::Opaque*>(o);
  if (op->job->cancelled()) return AVERROR_EXIT;
  int n = op->src->read(buf, size);
  if (n == 0) return AVERROR_EOF;
  if (n < 0) return op->job->cancelled() ? AVERROR_EXIT : AVERROR(EIO);
  return n;
}

static int64_t seekPacket(void* o, int64_t offset, int whence) {
  auto* op = static_cast<InputFile::Opaque*>(o);
  if (whence & AVSEEK_SIZE) return op->src->size();
  int64_t r = op->src->seek(offset, whence & ~AVSEEK_FORCE);
  return r < 0 ? AVERROR(EIO) : r;
}

static constexpr int kIoBuffer = 256 * 1024;
static constexpr int64_t kWavProbe = 64 * 1024;
static constexpr int64_t kNetworkTimeoutUs = 30 * 1000000LL;

InputFile::InputFile(Job& j, const Input& input, bool findStreamInfo) : job(j) {
  fmt = avformat_alloc_context();
  if (!fmt) throw Error(Code::Internal, "out of memory");
  fmt->interrupt_callback = {interruptCb, &job};

  const AVInputFormat* forced = nullptr;
  if (!input.format.empty()) {
    forced = av_find_input_format(input.format.c_str());
    if (!forced) {
      avformat_free_context(fmt);
      fmt = nullptr;
      throw Error(Code::Unsupported, "this build can't read the format '" + input.format + "'");
    }
  }

  AVDictionary* opts = nullptr;
  std::string url = input.url;
  if (input.source) {
    source_ = input.source;
    opaque_ = std::make_unique<Opaque>(Opaque{&job, source_.get()});
    auto* buf = static_cast<uint8_t*>(av_malloc(kIoBuffer));
    bool seekable = source_->seekable();
    avio_ = buf ? avio_alloc_context(buf, kIoBuffer, 0, opaque_.get(), readPacket, nullptr, seekable ? seekPacket : nullptr) : nullptr;
    if (!avio_) {
      av_free(buf);
      avformat_free_context(fmt);
      fmt = nullptr;
      throw Error(Code::Internal, "out of memory");
    }
    avio_->seekable = seekable ? AVIO_SEEKABLE_NORMAL : 0;
    fmt->pb = avio_;
    fmt->flags |= AVFMT_FLAG_CUSTOM_IO;
    url = "";
  } else {
    if (url.empty()) {
      avformat_free_context(fmt);
      fmt = nullptr;
      throw Error(Code::InvalidArgument, "an input needs a path, URL or bytes");
    }
    // What a user-supplied URL may reach. No 'concat' or 'subfile' tricks.
    av_dict_set(&opts, "protocol_whitelist", "file,http,https,tcp,tls,crypto,data,hls,pipe", 0);
    // A server that stops answering: FFmpeg would wait for ever (rw_timeout
    // defaults to none, and cancel() is the only other way out). Seconds of
    // silence, not of transfer: a slow download is fine.
    av_dict_set_int(&opts, "rw_timeout", kNetworkTimeoutUs, 0);
  }

  JobScope scope(job);
  int ret = avformat_open_input(&fmt, url.c_str(), forced, &opts);
  av_dict_free(&opts);
  if (ret < 0) {
    // avformat_open_input freed fmt on failure.
    fmt = nullptr;
    if (avio_) {
      av_freep(&avio_->buffer);
      avio_context_free(&avio_);
    }
    // A cancelled read looks like the end of the file to the probe.
    job.throwIfCancelled();
    if (ret == AVERROR_INVALIDDATA || ret == AVERROR_EOF)
      throw Error(Code::InvalidInput, "not a media file FFmpeg can read (" + averrString(ret) + ")", ret);
    check(job, ret, Code::InvalidInput, "can't open the input");
  }
  if (findStreamInfo) {
    // A 16-bit PCM WAV may hold DTS or AC-3 in disguise, so FFmpeg holds back
    // its first 32 packets (~0.5 MB) and re-probes them each time the buffer
    // doubles: ~10 ms for every WAV. 64 KiB is still dozens of DTS/AC-3 frames.
    if (!std::strcmp(fmt->iformat->name, "wav") && fmt->probesize > kWavProbe) fmt->probesize = kWavProbe;
    ret = avformat_find_stream_info(fmt, nullptr);
  }
  // find_stream_info() takes a cancelled read for the end of the input and
  // returns what it has: a cancelled job must not go on as if it had a file.
  if (ret < 0 || job.cancelled()) {
    // The destructor doesn't run for a constructor that throws.
    try {
      job.throwIfCancelled();
      check(job, ret, Code::InvalidInput, "can't read the streams");
    } catch (...) {
      release();
      throw;
    }
  }
}

InputFile::~InputFile() { release(); }

void InputFile::release() {
  if (fmt) avformat_close_input(&fmt);
  if (avio_) {
    av_freep(&avio_->buffer);
    avio_context_free(&avio_);
  }
}

int InputFile::bestStream(AVMediaType type, int wanted) const {
  if (wanted >= 0) {
    if (wanted < static_cast<int>(fmt->nb_streams) && fmt->streams[wanted]->codecpar->codec_type == type) return wanted;
    return -1;
  }
  int idx = av_find_best_stream(fmt, type, -1, -1, nullptr, 0);
  if (idx < 0) return -1;
  // A cover picture is not the video.
  if (type == AVMEDIA_TYPE_VIDEO && (fmt->streams[idx]->disposition & AV_DISPOSITION_ATTACHED_PIC)) {
    for (unsigned i = 0; i < fmt->nb_streams; i++) {
      auto* st = fmt->streams[i];
      if (st->codecpar->codec_type == type && !(st->disposition & AV_DISPOSITION_ATTACHED_PIC)) return static_cast<int>(i);
    }
  }
  return idx;
}

double InputFile::duration() const {
  if (fmt->duration != AV_NOPTS_VALUE && fmt->duration > 0) return static_cast<double>(fmt->duration) / AV_TIME_BASE;
  double best = 0;
  for (unsigned i = 0; i < fmt->nb_streams; i++) {
    auto* st = fmt->streams[i];
    if (st->duration != AV_NOPTS_VALUE) best = std::max(best, toSeconds(st->duration, st->time_base));
  }
  return best;
}

int InputFile::rotation(const AVStream* st) {
  const AVPacketSideData* sd =
      av_packet_side_data_get(st->codecpar->coded_side_data, st->codecpar->nb_coded_side_data, AV_PKT_DATA_DISPLAYMATRIX);
  if (!sd || sd->size < 9 * 4) return 0;
  double theta = -av_display_rotation_get(reinterpret_cast<const int32_t*>(sd->data));
  if (std::isnan(theta)) return 0;
  theta -= 360 * std::floor(theta / 360 + 0.9 / 360);
  int r = static_cast<int>(std::lround(theta / 90.0)) * 90 % 360;
  return r < 0 ? r + 360 : r;
}

// ---------------------------------------------------------------------------
// Outputs

struct OutputFile::Opaque {
  Job* job;
  ByteSink* sink = nullptr;
  std::shared_ptr<ByteSink> keep;
  std::vector<uint8_t> mem;
  size_t pos = 0;
  int64_t written = 0;
  int64_t maxBytes = -1;
  bool overLimit = false;
};

static int writeMemory(void* o, const uint8_t* buf, int size) {
  auto* op = static_cast<OutputFile::Opaque*>(o);
  if (op->job->cancelled()) return AVERROR_EXIT;
  if (op->maxBytes >= 0 && static_cast<int64_t>(op->pos) + size > op->maxBytes) {
    op->overLimit = true;
    return AVERROR(EFBIG);
  }
  if (op->pos + size > op->mem.size()) {
    if (op->mem.capacity() < op->pos + size) op->mem.reserve(std::max(op->mem.capacity() * 2, op->pos + size));
    op->mem.resize(op->pos + size);
  }
  std::memcpy(op->mem.data() + op->pos, buf, size);
  op->pos += size;
  op->written += size;
  return size;
}

static int64_t seekMemory(void* o, int64_t offset, int whence) {
  auto* op = static_cast<OutputFile::Opaque*>(o);
  if (whence & AVSEEK_SIZE) return static_cast<int64_t>(op->mem.size());
  whence &= ~AVSEEK_FORCE;
  int64_t base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? static_cast<int64_t>(op->pos) : static_cast<int64_t>(op->mem.size());
  if (offset > INT64_MAX / 2 || offset < INT64_MIN / 2) return AVERROR(EINVAL);
  int64_t to = base + offset;
  if (to < 0) return AVERROR(EINVAL);
  op->pos = static_cast<size_t>(to);
  return to;
}

static int writeSink(void* o, const uint8_t* buf, int size) {
  auto* op = static_cast<OutputFile::Opaque*>(o);
  if (op->job->cancelled()) return AVERROR_EXIT;
  if (op->maxBytes >= 0 && op->written + size > op->maxBytes) {
    op->overLimit = true;
    return AVERROR(EFBIG);
  }
  int r = op->sink->write(buf, size);
  if (r < 0) return op->job->cancelled() ? AVERROR_EXIT : AVERROR(EIO);
  op->written += size;
  return size;
}

static int64_t seekSink(void* o, int64_t offset, int whence) {
  auto* op = static_cast<OutputFile::Opaque*>(o);
  if (whence & AVSEEK_SIZE) return -1;
  int64_t r = op->sink->seek(offset, whence & ~AVSEEK_FORCE);
  return r < 0 ? AVERROR(EIO) : r;
}

OutputFile::OutputFile(Job& j, const Output& output, const std::string& defaultFormat) : job(j) {
  // The destructor doesn't run for a constructor that throws.
  auto outOfMemory = [this](uint8_t* buf) {
    av_free(buf);
    avformat_free_context(fmt);
    fmt = nullptr;
    throw Error(Code::Internal, "out of memory");
  };
  std::string name = output.format;
  const char* url = output.url.empty() ? nullptr : output.url.c_str();
  if (name.empty() && !url) name = defaultFormat;
  // Friendly aliases the TS API documents.
  if (name == "m4a") name = "ipod";
  if (name == "mkv") name = "matroska";
  if (name == "jpg" || name == "jpeg") name = "image2";
  if (name == "aac") name = "adts";
  if (name == "ts") name = "mpegts";

  JobScope scope(job);
  int ret = avformat_alloc_output_context2(&fmt, nullptr, name.empty() ? nullptr : name.c_str(), url);
  if (ret < 0 || !fmt) {
    std::string what = name.empty() ? std::string("the extension of ") + (url ? url : "") : "'" + name + "'";
    throw Error(Code::Unsupported, "this build can't write " + what, ret);
  }
  fmt->interrupt_callback = {interruptCb, &job};
  opaque_ = std::make_unique<Opaque>();
  opaque_->job = &job;

  if (fmt->oformat->flags & AVFMT_NOFILE) return;

  if (output.sink) {
    opaque_->keep = output.sink;
    opaque_->sink = output.sink.get();
    seekable_ = output.sink->seekable();
    auto* buf = static_cast<uint8_t*>(av_malloc(kIoBuffer));
    avio_ = buf ? avio_alloc_context(buf, kIoBuffer, 1, opaque_.get(), nullptr, writeSink, seekable_ ? seekSink : nullptr) : nullptr;
    if (!avio_) outOfMemory(buf);
    avio_->seekable = seekable_ ? AVIO_SEEKABLE_NORMAL : 0;
    fmt->pb = avio_;
  } else if (url) {
    AVDictionary* opts = nullptr;
    ret = avio_open2(&fmt->pb, url, AVIO_FLAG_WRITE, &fmt->interrupt_callback, &opts);
    av_dict_free(&opts);
    if (ret < 0) {
      avformat_free_context(fmt);
      fmt = nullptr;
      check(job, ret, Code::Io, std::string("can't write ") + url);
    }
    fileUrl_ = true;
    seekable_ = (fmt->pb->seekable & AVIO_SEEKABLE_NORMAL) != 0;
  } else {
    memory_ = true;
    seekable_ = true;
    opaque_->mem.reserve(1 << 20);
    auto* buf = static_cast<uint8_t*>(av_malloc(kIoBuffer));
    avio_ = buf ? avio_alloc_context(buf, kIoBuffer, 1, opaque_.get(), nullptr, writeMemory, seekMemory) : nullptr;
    if (!avio_) outOfMemory(buf);
    avio_->seekable = AVIO_SEEKABLE_NORMAL;
    fmt->pb = avio_;
  }
}

OutputFile::~OutputFile() {
  if (fmt) {
    if (fileUrl_ && fmt->pb) avio_closep(&fmt->pb);
    avformat_free_context(fmt);
  }
  if (avio_) {
    av_freep(&avio_->buffer);
    avio_context_free(&avio_);
  }
}

std::string OutputFile::formatName() const { return fmt->oformat->name; }

static bool isMov(const AVOutputFormat* f) {
  std::string n = f->name;
  return n == "mp4" || n == "mov" || n == "ipod" || n == "3gp" || n == "ismv" || n == "psp" || n == "3g2" || n == "f4v";
}

void OutputFile::writeHeader(AVDictionary** opts) {
  if (isMov(fmt->oformat) && !av_dict_get(*opts, "movflags", nullptr, 0)) {
    if (!seekable_)
      // delay_moov: the moov goes out with the first fragment, so encoders that only
      // give their parameter sets with the first packet (MediaCodec) still get an avcC.
      av_dict_set(opts, "movflags", "frag_keyframe+empty_moov+delay_moov+default_base_moof", 0);
    else if (fileUrl_)
      av_dict_set(opts, "movflags", "+faststart", 0);
    // In memory: written moov-last, then moved to the front in writeTrailer.
  }
  JobScope scope(job);
  int ret = avformat_write_header(fmt, opts);
  if (ret < 0 && overLimit()) throw Error(Code::Limit, "the output grew past limits.maxOutputBytes");
  check(job, ret, Code::InvalidArgument, "can't start the output");
}

void OutputFile::writeTrailer() {
  JobScope scope(job);
  int ret = av_write_trailer(fmt);
  if (ret >= 0 && fmt->pb) {
    // av_write_trailer() flushes, but a refused write only shows in pb->error.
    avio_flush(fmt->pb);
    if (fmt->pb->error < 0) ret = fmt->pb->error;
  }
  if (ret < 0 && overLimit()) throw Error(Code::Limit, "the output grew past limits.maxOutputBytes");
  check(job, ret, Code::Io, "can't finish the output");
  if (memory_ && isMov(fmt->oformat)) relocateMoov(opaque_->mem);
}

int64_t OutputFile::bytesWritten() const {
  if (fileUrl_ && fmt && fmt->pb) return std::max(avio_size(fmt->pb), avio_tell(fmt->pb));
  // In memory, the size of the output (a muxer rewriting its header counts once).
  if (memory_) return static_cast<int64_t>(opaque_->mem.size());
  return opaque_->written;
}

void OutputFile::setMaxBytes(int64_t bytes) { opaque_->maxBytes = bytes; }
bool OutputFile::overLimit() const { return opaque_->overLimit; }

std::vector<uint8_t> OutputFile::take() { return std::move(opaque_->mem); }

// ---------------------------------------------------------------------------
// moov relocation (in-memory "faststart")

namespace {
uint32_t rd32(const uint8_t* p) { return (uint32_t(p[0]) << 24) | (uint32_t(p[1]) << 16) | (uint32_t(p[2]) << 8) | p[3]; }
uint64_t rd64(const uint8_t* p) { return (uint64_t(rd32(p)) << 32) | rd32(p + 4); }
void wr32(uint8_t* p, uint32_t v) { p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v; }
void wr64(uint8_t* p, uint64_t v) { wr32(p, uint32_t(v >> 32)); wr32(p + 4, uint32_t(v)); }

struct Box { size_t start, header, size; char type[5]; };

bool readBox(const uint8_t* d, size_t len, size_t at, Box& b) {
  if (at + 8 > len) return false;
  uint64_t size = rd32(d + at);
  size_t header = 8;
  std::memcpy(b.type, d + at + 4, 4);
  b.type[4] = 0;
  if (size == 1) {
    if (at + 16 > len) return false;
    size = rd64(d + at + 8);
    header = 16;
  } else if (size == 0) {
    size = len - at;
  }
  if (size < header || size > len - at) return false;  // not at + size: a 64-bit size wraps it
  b.start = at;
  b.header = header;
  b.size = static_cast<size_t>(size);
  return true;
}

// Adds `delta` to every chunk offset under [at, end). False if an stco would overflow.
bool shiftOffsets(uint8_t* d, size_t at, size_t end, uint64_t delta) {
  static const char* containers[] = {"moov", "trak", "mdia", "minf", "stbl", "edts", "udta", "mvex", nullptr};
  while (at < end) {
    Box b;
    if (!readBox(d, end, at, b)) return true;
    std::string t = b.type;
    bool container = false;
    for (int i = 0; containers[i]; i++) container |= t == containers[i];
    size_t body = b.start + b.header;
    if (container) {
      if (!shiftOffsets(d, body, b.start + b.size, delta)) return false;
    } else if (t == "stco" && b.size >= b.header + 8) {
      uint32_t n = rd32(d + body + 4);
      if (body + 8 + size_t(n) * 4 > b.start + b.size) return true;
      for (uint32_t i = 0; i < n; i++) {
        uint8_t* p = d + body + 8 + i * 4;
        uint64_t v = uint64_t(rd32(p)) + delta;
        if (v > 0xFFFFFFFFull) return false;
        wr32(p, uint32_t(v));
      }
    } else if (t == "co64" && b.size >= b.header + 8) {
      uint32_t n = rd32(d + body + 4);
      if (body + 8 + size_t(n) * 8 > b.start + b.size) return true;
      for (uint32_t i = 0; i < n; i++) {
        uint8_t* p = d + body + 8 + i * 8;
        wr64(p, rd64(p) + delta);
      }
    }
    at = b.start + b.size;
  }
  return true;
}
}  // namespace

bool relocateMoov(std::vector<uint8_t>& mp4) {
  const uint8_t* d = mp4.data();
  size_t len = mp4.size();
  size_t at = 0, firstMdat = SIZE_MAX;
  Box moov{};
  bool haveMoov = false;
  while (at < len) {
    Box b;
    if (!readBox(d, len, at, b)) break;
    if (!std::strcmp(b.type, "mdat") && firstMdat == SIZE_MAX) firstMdat = b.start;
    if (!std::strcmp(b.type, "moov")) {
      moov = b;
      haveMoov = true;
    }
    if (!std::strcmp(b.type, "moof")) return false;  // fragmented: leave as is
    at = b.start + b.size;
  }
  if (!haveMoov || firstMdat == SIZE_MAX || moov.start < firstMdat) return false;

  std::vector<uint8_t> box(mp4.begin() + moov.start, mp4.begin() + moov.start + moov.size);
  if (!shiftOffsets(box.data(), 0, box.size(), moov.size)) return false;
  // In place: the media moves up by the moov's size, over where the moov was,
  // and the moov goes in front of it. No second buffer the size of the file.
  uint8_t* p = mp4.data();
  std::memmove(p + firstMdat + moov.size, p + firstMdat, moov.start - firstMdat);
  std::memcpy(p + firstMdat, box.data(), box.size());
  return true;
}

// ---------------------------------------------------------------------------
// Decoders, encoders

CodecPtr openDecoder(Job& job, AVStream* st, bool allowHardware, int64_t maxPixels) {
  (void)allowHardware;
  const AVCodec* dec = avcodec_find_decoder(st->codecpar->codec_id);
  if (st->codecpar->codec_id == AV_CODEC_ID_AV1) {
    if (auto* d = avcodec_find_decoder_by_name("libdav1d")) dec = d;
  }
  if (!dec) {
    throw Error(Code::Unsupported,
                std::string("this build has no decoder for ") + avcodec_get_name(st->codecpar->codec_id));
  }
  CodecPtr ctx(avcodec_alloc_context3(dec));
  if (!ctx) throw Error(Code::Internal, "out of memory");
  check(job, avcodec_parameters_to_context(ctx.get(), st->codecpar), Code::Internal, "decoder parameters");
  ctx->pkt_timebase = st->time_base;
  if (maxPixels > 0) ctx->max_pixels = maxPixels;
  ctx->thread_count = job.threads;
  ctx->thread_type = FF_THREAD_FRAME | FF_THREAD_SLICE;
  if (st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO) ctx->framerate = av_guess_frame_rate(nullptr, st, nullptr);
  AVDictionary* opts = nullptr;
  JobScope scope(job);
  int ret = avcodec_open2(ctx.get(), dec, &opts);
  av_dict_free(&opts);
  check(job, ret, Code::Unsupported, std::string("can't open the ") + dec->name + " decoder");
  return ctx;
}

ProgressMeter::ProgressMeter(Job& job, double duration) : job_(job), duration_(duration), start_(av_gettime_relative()) {}

void ProgressMeter::update(double time, int64_t frames, int64_t bytes, bool force) {
  time_ = std::max(time_, time);
  frames_ = frames;
  bytes_ = bytes;
  if (!job_.onProgress) return;
  int64_t now = av_gettime_relative();
  if (!force && now - last_ < static_cast<int64_t>(job_.progressInterval * 1e6)) return;
  report(time, frames, bytes, force);
}

void ProgressMeter::stage(const char* name) {
  static const char* const kOrder[] = {"decode", "graph", "encode", "mux"};
  int i = 0;
  while (i < 4 && std::strcmp(kOrder[i], name) != 0) i++;
  if (i >= 4 || i <= stageIndex_) return;
  stageIndex_ = i;
  stage_ = kOrder[i];
  if (job_.onProgress) report(time_, frames_, bytes_, false);
}

void ProgressMeter::report(double time, int64_t frames, int64_t bytes, bool force) {
  int64_t now = av_gettime_relative();
  last_ = now;
  double wall = (now - start_) / 1e6;
  Progress p;
  p.stage = stage_;
  p.time = std::max(0.0, std::max(time, time_));
  p.duration = duration_;
  p.ratio = duration_ > 0 ? std::clamp(p.time / duration_, 0.0, 1.0) : -1;
  if (duration_ <= 0 && estimate_ >= 0) {
    p.ratio = estimate_;
    p.duration = estimate_ > 0.02 ? std::max(p.time, p.time / estimate_) : 0;
  }
  if (p.ratio >= 0) {
    // 1 is the end and only the end; before it, never lower than before.
    p.ratio = force ? 1 : std::max(ratio_, std::min(p.ratio, 0.999));
    ratio_ = p.ratio;
  }
  if (force && (duration_ > 0 || estimate_ >= 0)) {
    if (duration_ <= 0) p.duration = p.time;
  }
  if (force) p.etaMs = 0;
  else if (p.ratio >= 0.01 && wall > 0.05) p.etaMs = std::max(0.0, wall * (1 - p.ratio) / p.ratio * 1000);
  p.frames = frames;
  p.fps = wall > 0 ? frames / wall : 0;
  p.speed = wall > 0 ? p.time / wall : 0;
  p.bytes = bytes;
  job_.onProgress(p);
}

const AVCodec* findEncoder(const std::string& codecIn, const std::string& hardware, AVMediaType type) {
  std::string codec = codecIn;
  for (auto& c : codec) c = static_cast<char>(std::tolower(c));
  if (codec == "h265") codec = "hevc";
  if (codec == "avc") codec = "h264";
  if (codec == "jpeg" || codec == "jpg") codec = "mjpeg";
  if (codec == "mp3") codec = "libmp3lame";

  struct Choice { const char* name; bool hw; };
  std::vector<Choice> list;
  if (codec == "h264") list = {{"h264_videotoolbox", true}, {"h264_mediacodec", true}, {"libx264", false}, {"libopenh264", false}};
  else if (codec == "hevc") list = {{"hevc_videotoolbox", true}, {"hevc_mediacodec", true}, {"libx265", false}};
  else if (codec == "vp9") list = {{"vp9_mediacodec", true}, {"libvpx-vp9", false}};
  else if (codec == "vp8") list = {{"vp8_mediacodec", true}, {"libvpx", false}};
  else if (codec == "av1") list = {{"av1_mediacodec", true}, {"libsvtav1", false}, {"libaom-av1", false}};
  else if (codec == "prores") list = {{"prores_videotoolbox", true}, {"prores_ks", false}, {"prores", false}};
  else if (codec == "opus") list = {{"libopus", false}, {"opus", false}};
  else if (codec == "vorbis") list = {{"libvorbis", false}, {"vorbis", false}};
  else if (codec == "webp") list = {{"libwebp", false}};
  else if (codec == "aac") list = {{"aac", false}, {"aac_at", false}};
  else if (codec == "pcm") list = {{"pcm_s16le", false}};

  if (list.empty()) {
    // An FFmpeg encoder name, or a codec name with one encoder.
    const AVCodec* c = avcodec_find_encoder_by_name(codec.c_str());
    if (!c) {
      const AVCodecDescriptor* d = avcodec_descriptor_get_by_name(codec.c_str());
      if (d) c = avcodec_find_encoder(d->id);
    }
    if (c && c->type != type) c = nullptr;
    return c;
  }
  for (int pass = 0; pass < 2; pass++) {
    for (const auto& ch : list) {
      bool wantHw = pass == 0;
      if (hardware == "never" && ch.hw) continue;
      if (hardware == "require" && !ch.hw) continue;
      if (hardware == "prefer" && ch.hw != wantHw) continue;
      if (hardware != "prefer" && pass == 1) continue;
      if (const AVCodec* c = avcodec_find_encoder_by_name(ch.name)) return c;
    }
  }
  return nullptr;
}

// ---------------------------------------------------------------------------
// Graphs

std::string fmtDouble(double v) {
  std::ostringstream s;
  s.precision(10);
  s << v;
  return s.str();
}

#if !defined(__EMSCRIPTEN__) || defined(__EMSCRIPTEN_PTHREADS__)
#define FFB_SLICE_POOL 1
#endif

// A filter graph's slice threads, started the first time a filter splits its
// work (transpose, flips, user filters…). FFmpeg's own pool starts them with
// the graph, and most of our graphs never use them: scaling has its own
// threads. Per job that was one idle thread per core and graph: cheap
// natively, a whole Web Worker each in the browser.
class SlicePool {
 public:
  explicit SlicePool(int threads) : threads_(threads) {}
  ~SlicePool() {
#ifdef FFB_SLICE_POOL
    {
      std::lock_guard<std::mutex> l(m_);
      stop_ = true;
    }
    start_.notify_all();
    for (auto& t : workers_) t.join();
#endif
  }

  static int execute(AVFilterContext* ctx, avfilter_action_func* func, void* arg, int* ret, int nbJobs) {
    return static_cast<SlicePool*>(ctx->graph->opaque)->run(ctx, func, arg, ret, nbJobs);
  }

 private:
  int run(AVFilterContext* ctx, avfilter_action_func* func, void* arg, int* ret, int nbJobs) {
#ifdef FFB_SLICE_POOL
    if (nbJobs > 1 && threads_ > 1) {
      if (workers_.empty())
        for (int i = 1; i < std::min(threads_, 64); i++) workers_.emplace_back([this] { loop(); });
      {
        std::lock_guard<std::mutex> l(m_);
        ctx_ = ctx;
        func_ = func;
        arg_ = arg;
        ret_ = ret;
        nbJobs_ = nbJobs;
        next_ = 0;
        busy_ = static_cast<int>(workers_.size());
        generation_++;
      }
      start_.notify_all();
      work();
      // Every worker takes part in every batch, so none is left over to grab
      // jobs of the next one.
      std::unique_lock<std::mutex> l(m_);
      done_.wait(l, [this] { return busy_ == 0; });
      return 0;
    }
#endif
    for (int j = 0; j < nbJobs; j++) {
      int r = func(ctx, arg, j, nbJobs);
      if (ret) ret[j] = r;
    }
    return 0;
  }

#ifdef FFB_SLICE_POOL
  void work() {
    for (int j; (j = next_.fetch_add(1)) < nbJobs_;) {
      int r = func_(ctx_, arg_, j, nbJobs_);
      if (ret_) ret_[j] = r;
    }
  }
  void loop() {
    uint64_t seen = 0;
    while (true) {
      {
        std::unique_lock<std::mutex> l(m_);
        start_.wait(l, [&] { return stop_ || generation_ != seen; });
        if (stop_) return;
        seen = generation_;
      }
      work();
      std::lock_guard<std::mutex> l(m_);
      if (--busy_ == 0) done_.notify_one();
    }
  }

  std::mutex m_;
  std::condition_variable start_, done_;
  std::vector<std::thread> workers_;
  AVFilterContext* ctx_ = nullptr;
  avfilter_action_func* func_ = nullptr;
  void* arg_ = nullptr;
  int* ret_ = nullptr;
  int nbJobs_ = 0;
  std::atomic<int> next_{0};
  int busy_ = 0;
  uint64_t generation_ = 0;
  bool stop_ = false;
#endif
  int threads_;
};

Graph newGraph(Job& job) {
  Graph g;
  g.graph.reset(avfilter_graph_alloc());
  if (!g.graph) throw Error(Code::Internal, "out of memory");
  // FFmpeg resolves "auto" only when it starts its own pool: as it would.
  int threads = job.threads > 0 ? job.threads : std::min(av_cpu_count() + 1, 16);
  g.graph->nb_threads = threads;
  if (threads > 1) {
    g.pool = std::make_shared<SlicePool>(threads);
    g.graph->opaque = g.pool.get();
    g.graph->execute = &SlicePool::execute;
  }
  return g;
}

Graph buildGraph(Job& job, const std::string& srcName, const std::string& srcArgs, const std::string& sinkName,
                 const std::string& chain, int colorspace, int range) {
  Graph g = newGraph(job);
  JobScope scope(job);
  int ret = avfilter_graph_create_filter(&g.src, avfilter_get_by_name(srcName.c_str()), "in", srcArgs.c_str(), nullptr, g.graph.get());
  check(job, ret, Code::Internal, "filter source (" + srcArgs + ")");
  g.sink = avfilter_graph_alloc_filter(g.graph.get(), avfilter_get_by_name(sinkName.c_str()), "out");
  if (!g.sink) throw Error(Code::Internal, "out of memory");
  if (colorspace >= 0) check(job, av_opt_set_array(g.sink, "colorspaces", AV_OPT_SEARCH_CHILDREN, 0, 1, AV_OPT_TYPE_INT, &colorspace), Code::Internal, "filter sink");
  if (range >= 0) check(job, av_opt_set_array(g.sink, "colorranges", AV_OPT_SEARCH_CHILDREN, 0, 1, AV_OPT_TYPE_INT, &range), Code::Internal, "filter sink");
  check(job, avfilter_init_dict(g.sink, nullptr), Code::Internal, "filter sink");

  AVFilterInOut* outputs = avfilter_inout_alloc();
  AVFilterInOut* inputs = avfilter_inout_alloc();
  if (!outputs || !inputs) {
    avfilter_inout_free(&inputs);
    avfilter_inout_free(&outputs);
    throw Error(Code::Internal, "out of memory");
  }
  outputs->name = av_strdup("in");
  outputs->filter_ctx = g.src;
  outputs->pad_idx = 0;
  outputs->next = nullptr;
  inputs->name = av_strdup("out");
  inputs->filter_ctx = g.sink;
  inputs->pad_idx = 0;
  inputs->next = nullptr;
  std::string desc = chain.empty() ? (srcName == "buffer" ? "null" : "anull") : chain;
  ret = avfilter_graph_parse_ptr(g.graph.get(), desc.c_str(), &inputs, &outputs, nullptr);
  avfilter_inout_free(&inputs);
  avfilter_inout_free(&outputs);
  if (ret < 0) check(job, ret, Code::InvalidArgument, "filter '" + desc + "'");
  ret = avfilter_graph_config(g.graph.get(), nullptr);
  if (ret < 0) check(job, ret, Code::InvalidArgument, "filter '" + desc + "'");
  return g;
}

std::string videoSourceArgs(const AVCodecContext* dec, AVRational tb, int pixFmt) {
  if (pixFmt < 0) pixFmt = dec->pix_fmt;
  if (dec->width <= 0 || dec->height <= 0 || pixFmt == AV_PIX_FMT_NONE)
    throw Error(Code::InvalidInput, "the video has no size or pixel format");
  if (tb.num <= 0 || tb.den <= 0) tb = AVRational{1, 90000};
  AVRational sar = dec->sample_aspect_ratio.num > 0 ? dec->sample_aspect_ratio : AVRational{1, 1};
  std::string args = "video_size=" + std::to_string(dec->width) + "x" + std::to_string(dec->height) +
                     ":pix_fmt=" + std::to_string(pixFmt) + ":time_base=" + std::to_string(tb.num) + "/" +
                     std::to_string(tb.den) + ":pixel_aspect=" + std::to_string(sar.num) + "/" + std::to_string(sar.den);
  AVColorSpace cs = safeColorSpace(dec->colorspace);
  AVColorRange range = safeColorRange(dec->color_range);
  if (cs != AVCOL_SPC_UNSPECIFIED) args += ":colorspace=" + std::to_string(cs);
  if (range != AVCOL_RANGE_UNSPECIFIED) args += ":range=" + std::to_string(range);
  // Decoders tag frames with it: a source that doesn't know it warns on every graph.
  if (dec->chroma_sample_location > AVCHROMA_LOC_UNSPECIFIED && dec->chroma_sample_location < AVCHROMA_LOC_NB)
    args += ":chroma_location=" + std::to_string(dec->chroma_sample_location);
  return args;
}

std::string audioSourceArgs(AVCodecContext* dec, AVRational tb) {
  const char* sampleFmt = av_get_sample_fmt_name(dec->sample_fmt);
  if (!sampleFmt || dec->sample_rate <= 0 || dec->ch_layout.nb_channels <= 0)
    throw Error(Code::InvalidInput, "the audio has no sample rate, channels or sample format");
  if (tb.num <= 0 || tb.den <= 0) tb = AVRational{1, dec->sample_rate};
  if (dec->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) {
    int n = dec->ch_layout.nb_channels;
    av_channel_layout_uninit(&dec->ch_layout);
    av_channel_layout_default(&dec->ch_layout, n);
  }
  char layout[128] = {0};
  av_channel_layout_describe(&dec->ch_layout, layout, sizeof layout);
  return "time_base=" + std::to_string(tb.num) + "/" + std::to_string(tb.den) + ":sample_rate=" + std::to_string(dec->sample_rate) +
         ":sample_fmt=" + sampleFmt + ":channel_layout=" + layout;
}

std::string rotationFilter(int rot) {
  if (rot == 90) return "transpose=clock";
  if (rot == 180) return "hflip,vflip";
  if (rot == 270) return "transpose=cclock";
  return "null";
}

bool isHdr(const AVCodecParameters* p) {
  return p->color_trc == AVCOL_TRC_SMPTE2084 || p->color_trc == AVCOL_TRC_ARIB_STD_B67;
}

std::string toneMapFilter() {
  return "scale=out_transfer=bt709:out_primaries=bt709:out_color_matrix=bt709:out_range=tv";
}

std::string deinterlaceFilter(const AVCodecParameters* p) {
  bool interlaced = p->field_order == AV_FIELD_TT || p->field_order == AV_FIELD_BB || p->field_order == AV_FIELD_TB ||
                    p->field_order == AV_FIELD_BT;
  return interlaced ? "bwdif=mode=send_frame:deint=interlaced" : "";
}

std::string fitFilter(int w, int h, const std::string& fit) {
  std::string W = std::to_string(w), H = std::to_string(h);
  if (fit == "cover") return "scale=" + W + ":" + H + ":force_original_aspect_ratio=increase:reset_sar=1:flags=bicubic,crop=" + W + ":" + H;
  if (fit == "fill") return "scale=" + W + ":" + H + ":flags=bicubic";
  if (fit == "contain")
    return "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease:reset_sar=1:flags=bicubic,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2:color=black";
  return "scale=" + W + ":" + H + ":flags=bicubic";
}

std::string joinFilters(const std::vector<std::string>& parts) {
  std::string out;
  for (const auto& p : parts) {
    if (p.empty()) continue;
    if (!out.empty()) out += ",";
    out += p;
  }
  return out;
}

bool seekBefore(Job& job, AVFormatContext* fmt, int stream, double seconds) {
  JobScope scope(job);
  auto seek = [&](int64_t ts) { return avformat_seek_file(fmt, -1, INT64_MIN, ts, ts, 0) >= 0; };
  int64_t target = secondsToAv(seconds);  // saturates: no overflow on hostile times
  bool video = stream >= 0 && stream < static_cast<int>(fmt->nb_streams) &&
               fmt->streams[stream]->codecpar->codec_type == AVMEDIA_TYPE_VIDEO &&
               !(fmt->streams[stream]->disposition & AV_DISPOSITION_ATTACHED_PIC);
  if (!video) return seek(target);
  AVStream* st = fmt->streams[stream];
  int64_t first = fmt->start_time != AV_NOPTS_VALUE ? fmt->start_time : 0;
  // Within a second of the start, decoding from the start is cheap, and the
  // only way for inputs that can't seek back once read (a single image file).
  if (target - first < AV_TIME_BASE) return true;
  PacketPtr pkt = makePacket();
  // The first keyframe of `stream` from the current position, in seconds; NAN if none.
  auto firstKey = [&]() {
    for (int n = 0; n < 100000; n++) {
      if (av_read_frame(fmt, pkt.get()) < 0) break;
      bool hit = pkt->stream_index == stream && (pkt->flags & AV_PKT_FLAG_KEY);
      double t = hit ? toSeconds(pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts, st->time_base) : NAN;
      av_packet_unref(pkt.get());
      if (hit) return t;
    }
    return static_cast<double>(NAN);
  };
  // MPEG-TS (and other formats FFmpeg searches by timestamp) index every
  // packet as a keyframe, so a seek can land just past the keyframe that the
  // target needs. Step back until the first keyframe is at or before it.
  double back = 0;
  for (int attempt = 0; attempt < 12; attempt++) {
    int64_t ts = std::max(first, target - static_cast<int64_t>(back * AV_TIME_BASE));
    if (!seek(ts)) {
      // A failed seek may still have read ahead (the generic seek of image
      // pipes reads to build its index): go back to the start if possible.
      if (!seek(first) && !(fmt->iformat->flags & AVFMT_NO_BYTE_SEEK)) avformat_seek_file(fmt, -1, 0, 0, 0, AVSEEK_FLAG_BYTE);
      return false;
    }
    double key = firstKey();
    if (std::isfinite(key) && key <= seconds + 1e-3) return seek(ts);
    if (ts == first) {
      if (!std::isfinite(key)) return seek(ts);  // no keyframe at all: nothing better to find
      // Even the start lands past it: back to the first byte, where the format allows.
      if (!(fmt->iformat->flags & AVFMT_NO_BYTE_SEEK) && avformat_seek_file(fmt, -1, 0, 0, 0, AVSEEK_FLAG_BYTE) >= 0) return true;
      return seek(ts);
    }
    // Past the target's keyframe, or past the last one (the target is near the end).
    back = std::max(back * 2, std::isfinite(key) ? std::max(1.0, key - seconds) : 1.0);
  }
  return seek(first);
}

void discardOthers(AVFormatContext* fmt, std::initializer_list<int> keep) {
  for (unsigned i = 0; i < fmt->nb_streams; i++) {
    bool k = false;
    for (int x : keep) k |= x == static_cast<int>(i);
    fmt->streams[i]->discard = k ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
  }
}

std::string pixFmtName(int f) {
  const char* n = av_get_pix_fmt_name(static_cast<AVPixelFormat>(f));
  return n ? n : "";
}
std::string sampleFmtName(int f) {
  const char* n = av_get_sample_fmt_name(static_cast<AVSampleFormat>(f));
  return n ? n : "";
}
std::string channelLayoutName(const AVChannelLayout& l) {
  char buf[128] = {0};
  if (av_channel_layout_describe(&l, buf, sizeof buf) < 0) return "";
  return buf;
}

std::string ffmpegVersion() { return av_version_info(); }

}  // namespace ffb
