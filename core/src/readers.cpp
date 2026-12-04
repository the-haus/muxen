// Readers: decoded video frames or audio samples, pulled one at a time.
// The TS layer wraps next() as an async iterator; nothing is read ahead
// beyond what the decoder needs, so a consumer that stops early stops the work.

#include "internal.hpp"

namespace ffb {

namespace {

class StreamReader : public Reader {
 public:
  StreamReader(Job& job, const Input& input, AVMediaType type, const json& o)
      : job_(job), in_(job, input, true), type_(type) {
    idx_ = in_.bestStream(type, opt<int>(o, "stream", -1));
    if (idx_ < 0) throw Error(Code::NoStream, type == AVMEDIA_TYPE_VIDEO ? "the input has no video" : "the input has no audio");
    st_ = in_.fmt->streams[idx_];
    discardOthers(in_.fmt, {idx_});
    // Hardware for video; keyframes only decode in software (MediaCodec
    // can't skip the frames between).
    HwDecode hw = type == AVMEDIA_TYPE_VIDEO && !opt<bool>(o, "keyframesOnly", false) ? parseHwDecode(o) : HwDecode::Off;
    dec_ = std::make_unique<Decoder>(job, st_, hw);
    dec_->test = parseHwDecodeTest(o);
    base_ = in_.fmt->start_time != AV_NOPTS_VALUE ? static_cast<double>(in_.fmt->start_time) / AV_TIME_BASE : 0;
    start_ = optTime(o, "start");
    end_ = optTime(o, "end");
    if (auto d = optTime(o, "duration")) end_ = start_.value_or(0) + *d;
    checkRange(start_, end_);
    if (start_ && *start_ > 0) {
      seekBefore(job_, in_.fmt, idx_, base_ + *start_);
    }
  }

  std::optional<Frame> next() override {
    JobScope scope(job_);
    while (true) {
      job_.throwIfCancelled();
      if (graph_.graph) {
        int r = av_buffersink_get_frame(graph_.sink, out_.get());
        if (r >= 0) {
          Frame f = convert(out_.get(), av_buffersink_get_time_base(graph_.sink));
          av_frame_unref(out_.get());
          return f;
        }
        if (r == AVERROR_EOF) return std::nullopt;
        if (r != AVERROR(EAGAIN)) check(job_, r, Code::Internal, "filtering");
        // The decoder is drained and the graph has its EOF: EAGAIN now means
        // it holds nothing more. Done.
        if (drained_) return std::nullopt;
      }
      if (drained_) return std::nullopt;
      // Decode one more frame into the graph.
      int r = dec_->receive(frame_.get());
      if (r >= 0) {
        frame_->pts = frame_->best_effort_timestamp;
        if (!graph_.graph) graph_ = buildGraph(job_, type_ == AVMEDIA_TYPE_VIDEO ? "buffer" : "abuffer", sourceArgs(), type_ == AVMEDIA_TYPE_VIDEO ? "buffersink" : "abuffersink", chain());
        configureSink();
        check(job_, av_buffersrc_add_frame_flags(graph_.src, frame_.get(), AV_BUFFERSRC_FLAG_KEEP_REF), Code::Internal, "filter input");
        av_frame_unref(frame_.get());
        continue;
      }
      if (r != AVERROR_EOF && r != AVERROR(EAGAIN)) {
        job_.log(AV_LOG_WARNING, "[muxen] decode error: " + averrString(r));
        // While draining, a decoder may report an error and still hold frames:
        // keep asking, a bounded number of times.
        if (sentEof_ && ++drainErrors_ < 64) continue;
      }
      if (r == AVERROR_EOF || sentEof_) {
        // The end of the input. However we got here, the graph gets its EOF:
        // without it, its sink answers EAGAIN for ever.
        drained_ = true;
        if (graph_.graph) (void)av_buffersrc_add_frame(graph_.src, nullptr);
        continue;
      }
      // Feed a packet.
      int ret = av_read_frame(in_.fmt, pkt_.get());
      if (ret < 0) {
        if (job_.cancelled()) throw Error(Code::Aborted, "aborted");
        dec_->send(nullptr);
        sentEof_ = true;
        continue;
      }
      if (pkt_->stream_index == idx_) {
        // Frames before `start` are trimmed away: don't decode the ones nothing refers to.
        if (type_ == AVMEDIA_TYPE_VIDEO && start_ && *start_ > 0 && dec_->get()->skip_frame != AVDISCARD_NONKEY)
          skipNonRefBefore(dec_->get(), pkt_.get(), st_, base_ + *start_ - 0.5);
        dec_->send(pkt_.get());
      }
      av_packet_unref(pkt_.get());
    }
  }

