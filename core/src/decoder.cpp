// Video decoding in hardware where the platform has it, software otherwise.
//
// Apple: FFmpeg's VideoToolbox hwaccel on the software decoder; frames are
// copied out of their CVPixelBuffers (NV12 / P010) for the filter graph.
// Android: FFmpeg's MediaCodec decoders (h264_mediacodec…), which hand over
// frames in system memory. Anything else decodes in software.
//
// The contract callers rely on: frames come out in one pixel format, fixed
// when the decoder opens, so the filter graph built before the first frame
// never sees a change. And a hardware failure never fails the job under
// "prefer": the software decoder takes over at the last keyframe and the
// frames already delivered are dropped, so the output has the same frames at
// the same times as a software decode.

#include "internal.hpp"

#include <mutex>
#include <set>

extern "C" {
#include <libavutil/hwcontext.h>
}

namespace ffb {

namespace {

// Platform decoders that stalled in this process, by codec, pixel format and
// size class: later streams like them go straight to software rather than
// waiting out the watchdog again. Never destroyed (jobs may run during exit).
std::mutex& stuckMutex() {
  static auto* m = new std::mutex;
  return *m;
}
std::set<std::string>& stuckDecoders() {
  static auto* s = new std::set<std::string>;
  return *s;
}
std::string stuckKey(const std::string& name, const AVCodecParameters* p) {
  bool big = static_cast<int64_t>(p->width) * p->height > 1920 * 1088;
  return name + ":" + std::to_string(p->format) + (big ? ":uhd" : ":hd");
}

constexpr size_t kMaxGopBytes = 96u << 20;  // compressed bytes kept for a fallback

/// 4:2:0 at 8 or 10 bits: what phones shoot and what every hardware decoder
/// takes. Its semi-planar twin is what VideoToolbox and MediaCodec give back.
int semiPlanarFor(int fmt) {
  const AVPixFmtDescriptor* d = av_pix_fmt_desc_get(static_cast<AVPixelFormat>(fmt));
  if (!d || (d->flags & (AV_PIX_FMT_FLAG_HWACCEL | AV_PIX_FMT_FLAG_ALPHA | AV_PIX_FMT_FLAG_RGB))) return -1;
  if (d->log2_chroma_w != 1 || d->log2_chroma_h != 1 || d->nb_components != 3) return -1;
  int depth = d->comp[0].depth;
  if (depth == 8) return AV_PIX_FMT_NV12;
  if (depth == 10) return AV_PIX_FMT_P010LE;
  return -1;
}

void configure(Job& job, AVCodecContext* ctx, AVStream* st, int64_t maxPixels) {
  check(job, avcodec_parameters_to_context(ctx, st->codecpar), Code::Internal, "decoder parameters");
  ctx->pkt_timebase = st->time_base;
  if (maxPixels > 0) ctx->max_pixels = maxPixels;
  ctx->thread_count = job.threads;
  ctx->thread_type = FF_THREAD_FRAME | FF_THREAD_SLICE;
  if (st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO) ctx->framerate = av_guess_frame_rate(nullptr, st, nullptr);
}

const AVCodec* softwareDecoder(AVCodecID id) {
  const AVCodec* dec = nullptr;
  if (id == AV_CODEC_ID_AV1) dec = avcodec_find_decoder_by_name("libdav1d");
  if (!dec) {
    // The first registered decoder for the id that isn't a hardware wrapper.
    void* it = nullptr;
    while (const AVCodec* c = av_codec_iterate(&it)) {
      if (c->id != id || !av_codec_is_decoder(c)) continue;
      if (c->capabilities & AV_CODEC_CAP_HARDWARE) continue;
      dec = c;
      break;
    }
  }
  return dec;
}

/// Hardware frames are only for formats of this pixel layout, and pictures
/// the platform decoders take (8K at most).
bool hardwareCandidate(const AVStream* st, int64_t maxPixels) {
  const AVCodecParameters* p = st->codecpar;
  if (p->codec_type != AVMEDIA_TYPE_VIDEO || p->width <= 0 || p->height <= 0) return false;
  if (st->disposition & AV_DISPOSITION_ATTACHED_PIC) return false;
  if (semiPlanarFor(p->format) < 0) return false;
  if (static_cast<int64_t>(p->width) * p->height > 8192LL * 4320) return false;
  // Over the limit: the software decoder refuses it with the right error.
  if (maxPixels > 0 && static_cast<int64_t>(p->width) * p->height > maxPixels) return false;
  return true;
}

}  // namespace

HwDecode parseHwDecode(const json& o) {
  if (!o.is_object() || !o.contains("decode") || o["decode"].is_null()) return HwDecode::Prefer;
  const json& d = o["decode"];
  if (!d.is_object()) throw Error(Code::InvalidArgument, "option 'decode' must be an object");
  std::string h = opt<std::string>(d, "hardware", "prefer");
  if (h == "prefer") return HwDecode::Prefer;
  if (h == "require") return HwDecode::Require;
  if (h == "off" || h == "never") return HwDecode::Off;
  throw Error(Code::InvalidArgument, "decode.hardware must be \"prefer\", \"require\" or \"off\"");
}

HwDecodeTest parseHwDecodeTest(const json& o) {
  HwDecodeTest t;
  if (!o.is_object() || !o.contains("decode") || !o["decode"].is_object()) return t;
  t.failAfter = std::max(0, opt<int>(o["decode"], "testFailAfter", 0));
  t.stallAfter = std::max(0, opt<int>(o["decode"], "testStallAfter", 0));
  return t;
}

int decoderPickFormat(AVCodecContext* c, const int* fmts) {
  auto* self = static_cast<Decoder*>(c->opaque);
  for (const int* p = fmts; *p != AV_PIX_FMT_NONE; p++)
    if (self && *p == self->hwFmt_) return *p;
  // No hardware (or its setup failed): the first software format.
  for (const int* p = fmts; *p != AV_PIX_FMT_NONE; p++) {
    const AVPixFmtDescriptor* d = av_pix_fmt_desc_get(static_cast<AVPixelFormat>(*p));
    if (d && !(d->flags & AV_PIX_FMT_FLAG_HWACCEL)) return *p;
  }
  return AV_PIX_FMT_NONE;
}

static AVPixelFormat pickFormat(AVCodecContext* c, const AVPixelFormat* fmts) {
  return static_cast<AVPixelFormat>(decoderPickFormat(c, reinterpret_cast<const int*>(fmts)));
}

Decoder::Decoder(Job& job, AVStream* st, HwDecode hw, int64_t maxPixels)
    : job_(job), st_(st), mode_(hw), maxPixels_(maxPixels), tmp_(makeFrame()) {
  bool video = st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO;
  if (video && mode_ != HwDecode::Off && hardwareCandidate(st, maxPixels) && openHardware()) {
    outFmt_ = semiPlanarFor(st->codecpar->format);
    return;
  }
  if (video && mode_ == HwDecode::Require)
    throw Error(Code::Unsupported, std::string("no hardware ") + avcodec_get_name(st->codecpar->codec_id) + " decoder for this video on this device");
  openSoftware();
  outFmt_ = video ? ctx_->pix_fmt : -1;
}

Decoder::~Decoder() {
  ctx_.reset();
  av_buffer_unref(&device_);
  av_buffer_pool_uninit(&pool_);  // freed once the last frame from it is
}

bool Decoder::poolFrame(AVFrame* f, int fmt, int w, int h) {
  constexpr int kAlign = 64;
  if (!pool_ || poolFmt_ != fmt || poolW_ != w || poolH_ != h) {
    av_buffer_pool_uninit(&pool_);
    int size = av_image_get_buffer_size(static_cast<AVPixelFormat>(fmt), w, h, kAlign);
    if (size <= 0) return false;
    pool_ = av_buffer_pool_init(static_cast<size_t>(size) + kAlign, nullptr);
    if (!pool_) return false;
    poolFmt_ = fmt;
    poolW_ = w;
    poolH_ = h;
  }
  f->buf[0] = av_buffer_pool_get(pool_);
  if (!f->buf[0]) return false;
  f->format = fmt;
  f->width = w;
  f->height = h;
  uint8_t* base = reinterpret_cast<uint8_t*>(FFALIGN(reinterpret_cast<uintptr_t>(f->buf[0]->data), kAlign));
  if (av_image_fill_arrays(f->data, f->linesize, base, static_cast<AVPixelFormat>(fmt), w, h, kAlign) < 0) return false;
  f->extended_data = f->data;
  return true;
}

void Decoder::openSoftware() {
  const AVCodec* dec = softwareDecoder(st_->codecpar->codec_id);
  if (!dec) {
    throw Error(Code::Unsupported, std::string("this build has no decoder for ") + avcodec_get_name(st_->codecpar->codec_id));
  }
  CodecPtr ctx(avcodec_alloc_context3(dec));
  if (!ctx) throw Error(Code::Internal, "out of memory");
  configure(job_, ctx.get(), st_, maxPixels_);
  if (ctx_) ctx->skip_frame = ctx_->skip_frame;
  JobScope scope(job_);
  int ret = avcodec_open2(ctx.get(), dec, nullptr);
  check(job_, ret, Code::Unsupported, std::string("can't open the ") + dec->name + " decoder");
  ctx_ = std::move(ctx);
  hw_ = false;
  hwFmt_ = -1;
}

bool Decoder::openHardware() {
  JobScope scope(job_);
  const AVCodecID id = st_->codecpar->codec_id;
  // Android: MediaCodec, as its own decoder.
  std::string mc = std::string(avcodec_get_name(id)) + "_mediacodec";
  bool stuck;
  {
    std::lock_guard<std::mutex> l(stuckMutex());
    stuck = stuckDecoders().count(stuckKey(mc, st_->codecpar)) > 0;
  }
  if (stuck) job_.log(AV_LOG_VERBOSE, "[muxen] " + mc + " stalled earlier on such a stream: decoding in software");
  else if (const AVCodec* dec = avcodec_find_decoder_by_name(mc.c_str())) {
    CodecPtr ctx(avcodec_alloc_context3(dec));
    if (!ctx) throw Error(Code::Internal, "out of memory");
    configure(job_, ctx.get(), st_, maxPixels_);
    AVDictionary* o = nullptr;
    // Frames to system memory, not to a Surface.
    int ret = avcodec_open2(ctx.get(), dec, &o);
    av_dict_free(&o);
    if (ret >= 0) {
      ctx_ = std::move(ctx);
      hw_ = true;
      hwFmt_ = -1;
      return true;
    }
    job_.log(AV_LOG_VERBOSE, std::string("[muxen] ") + mc + " didn't open (" + averrString(ret) + "): decoding in software");
  }
  // Apple: the software decoder with the VideoToolbox hwaccel.
  const AVCodec* dec = softwareDecoder(id);
  if (!dec) return false;
  for (int i = 0;; i++) {
    const AVCodecHWConfig* cfg = avcodec_get_hw_config(dec, i);
    if (!cfg) break;
    if (!(cfg->methods & AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX) || cfg->device_type != AV_HWDEVICE_TYPE_VIDEOTOOLBOX) continue;
    AVBufferRef* device = nullptr;
    int ret = av_hwdevice_ctx_create(&device, cfg->device_type, nullptr, nullptr, 0);
    if (ret < 0) {
      job_.log(AV_LOG_VERBOSE, std::string("[muxen] no ") + av_hwdevice_get_type_name(cfg->device_type) + " device: " + averrString(ret));
      continue;
    }
    CodecPtr ctx(avcodec_alloc_context3(dec));
    if (!ctx) { av_buffer_unref(&device); throw Error(Code::Internal, "out of memory"); }
    configure(job_, ctx.get(), st_, maxPixels_);
    ctx->hw_device_ctx = av_buffer_ref(device);
    ctx->opaque = this;
    ctx->get_format = pickFormat;
    // VideoToolbox decodes one picture at a time; frame threads only add copies.
    ctx->thread_count = 1;
    hwFmt_ = cfg->pix_fmt;
    ret = avcodec_open2(ctx.get(), dec, nullptr);
    if (ret < 0) {
      av_buffer_unref(&device);
      hwFmt_ = -1;
      job_.log(AV_LOG_VERBOSE, std::string("[muxen] the hardware decoder didn't open: ") + averrString(ret));
      continue;
    }
    ctx_ = std::move(ctx);
    device_ = device;
    hw_ = true;
    return true;
  }
  return false;
}

std::string Decoder::name() const {
  if (!ctx_) return "";
  std::string n = ctx_->codec->name;
  if (hw_ && hwFmt_ >= 0) n += "_videotoolbox";
  return n;
}

json Decoder::info() const {
  json j = json::object();
  j["decoder"] = name();
  j["hardware"] = hw_;
  j["fellBack"] = fellBack_;
  return j;
}

void Decoder::remember(const AVPacket* pkt) {
  if (!hw_ || mode_ != HwDecode::Prefer || !pkt) return;
  if (pkt->flags & AV_PKT_FLAG_KEY) {
    gop_.clear();
    gopBytes_ = 0;
    gopOverflow_ = false;
  }
  if (gopOverflow_) return;
  if (gopBytes_ + pkt->size > kMaxGopBytes) {
    // A GOP this long: a fallback now resumes at the next keyframe.
    gop_.clear();
    gopBytes_ = 0;
    gopOverflow_ = true;
    return;
  }
  PacketPtr c(av_packet_clone(pkt));
  if (!c) throw Error(Code::Internal, "out of memory");
  gopBytes_ += pkt->size;
  gop_.push_back(std::move(c));
}

void Decoder::fallback(const std::string& why) {
  if (mode_ == HwDecode::Require) throw Error(Code::Unsupported, "the hardware decoder failed: " + why);
  job_.log(AV_LOG_WARNING, "[muxen] the hardware decoder " + name() + " failed (" + why + "): decoding in software");
  dropUntil_ = lastTs_;
  fellBack_ = true;
  openSoftware();
  waitSince_ = 0;
  sinceFrame_ = 0;
  av_buffer_unref(&device_);
  // Decode again from the last keyframe; what was delivered is dropped.
  std::vector<PacketPtr> replay = std::move(gop_);
  gop_.clear();
  gopBytes_ = 0;
  for (auto& p : replay) {
    while (true) {
      int r;
      {
        JobScope scope(job_);
        r = avcodec_send_packet(ctx_.get(), p.get());
      }
      if (r != AVERROR(EAGAIN)) break;
      // Full: move its frames aside, then send again.
      while (true) {
        FramePtr f = makeFrame();
        int g = pull(f.get());
        if (g < 0) break;
        pending_.push_back(std::move(f));
      }
    }
  }
  if (eofSent_) {
    JobScope scope(job_);
    avcodec_send_packet(ctx_.get(), nullptr);
  }
}

int Decoder::send(const AVPacket* pkt) {
  if (!pkt) eofSent_ = true;
  remember(pkt);
  int r;
  while (true) {
    {
      JobScope scope(job_);
      r = avcodec_send_packet(ctx_.get(), pkt);
    }
    if (r != AVERROR(EAGAIN)) break;
    // The codec wants its output read before more input (MediaCodec's
    // decoders): set its frames aside for receive(), then send again. A
    // packet refused here used to be dropped, and the end of the stream with it.
    if (job_.cancelled()) return AVERROR_EXIT;
    bool wasHw = hw_;
    FramePtr f = makeFrame();
    int q = pull(f.get());
    if (wasHw && fellBack_ && !hw_) {
      // Fell back to software meanwhile: the replay sent this packet too.
      if (q == 0) pending_.insert(pending_.begin(), std::move(f));
      return 0;
    }
    if (q == 0) {
      pending_.push_back(std::move(f));
    } else if (q == AVERROR(EAGAIN)) {
      // Neither in nor out: busy, or stuck.
      if (hw_ && stalled()) {
        markStuck();
        fallback("it stopped taking packets and giving frames");
        return 0;
      }
      av_usleep(1000);
    } else {
      return q;
    }
  }
  if (r >= 0 && hw_ && pkt) {
    waitSince_ = 0;
    if (++sinceFrame_ > kStallPackets) {
      markStuck();
      fallback("no frame after " + std::to_string(kStallPackets) + " packets");
      return 0;
    }
  }
  if (r < 0 && r != AVERROR(EAGAIN) && r != AVERROR_EOF && hw_ && !job_.cancelled()) {
    fallback("sending a packet: " + averrString(r));
    return 0;  // the packet went in with the replay
  }
  return r;
}

/// One frame from the codec, in system memory and outputFormat(), or < 0.
/// Frames at or before dropUntil_ (delivered before a fallback) are skipped.
int Decoder::pull(AVFrame* out) {
  while (true) {
    if (hw_ && test.stallAfter > 0 && hwFrames_ >= test.stallAfter) {
      return AVERROR(EAGAIN);  // a stall injected by decode.testStallAfter: no frame comes out
    }
    if (hw_ && test.failAfter > 0 && hwFrames_ >= test.failAfter) {
      fallback("a failure injected by decode.testFailAfter");
      if (!pending_.empty()) {
        av_frame_move_ref(out, pending_.front().get());
        pending_.erase(pending_.begin());
        return 0;
      }
    }
    int r;
    {
      JobScope scope(job_);
      r = avcodec_receive_frame(ctx_.get(), out);
    }
    if (r < 0) {
      if (r != AVERROR(EAGAIN) && r != AVERROR_EOF && hw_ && !job_.cancelled()) {
        fallback("decoding: " + averrString(r));
        if (!pending_.empty()) {
          av_frame_move_ref(out, pending_.front().get());
          pending_.erase(pending_.begin());
          return 0;
        }
        continue;
      }
      return r;
    }
    if (hw_ && !seenFrame_) {
      seenFrame_ = true;
      // FFmpeg drops to software itself when the hwaccel can't start.
      if (hwFmt_ >= 0 && out->format != hwFmt_) {
        if (mode_ == HwDecode::Require) throw Error(Code::Unsupported, "the hardware decoder couldn't start for this video");
        job_.log(AV_LOG_VERBOSE, "[muxen] the hardware decoder couldn't start: decoding in software");
        hw_ = false;
        fellBack_ = true;
        gop_.clear();
      }
    }
    if (hwFmt_ >= 0 && out->format == hwFmt_) {
      av_frame_unref(tmp_.get());
      int t;
      {
        JobScope scope(job_);
        auto* frames = out->hw_frames_ctx ? reinterpret_cast<AVHWFramesContext*>(out->hw_frames_ctx->data) : nullptr;
        if (frames) poolFrame(tmp_.get(), frames->sw_format, out->width, out->height);
        t = av_hwframe_transfer_data(tmp_.get(), out, 0);
        if (t >= 0) t = av_frame_copy_props(tmp_.get(), out);
      }
      if (t < 0) {
        av_frame_unref(out);
        fallback("copying a frame: " + averrString(t));
        continue;
      }
      av_frame_unref(out);
      av_frame_move_ref(out, tmp_.get());
    }
    int64_t ts = out->best_effort_timestamp != AV_NOPTS_VALUE ? out->best_effort_timestamp : out->pts;
    if (dropUntil_ != INT64_MIN && ts != AV_NOPTS_VALUE && ts <= dropUntil_) {
      av_frame_unref(out);
      continue;
    }
    if (out->format != outFmt_ && outFmt_ >= 0 && st_->codecpar->codec_type == AVMEDIA_TYPE_VIDEO) {
      // A decoder that gives another layout than promised (MediaCodec's
      // planar buffers, software after a fallback): convert.
      SwsContext* s = sws_getCachedContext(sws_.release(), out->width, out->height, static_cast<AVPixelFormat>(out->format), out->width,
                                           out->height, static_cast<AVPixelFormat>(outFmt_), SWS_BICUBIC, nullptr, nullptr, nullptr);
      sws_.reset(s);
      if (!s) throw Error(Code::Internal, "can't convert the decoder's frames");
      av_frame_unref(tmp_.get());
      tmp_->format = outFmt_;
      tmp_->width = out->width;
      tmp_->height = out->height;
      check(job_, av_frame_get_buffer(tmp_.get(), 0), Code::Internal, "frame buffer");
      check(job_, av_frame_copy_props(tmp_.get(), out), Code::Internal, "frame properties");
      sws_scale(s, out->data, out->linesize, 0, out->height, tmp_->data, tmp_->linesize);
      av_frame_unref(out);
      av_frame_move_ref(out, tmp_.get());
    }
    if (ts != AV_NOPTS_VALUE) lastTs_ = std::max(lastTs_, ts);
    if (hw_) hwFrames_++;
    sinceFrame_ = 0;
    waitSince_ = 0;
    return 0;
  }
}

void Decoder::flush() {
  {
    JobScope scope(job_);
    avcodec_flush_buffers(ctx_.get());
  }
  gop_.clear();
  gopBytes_ = 0;
  gopOverflow_ = false;
  pending_.clear();
  eofSent_ = false;
  lastTs_ = INT64_MIN;
  dropUntil_ = INT64_MIN;
  waitSince_ = 0;
  sinceFrame_ = 0;
}

int Decoder::receive(AVFrame* out) {
  if (!pending_.empty()) {
    av_frame_move_ref(out, pending_.front().get());
    pending_.erase(pending_.begin());
    int64_t ts = out->best_effort_timestamp != AV_NOPTS_VALUE ? out->best_effort_timestamp : out->pts;
    if (ts != AV_NOPTS_VALUE) lastTs_ = std::max(lastTs_, ts);
    return 0;
  }
  while (true) {
    int r = pull(out);
    // Draining a platform decoder: its last frames may still be on the way.
    if (r == AVERROR(EAGAIN) && eofSent_ && hw_ && !job_.cancelled()) {
      if (stalled()) {
        markStuck();
        fallback("it never finished the stream");
        if (!pending_.empty()) return receive(out);
        continue;
      }
      av_usleep(1000);
      continue;
    }
    // Ended with packets taken since its last frame and never shown (the
    // emulator's MediaCodec does so with a one-frame clip): software decodes
    // the rest. A false alarm costs one keyframe interval, same output.
    if (r == AVERROR_EOF && hw_ && sinceFrame_ > 0 && !job_.cancelled()) {
      markStuck();
      fallback("it ended the stream " + std::to_string(sinceFrame_) + " packet(s) short");
      if (!pending_.empty()) return receive(out);
      continue;
    }
    return r;
  }
}

void Decoder::markStuck() {
  if (test.stallAfter > 0 || hwFmt_ >= 0) return;  // an injected stall; VideoToolbox isn't remembered
  std::lock_guard<std::mutex> l(stuckMutex());
  stuckDecoders().insert(stuckKey(ctx_->codec->name, st_->codecpar));
}

bool Decoder::stalled() {
  int64_t now = av_gettime_relative();
  if (waitSince_ == 0) waitSince_ = now;
  return now - waitSince_ > kStallUs;
}

}  // namespace ffb
