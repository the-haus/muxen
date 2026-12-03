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
  // One picture (`at`), or several from this one opening (`times` / `count`).
  bool many = o.contains("times") || o.contains("count");
  std::vector<double> times;
  if (o.contains("times")) {
    if (!o["times"].is_array()) throw Error(Code::InvalidArgument, "times must be an array");
    for (const auto& t : o["times"]) times.push_back(parseTime(t, "times"));
  } else if (o.contains("count")) {
    int count = optInt(o, "count", 1, 1000).value_or(8);
    double d = duration > 0 ? duration : 0;
    for (int i = 0; i < count; i++) times.push_back(count == 1 ? d / 2 : d * (0.05 + (0.9 * i) / (count - 1)));
  } else {
    double at = 0;
    if (auto t = optTime(o, "at")) at = *t;
    else if (duration > 0) at = std::min(duration * 0.1, 10.0);  // past a fade-in, early enough to be cheap
    times.push_back(at);
  }
  for (double& at : times) {
    if (at < 0) throw Error(Code::InvalidArgument, "at must be ≥ 0");
    if (duration > 0 && at > duration) at = duration;  // past the end: the last frame
  }
  bool exact = opt<bool>(o, "exact", true);
  bool representative = opt<bool>(o, "representative", false);
  bool autoRotate = opt<bool>(o, "autoRotate", true);
  int quality = std::clamp(opt<int>(o, "quality", 80), 0, 100);
  std::string format = opt<std::string>(o, "format", "jpeg");

  CodecPtr dec = openDecoder(job, st);
  if (!exact) dec->skip_frame = AVDISCARD_NONKEY;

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

  // The end of the stream, for the half second before it that decodes whole.
  double streamEnd = NAN;
  if (st->duration != AV_NOPTS_VALUE && st->duration > 0) {
    double stStart = st->start_time != AV_NOPTS_VALUE ? toSeconds(st->start_time, st->time_base) : base;
    streamEnd = stStart + toSeconds(st->duration, st->time_base);
  } else if (duration > 0) {
    streamEnd = base + duration;
  }
  const bool skipNonRef = exact && !cover;
  const int64_t first = in.fmt->start_time != AV_NOPTS_VALUE ? in.fmt->start_time : 0;

  // Decoding state, kept from one picture to the next.
  auto frame = makeFrame();
  auto out = makeFrame();
  auto pkt = makePacket();
  auto lastBefore = makeFrame();  // the last frame before the target: on screen at it, if nothing starts exactly there
  FramePtr pending;               // decoded but not yet looked at
  bool haveLast = false;
  bool demuxEof = false;
  bool decodedAny = false;
  double skipBefore = -1;
  double lastFed = -INFINITY;     // stream time of the frame the previous picture came from

  // The next decoded frame of the stream; false at its end.
  auto nextFrame = [&](AVFrame* f) {
    if (pending) {
      av_frame_move_ref(f, pending.get());
      pending.reset();
      return true;
    }
    while (true) {
      job.throwIfCancelled();
      int r = avcodec_receive_frame(dec.get(), f);
      if (r >= 0) return true;
      if (r == AVERROR_EOF || demuxEof) return false;
      int ret = av_read_frame(in.fmt, pkt.get());
      if (ret < 0) {
        demuxEof = true;
        if (skipNonRef) skipNonRefBefore(dec.get(), nullptr, st, skipBefore);
        avcodec_send_packet(dec.get(), nullptr);
        continue;
      }
      if (pkt->stream_index != idx) { av_packet_unref(pkt.get()); continue; }
      if (skipNonRef) skipNonRefBefore(dec.get(), pkt.get(), st, skipBefore);
      avcodec_send_packet(dec.get(), pkt.get());
      av_packet_unref(pkt.get());
    }
  };

  struct Picture { std::vector<uint8_t> bytes; int width, height; double time; };
  auto grab = [&](double at, bool firstGrab) -> Picture {
    const double target = base + at;
    // Within two seconds ahead of the last picture, decoding on is cheaper than seeking.
    bool onward = !firstGrab && !cover && !representative && decodedAny && target >= lastFed - 1e-3 && target - lastFed <= 2.0;
    if (!firstGrab && !onward) {
      avcodec_flush_buffers(dec.get());
      pending.reset();
      haveLast = false;
      demuxEof = false;
      if (cover || !seekBefore(job, in.fmt, idx, target) || target - static_cast<double>(first) / AV_TIME_BASE < 1.0) {
        // seekBefore leaves the reader where it is near the start: rewind.
        if (avformat_seek_file(in.fmt, -1, INT64_MIN, first, first, 0) < 0 && !(in.fmt->iformat->flags & AVFMT_NO_BYTE_SEEK))
          avformat_seek_file(in.fmt, -1, 0, 0, 0, AVSEEK_FLAG_BYTE);
      }
    } else if (firstGrab && !cover && at > 0) {
      seekBefore(job, in.fmt, idx, target);
    }
    if (!onward) haveLast = false;
    // On the way to `target`, frames no other frame refers to can't be the
    // picture and can't change it: don't decode them. The last half second
    // before the target, or before the end of the stream, decodes whole.
    skipBefore = std::isfinite(streamEnd) ? std::min(target - 0.5, streamEnd - 0.5) : -1;

    Graph g;
    bool built = false, got = false;
    double gotTime = at;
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
      lastFed = toSeconds(f->best_effort_timestamp, st->time_base);
      check(job, av_buffersrc_add_frame_flags(g.src, f, AV_BUFFERSRC_FLAG_KEEP_REF), Code::Internal, "filter input");
      if (f != lastBefore.get()) {
        av_frame_unref(lastBefore.get());
        av_frame_ref(lastBefore.get(), f);
      }
      haveLast = true;  // the frame fed stays on screen until the next one starts
      return tryPull();
    };

    while (!got && nextFrame(frame.get())) {
      decodedAny = true;
      double t = toSeconds(frame->best_effort_timestamp, st->time_base);
      // The frame on screen at `target`: the last one that starts at or before it.
      bool hit = cover || !exact || !std::isfinite(t) || std::fabs(t - target) <= 1e-3;
      bool past = !std::isfinite(t) || t > target + 1e-3;
      if (hit || past) {
        if (past && haveLast && !hit) {
          haveLast = false;
          if (feed(lastBefore.get())) {
            pending = makeFrame();  // the next picture may want it
            av_frame_move_ref(pending.get(), frame.get());
            break;
          }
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
    if (!got && built) {
      (void)av_buffersrc_add_frame(g.src, nullptr);
      tryPull();
    }
    if (!got && haveLast && !built) {
      // `at` was past the last frame we could decode: use that last frame.
      gotTime = toSeconds(lastBefore->best_effort_timestamp, st->time_base) - base;
      feed(lastBefore.get());
      if (!got) { (void)av_buffersrc_add_frame(g.src, nullptr); tryPull(); }
    }
    job.throwIfCancelled();  // a cancelled read ends the loop like the end of the file
    if (!got) throw Error(Code::InvalidInput, "no frame could be decoded");
    // The time of the frame taken (with `representative`, the one the filter chose).
    if (out->pts != AV_NOPTS_VALUE) gotTime = out->pts * av_q2d(av_buffersink_get_time_base(g.sink)) - base;
    Picture p{encodeImage(job, out.get(), ic, quality), out->width, out->height, std::max(0.0, gotTime)};
    av_frame_unref(out.get());
    return p;
  };

  auto describe = [&](const Picture& p) {
    json r = json::object();
    r["width"] = p.width;
    r["height"] = p.height;
    r["format"] = ic.format;
    r["mimeType"] = ic.mime;
    r["time"] = cover ? json(nullptr) : json(p.time);
    r["size"] = p.bytes.size();
    return r;
  };

  if (!many) {
    Picture p = grab(times[0], true);
    json r = describe(p);
    return {dumpJson(r), std::move(p.bytes)};
  }
  // In order of time, so the reader mostly moves forward; answered in the order asked.
  std::vector<size_t> order(times.size());
  for (size_t i = 0; i < order.size(); i++) order[i] = i;
  std::stable_sort(order.begin(), order.end(), [&](size_t a, size_t b) { return times[a] < times[b]; });
  std::vector<Picture> pics(times.size());
  std::optional<size_t> cached;  // cover art, and repeated times: one picture
  for (size_t k = 0; k < order.size(); k++) {
    size_t i = order[k];
    if (cached && (cover || times[i] == times[*cached])) { pics[i] = pics[*cached]; continue; }
    pics[i] = grab(times[i], k == 0);
    cached = i;
  }
  json images = json::array();
  std::vector<uint8_t> all;
  for (auto& p : pics) {
    images.push_back(describe(p));
    all.insert(all.end(), p.bytes.begin(), p.bytes.end());
  }
  json r = json::object();
  r["images"] = images;
  return {dumpJson(r), std::move(all)};
}

}  // namespace ffb