 protected:
  Job& job_;
  InputFile in_;
  AVMediaType type_;
  int idx_ = -1;
  AVStream* st_ = nullptr;
  DecoderPtr dec_;
  Graph graph_;
  FramePtr frame_ = makeFrame();
  FramePtr out_ = makeFrame();
  PacketPtr pkt_ = makePacket();
  bool sentEof_ = false, drained_ = false, sinkConfigured_ = false;
  int drainErrors_ = 0;
  double base_ = 0;
  std::optional<double> start_, end_;

  std::string trimFilter(const char* name) const {
    std::vector<std::string> f;
    if (start_ || end_) {
      std::string t = std::string(name) + "=start=" + fmtDouble(base_ + start_.value_or(0));
      if (end_) t += ":end=" + fmtDouble(base_ + *end_);
      f.push_back(t);
    }
    // Times reported from the start of the input, whatever its clock.
    f.push_back(std::string(type_ == AVMEDIA_TYPE_VIDEO ? "setpts" : "asetpts") + "=PTS-" + fmtDouble(base_) + "/TB");
    return joinFilters(f);
  }
  virtual std::string sourceArgs() = 0;
  virtual std::string chain() = 0;
  virtual void configureSink() {}
  virtual Frame convert(AVFrame* f, AVRational tb) = 0;
};

// ---------------------------------------------------------------------------

class FrameReader final : public StreamReader {
 public:
  FrameReader(Job& job, const Input& input, const json& o) : StreamReader(job, input, AVMEDIA_TYPE_VIDEO, o) {
    std::string pf = opt<std::string>(o, "pixelFormat", "rgba");
    pix_ = av_get_pix_fmt(pf.c_str());
    if (pix_ == AV_PIX_FMT_NONE) throw Error(Code::InvalidArgument, "unknown pixelFormat '" + pf + "'");
    fps_ = optNumber(o, "fps", 1e-3, 1000);
    if (opt<bool>(o, "keyframesOnly", false)) dec_->get()->skip_frame = AVDISCARD_NONKEY;
    int rot = opt<bool>(o, "autoRotate", true) ? InputFile::rotation(st_) : 0;
    rotation_ = rot;
    int sw = dec_->get()->width, sh = dec_->get()->height;
    if (sw <= 0 || sh <= 0) throw Error(Code::InvalidInput, "the video has no size");
    AVRational sar = av_guess_sample_aspect_ratio(in_.fmt, st_, nullptr);
    sw = displayWidth(sw, sar);
    if (rot == 90 || rot == 270) std::swap(sw, sh);
    double w = sw, h = sh;
    // 0 means "not given", as before.
    int W = optInt(o, "width", 0, kMaxDimension).value_or(0);
    int H = optInt(o, "height", 0, kMaxDimension).value_or(0);
    int maxSize = optInt(o, "maxSize", 0, INT32_MAX).value_or(0);
    int maxW = optInt(o, "maxWidth", 0, INT32_MAX).value_or(maxSize);
    int maxH = optInt(o, "maxHeight", 0, INT32_MAX).value_or(maxSize);
    fit_ = opt<std::string>(o, "fit", "inside");
    if (W && H) {
      if (fit_ == "inside") { double s = std::min(W / w, H / h); w *= s; h *= s; }
      else { w = W; h = H; }
    } else if (W) { h = h * W / w; w = W; }
    else if (H) { w = w * H / h; h = H; }
    double s = 1;
    if (maxW > 0 && w > maxW) s = std::min(s, maxW / w);
    if (maxH > 0 && h > maxH) s = std::min(s, maxH / h);
    // An extreme aspect ratio can still scale one side past the maximum.
    width_ = static_cast<int>(std::clamp(std::round(w * s), 1.0, static_cast<double>(kMaxDimension)));
    height_ = static_cast<int>(std::clamp(std::round(h * s), 1.0, static_cast<double>(kMaxDimension)));
    AVRational fr = av_guess_frame_rate(in_.fmt, st_, nullptr);
    srcFps_ = fr.num > 0 && fr.den > 0 ? av_q2d(fr) : 0;
  }

