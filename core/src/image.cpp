// thumbnail(): one still picture from a video (or an audio file's cover art).

#include "internal.hpp"

namespace ffb {

namespace {

struct Size { int w, h; };

Size fitSize(int sw, int sh, const json& o) {
  auto w = optInt(o, "width", 1, kMaxDimension);
  auto h = optInt(o, "height", 1, kMaxDimension);
  int maxSize = optInt(o, "maxSize", 0, INT32_MAX).value_or(0);
  int maxW = optInt(o, "maxWidth", 0, INT32_MAX).value_or(maxSize);
  int maxH = optInt(o, "maxHeight", 0, INT32_MAX).value_or(maxSize);
  std::string fit = opt<std::string>(o, "fit", "inside");
  // Rounded and kept within [1, kMaxDimension]: an extreme aspect ratio can
  // push the other side past it.
  auto side = [](double v) { return static_cast<int>(std::clamp(std::round(v), 1.0, static_cast<double>(kMaxDimension))); };
  double W = sw, H = sh;
  if (w && h) {
    if (fit == "inside") {
      double s = std::min(*w / W, *h / H);
      return {side(W * s), side(H * s)};
    }
    return {*w, *h};
  }
  if (w) { H = H * *w / W; W = *w; }
  else if (h) { W = W * *h / H; H = *h; }
  double s = 1;
  if (maxW > 0 && W > maxW) s = std::min(s, maxW / W);
  if (maxH > 0 && H > maxH) s = std::min(s, maxH / H);
  return {side(W * s), side(H * s)};
}

struct ImageCodec {
  const AVCodec* codec;
  AVPixelFormat pix;
  const char* mime;
  const char* format;
};

ImageCodec imageCodec(const std::string& format, bool alpha) {
  if (format == "png") return {avcodec_find_encoder_by_name("png"), alpha ? AV_PIX_FMT_RGBA : AV_PIX_FMT_RGB24, "image/png", "png"};
  if (format == "webp") {
    const AVCodec* c = avcodec_find_encoder_by_name("libwebp");
    if (!c) throw Error(Code::Unsupported, "this build has no WebP encoder");
    return {c, alpha ? AV_PIX_FMT_YUVA420P : AV_PIX_FMT_YUV420P, "image/webp", "webp"};
  }
  if (format == "jpeg" || format == "jpg" || format.empty())
    return {avcodec_find_encoder_by_name("mjpeg"), AV_PIX_FMT_YUVJ420P, "image/jpeg", "jpeg"};
  throw Error(Code::InvalidArgument, "format must be jpeg, png or webp");
}

}  // namespace

/// Encodes one frame (already in codec.pix) as a picture.
static std::vector<uint8_t> encodeImage(Job& job, AVFrame* f, const ImageCodec& ic, int quality) {
  if (!ic.codec) throw Error(Code::Unsupported, std::string("this build has no ") + ic.format + " encoder");
  CodecPtr c(avcodec_alloc_context3(ic.codec));
  if (!c) throw Error(Code::Internal, "out of memory");
  c->width = f->width;
  c->height = f->height;
  c->pix_fmt = static_cast<AVPixelFormat>(f->format);
  c->time_base = {1, 25};
  c->color_range = AVCOL_RANGE_JPEG;
  AVDictionary* d = nullptr;
  std::string name = ic.codec->name;
  if (name == "mjpeg") {
    c->flags |= AV_CODEC_FLAG_QSCALE;
    c->global_quality = FF_QP2LAMBDA * std::clamp(static_cast<int>(std::lround(31 - quality * 0.29)), 2, 31);
    c->strict_std_compliance = FF_COMPLIANCE_UNOFFICIAL;
  } else if (name == "libwebp") {
    av_dict_set_int(&d, "quality", quality, 0);
    av_dict_set(&d, "preset", "picture", 0);
  } else if (name == "png") {
    av_dict_set(&d, "pred", "mixed", 0);
    c->compression_level = 6;
  }
  JobScope scope(job);
  int ret = avcodec_open2(c.get(), ic.codec, &d);
  av_dict_free(&d);
  check(job, ret, Code::Unsupported, std::string("can't open the ") + ic.codec->name + " encoder");
  f->pts = 0;
  check(job, avcodec_send_frame(c.get(), f), Code::Internal, "encoding the picture");
  check(job, avcodec_send_frame(c.get(), nullptr), Code::Internal, "encoding the picture");
  auto pkt = makePacket();
  std::vector<uint8_t> out;
  while (avcodec_receive_packet(c.get(), pkt.get()) >= 0) {
    out.insert(out.end(), pkt->data, pkt->data + pkt->size);
    av_packet_unref(pkt.get());
  }
  if (out.empty()) throw Error(Code::Internal, "the encoder produced no picture");
  return out;
}

Result thumbnail(Job& job, const Input& input, const std::string& options) {
  json o = parseOptions(options);
  JobScope scope(job);
  InputFile in(job, input, true);
  int idx = in.bestStream(AVMEDIA_TYPE_VIDEO);
  bool cover = false;
  if (idx < 0) {
    // An audio file's embedded artwork.
    for (unsigned i = 0; i < in.fmt->nb_streams; i++)
      if (in.fmt->streams[i]->disposition & AV_DISPOSITION_ATTACHED_PIC) { idx = static_cast<int>(i); cover = true; break; }
  } else {
    cover = (in.fmt->streams[idx]->disposition & AV_DISPOSITION_ATTACHED_PIC) != 0;
  }
  if (idx < 0) throw Error(Code::NoStream, "the input has no video or picture");
  AVStream* st = in.fmt->streams[idx];
  discardOthers(in.fmt, {idx});

  double duration = in.duration();
  double base = in.fmt->start_time != AV_NOPTS_VALUE ? static_cast<double>(in.fmt->start_time) / AV_TIME_BASE : 0;
  double at = 0;
  if (auto t = optTime(o, "at")) at = *t;
  else if (duration > 0) at = std::min(duration * 0.1, 10.0);  // past a fade-in, early enough to be cheap
  if (duration > 0 && at > duration) at = duration;  // past the end: the last frame
  if (at < 0) throw Error(Code::InvalidArgument, "at must be ≥ 0");
  bool exact = opt<bool>(o, "exact", true);
  bool representative = opt<bool>(o, "representative", false);
  bool autoRotate = opt<bool>(o, "autoRotate", true);
  int quality = std::clamp(opt<int>(o, "quality", 80), 0, 100);
  std::string format = opt<std::string>(o, "format", "jpeg");

  CodecPtr dec = openDecoder(job, st);
  if (!exact) dec->skip_frame = AVDISCARD_NONKEY;

  if (!cover && at > 0) {
    seekBefore(job, in.fmt, idx, base + at);
  }

  int rot = autoRotate && !cover ? InputFile::rotation(st) : 0;
  int sw = dec->width, sh = dec->height;
  if (sw <= 0 || sh <= 0) throw Error(Code::InvalidInput, "the video has no size");
  AVRational sar = av_guess_sample_aspect_ratio(in.fmt, st, nullptr);
  sw = displayWidth(sw, sar);
  if (rot == 90 || rot == 270) std::swap(sw, sh);
  Size size = fitSize(sw, sh, o);
  const AVPixFmtDescriptor* pd = av_pix_fmt_desc_get(dec->pix_fmt);
  bool alpha = pd && (pd->flags & AV_PIX_FMT_FLAG_ALPHA);
  ImageCodec ic = imageCodec(format, alpha);

  std::vector<std::string> chain;
  chain.push_back(deinterlaceFilter(st->codecpar));
  if (representative) chain.push_back("thumbnail=n=48");
  if (isHdr(st->codecpar)) chain.push_back(toneMapFilter());  // pictures are 8-bit SDR
  if (rot) chain.push_back(rotationFilter(rot));
  chain.push_back(fitFilter(size.w, size.h, opt<std::string>(o, "fit", "inside")));
  chain.push_back("setsar=1");
  chain.push_back(std::string("format=") + av_get_pix_fmt_name(ic.pix));

  auto frame = makeFrame();
  auto out = makeFrame();
  auto pkt = makePacket();
  Graph g;
  bool built = false;
  bool got = false;
  double gotTime = 0;
  const double target = base + at;

  auto tryPull = [&]() {
    int r = av_buffersink_get_frame(g.sink, out.get());
    if (r >= 0) { got = true; return true; }
    if (r != AVERROR(EAGAIN) && r != AVERROR_EOF) check(job, r, Code::Internal, "filtering the picture");
    return false;
  };
  auto feed = [&](AVFrame* f) {
    if (!built) {
      g = buildGraph(job, "buffer", videoSourceArgs(dec.get(), st->time_base), "buffersink", joinFilters(chain));
      built = true;
    }
    check(job, av_buffersrc_add_frame_flags(g.src, f, AV_BUFFERSRC_FLAG_KEEP_REF), Code::Internal, "filter input");
    return tryPull();
  };

  AVFrame* candidate = nullptr;  // the last frame before `target`, used if nothing reaches it
  auto lastBefore = makeFrame();
  bool haveLast = false;
  // On the way to `target` (seeking lands on the keyframe before it), frames no
  // other frame refers to can't be the picture and can't change it: don't
  // decode them. The last half second before the target, or before the end of
  // the stream, decodes whole, so the "last frame before" fallback sees them all.
  double skipBefore = target - 0.5;
  if (st->duration != AV_NOPTS_VALUE && st->duration > 0) {
    double stStart = st->start_time != AV_NOPTS_VALUE ? toSeconds(st->start_time, st->time_base) : base;
    skipBefore = std::min(skipBefore, stStart + toSeconds(st->duration, st->time_base) - 0.5);
  } else if (duration > 0) {
    skipBefore = std::min(skipBefore, base + duration - 0.5);
  } else {
    skipBefore = -1;
  }
  const bool skipNonRef = exact && !cover;
  while (!got) {
    job.throwIfCancelled();
    int ret = av_read_frame(in.fmt, pkt.get());
    bool eof = ret < 0;
    if (!eof && pkt->stream_index != idx) { av_packet_unref(pkt.get()); continue; }
    if (skipNonRef) skipNonRefBefore(dec.get(), eof ? nullptr : pkt.get(), st, skipBefore);
    ret = avcodec_send_packet(dec.get(), eof ? nullptr : pkt.get());
    av_packet_unref(pkt.get());
    while (!got) {
      int r = avcodec_receive_frame(dec.get(), frame.get());
      if (r < 0) break;
      double t = toSeconds(frame->best_effort_timestamp, st->time_base);
      // The frame on screen at `target`: the last one that starts at or before it.
      bool hit = cover || !exact || !std::isfinite(t) || std::fabs(t - target) <= 1e-3;
      bool past = !std::isfinite(t) || t > target + 1e-3;
      if (hit || past) {
        if (past && haveLast && !hit) {
          haveLast = false;
          if (feed(lastBefore.get())) { av_frame_unref(frame.get()); break; }
        }
        gotTime = std::isfinite(t) ? t - base : at;
        feed(frame.get());
      } else {
        av_frame_unref(lastBefore.get());
        av_frame_move_ref(lastBefore.get(), frame.get());
        haveLast = true;
      }
      av_frame_unref(frame.get());
    }
    if (eof) break;
  }
  if (!got && built) {
    (void)av_buffersrc_add_frame(g.src, nullptr);
    tryPull();
  }
  if (!got && haveLast) {
    // `at` was past the last frame we could decode: use that last frame.
    gotTime = toSeconds(lastBefore->best_effort_timestamp, st->time_base) - base;
    candidate = lastBefore.get();
    feed(candidate);
    if (!got) { (void)av_buffersrc_add_frame(g.src, nullptr); tryPull(); }
  }
  job.throwIfCancelled();  // a cancelled read ends the loop like the end of the file
  if (!got) throw Error(Code::InvalidInput, "no frame could be decoded");
  // The time of the frame taken (with `representative`, the one the filter chose).
  if (out->pts != AV_NOPTS_VALUE) gotTime = out->pts * av_q2d(av_buffersink_get_time_base(g.sink)) - base;

  int quality100 = quality;
  std::vector<uint8_t> bytes = encodeImage(job, out.get(), ic, quality100);
  json r = json::object();
  r["width"] = out->width;
  r["height"] = out->height;
  r["format"] = ic.format;
  r["mimeType"] = ic.mime;
  r["time"] = cover ? json(nullptr) : json(std::max(0.0, gotTime));
  r["size"] = bytes.size();
  return {dumpJson(r), std::move(bytes)};
}

}  // namespace ffb