  std::string info() override {
    json j = json::object();
    j["width"] = width_;
    j["height"] = height_;
    j["pixelFormat"] = av_get_pix_fmt_name(pix_);
    j["frameRate"] = fps_ ? json(*fps_) : srcFps_ > 0 ? json(srcFps_) : json(nullptr);
    j["rotation"] = rotation_;
    j["duration"] = in_.duration() > 0 ? json(in_.duration()) : json(nullptr);
    j["stream"] = idx_;
    j["decoder"] = dec_->info();
    return dumpJson(j);
  }

 private:
  AVPixelFormat pix_;
  std::optional<double> fps_;
  double srcFps_ = 0;
  int width_ = 0, height_ = 0, rotation_ = 0;
  std::string fit_;

  std::string sourceArgs() override { return videoSourceArgs(dec_->get(), st_->time_base, dec_->outputFormat()); }
  std::string chain() override {
    std::vector<std::string> f{trimFilter("trim"), deinterlaceFilter(st_->codecpar)};
    const AVPixFmtDescriptor* d = av_pix_fmt_desc_get(pix_);
    if (isHdr(st_->codecpar) && d && d->comp[0].depth <= 8) f.push_back(toneMapFilter());  // 8-bit frames are SDR
    if (rotation_) f.push_back(rotationFilter(rotation_));
    f.push_back(fitFilter(width_, height_, fit_ == "inside" ? "fill" : fit_));
    f.push_back("setsar=1");
    if (fps_) f.push_back("fps=" + fmtDouble(*fps_));
    f.push_back(std::string("format=") + av_get_pix_fmt_name(pix_));
    return joinFilters(f);
  }
  Frame convert(AVFrame* f, AVRational tb) override {
    Frame out;
    out.time = f->pts == AV_NOPTS_VALUE ? 0 : f->pts * av_q2d(tb);
    out.duration = f->duration > 0 ? f->duration * av_q2d(tb) : (fps_ ? 1.0 / *fps_ : srcFps_ > 0 ? 1.0 / srcFps_ : 0);
    out.width = f->width;
    out.height = f->height;
    out.keyframe = (f->flags & AV_FRAME_FLAG_KEY) != 0;
    out.format = av_get_pix_fmt_name(static_cast<AVPixelFormat>(f->format));
    int size = av_image_get_buffer_size(static_cast<AVPixelFormat>(f->format), f->width, f->height, 1);
    if (size < 0) check(job_, size, Code::Internal, "frame size");
    out.data.resize(size);
    av_image_copy_to_buffer(out.data.data(), size, f->data, f->linesize, static_cast<AVPixelFormat>(f->format), f->width, f->height, 1);
    // Plane offsets in the packed buffer.
    int linesizes[4] = {0};
    av_image_fill_linesizes(linesizes, static_cast<AVPixelFormat>(f->format), f->width);
    const AVPixFmtDescriptor* d = av_pix_fmt_desc_get(static_cast<AVPixelFormat>(f->format));
    int offset = 0;
    int planes = av_pix_fmt_count_planes(static_cast<AVPixelFormat>(f->format));
    for (int p = 0; p < planes; p++) {
      out.planes.push_back(offset);
      int h = (p == 1 || p == 2) && d ? AV_CEIL_RSHIFT(f->height, d->log2_chroma_h) : f->height;
      offset += linesizes[p] * h;
    }
    return out;
  }
};

// ---------------------------------------------------------------------------

class SampleReader final : public StreamReader {
 public:
  SampleReader(Job& job, const Input& input, const json& o) : StreamReader(job, input, AVMEDIA_TYPE_AUDIO, o) {
    rate_ = optInt(o, "sampleRate", 1, 768000).value_or(dec_->get()->sample_rate > 0 && dec_->get()->sample_rate <= 768000 ? dec_->get()->sample_rate : 48000);
    channels_ = optInt(o, "channels", 1, 16).value_or(dec_->get()->ch_layout.nb_channels > 0 && dec_->get()->ch_layout.nb_channels <= 16 ? dec_->get()->ch_layout.nb_channels : 2);
    std::string fmt = opt<std::string>(o, "format", "f32");
    if (fmt == "f32" || fmt == "f32le" || fmt == "float") { sf_ = AV_SAMPLE_FMT_FLT; fmtName_ = "f32"; }
    else if (fmt == "s16" || fmt == "s16le") { sf_ = AV_SAMPLE_FMT_S16; fmtName_ = "s16"; }
    else throw Error(Code::InvalidArgument, "format must be f32 or s16");
    // A chunk is held whole in memory: 2^20 samples is 22 s at 48 kHz.
    chunk_ = optInt(o, "chunkSize", 0, 1 << 20).value_or(0);
  }

  std::string info() override {
    json j = json::object();
    j["sampleRate"] = rate_;
    j["channels"] = channels_;
    j["format"] = fmtName_;
    j["duration"] = in_.duration() > 0 ? json(in_.duration()) : json(nullptr);
    j["stream"] = idx_;
    return dumpJson(j);
  }

 private:
  int rate_ = 48000, channels_ = 2, chunk_ = 0;
  AVSampleFormat sf_ = AV_SAMPLE_FMT_FLT;
  std::string fmtName_;

  std::string sourceArgs() override { return audioSourceArgs(dec_->get(), st_->time_base); }
  std::string chain() override {
    AVChannelLayout l{};
    av_channel_layout_default(&l, channels_);
    char name[128] = {0};
    av_channel_layout_describe(&l, name, sizeof name);
    av_channel_layout_uninit(&l);
    return joinFilters({trimFilter("atrim"), "aresample=" + std::to_string(rate_),
                        std::string("aformat=sample_fmts=") + av_get_sample_fmt_name(sf_) + ":channel_layouts=" + name});
  }
  void configureSink() override {
    if (!sinkConfigured_ && chunk_ > 0) av_buffersink_set_frame_size(graph_.sink, chunk_);
    sinkConfigured_ = true;
  }
  Frame convert(AVFrame* f, AVRational tb) override {
    Frame out;
    out.time = f->pts == AV_NOPTS_VALUE ? 0 : f->pts * av_q2d(tb);
    out.samples = f->nb_samples;
    out.channels = f->ch_layout.nb_channels;
    out.sampleRate = f->sample_rate;
    out.duration = f->sample_rate > 0 ? static_cast<double>(f->nb_samples) / f->sample_rate : 0;
    out.format = fmtName_;
    int size = av_samples_get_buffer_size(nullptr, out.channels, f->nb_samples, static_cast<AVSampleFormat>(f->format), 1);
    if (size < 0) check(job_, size, Code::Internal, "sample buffer size");
    out.data.assign(f->data[0], f->data[0] + size);
    out.planes = {0};
    return out;
  }
};

}  // namespace

std::unique_ptr<Reader> openFrames(Job& job, const Input& input, const std::string& options) {
  JobScope scope(job);
  return std::make_unique<FrameReader>(job, input, parseOptions(options));
}

std::unique_ptr<Reader> openSamples(Job& job, const Input& input, const std::string& options) {
  JobScope scope(job);
  return std::make_unique<SampleReader>(job, input, parseOptions(options));
}

}  // namespace ffb
