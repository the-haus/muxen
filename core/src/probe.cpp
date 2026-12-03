// probe(): everything a file says about itself, in one shape on every engine.

#include "internal.hpp"

namespace ffb {

static json tags(const AVDictionary* d) {
  json t = json::object();
  const AVDictionaryEntry* e = nullptr;
  while ((e = av_dict_iterate(d, e))) {
    std::string key = e->key;
    for (auto& c : key) c = static_cast<char>(std::tolower(c));
    t[key] = e->value;
  }
  return t;
}

static json num(double v) { return std::isfinite(v) ? json(v) : json(nullptr); }

static json ratio(AVRational r) {
  if (r.num <= 0 || r.den <= 0) return nullptr;
  return std::to_string(r.num) + ":" + std::to_string(r.den);
}

static const char* mediaType(AVMediaType t) {
  switch (t) {
    case AVMEDIA_TYPE_VIDEO: return "video";
    case AVMEDIA_TYPE_AUDIO: return "audio";
    case AVMEDIA_TYPE_SUBTITLE: return "subtitle";
    case AVMEDIA_TYPE_ATTACHMENT: return "attachment";
    default: return "data";
  }
}

static json hdrKind(const AVCodecParameters* p) {
  for (int i = 0; i < p->nb_coded_side_data; i++)
    if (p->coded_side_data[i].type == AV_PKT_DATA_DOVI_CONF) return "dolby-vision";
  AVColorTransferCharacteristic trc = safeColorTrc(p->color_trc);
  if (trc == AVCOL_TRC_SMPTE2084) return "hdr10";
  if (trc == AVCOL_TRC_ARIB_STD_B67) return "hlg";
  return nullptr;
}

static json describeStream(const AVFormatContext* fmt, const AVStream* st) {
  const AVCodecParameters* p = st->codecpar;
  json s = json::object();
  s["index"] = st->index;
  s["type"] = mediaType(p->codec_type);
  s["codec"] = avcodec_get_name(p->codec_id);
  const AVCodecDescriptor* desc = avcodec_descriptor_get(p->codec_id);
  s["codecLongName"] = desc && desc->long_name ? json(desc->long_name) : json(nullptr);
  const char* profile = avcodec_profile_name(p->codec_id, p->profile);
  s["profile"] = profile ? json(profile) : json(nullptr);
  if (p->codec_tag) {
    char tag[AV_FOURCC_MAX_STRING_SIZE] = {0};
    av_fourcc_make_string(tag, p->codec_tag);
    s["tag"] = tag;
  } else {
    s["tag"] = nullptr;
  }
  s["bitRate"] = p->bit_rate > 0 ? json(p->bit_rate) : json(nullptr);
  double dur = toSeconds(st->duration, st->time_base);
  if (!std::isfinite(dur) && fmt->duration > 0) dur = static_cast<double>(fmt->duration) / AV_TIME_BASE;
  s["duration"] = num(dur);
  s["startTime"] = num(toSeconds(st->start_time, st->time_base));
  s["frames"] = st->nb_frames > 0 ? json(st->nb_frames) : json(nullptr);
  const AVDictionaryEntry* lang = av_dict_get(st->metadata, "language", nullptr, 0);
  s["language"] = lang && std::strcmp(lang->value, "und") ? json(lang->value) : json(nullptr);
  const AVDictionaryEntry* title = av_dict_get(st->metadata, "title", nullptr, 0);
  s["title"] = title ? json(title->value) : json(nullptr);
  s["default"] = (st->disposition & AV_DISPOSITION_DEFAULT) != 0;
  s["forced"] = (st->disposition & AV_DISPOSITION_FORCED) != 0;
  s["attachedPicture"] = (st->disposition & AV_DISPOSITION_ATTACHED_PIC) != 0;

  if (p->codec_type == AVMEDIA_TYPE_VIDEO) {
    int rot = InputFile::rotation(st);
    AVRational sar = av_guess_sample_aspect_ratio(const_cast<AVFormatContext*>(fmt), const_cast<AVStream*>(st), nullptr);
    if (sar.num <= 0 || sar.den <= 0) sar = {1, 1};
    int dw = p->width > 0 ? displayWidth(p->width, sar) : p->width;
    int dh = p->height;
    if (rot == 90 || rot == 270) std::swap(dw, dh);
    AVRational dar{0, 1};
    av_reduce(&dar.num, &dar.den, static_cast<int64_t>(p->width) * sar.num, static_cast<int64_t>(p->height) * sar.den, 1 << 20);
    s["width"] = p->width;
    s["height"] = p->height;
    s["displayWidth"] = dw;
    s["displayHeight"] = dh;
    s["rotation"] = rot;
    s["sampleAspectRatio"] = ratio(sar);
    s["displayAspectRatio"] = ratio(dar);
    std::string pix = pixFmtName(p->format);
    s["pixelFormat"] = pix.empty() ? json(nullptr) : json(pix);
    const AVPixFmtDescriptor* pd = av_pix_fmt_desc_get(static_cast<AVPixelFormat>(p->format));
    s["bitDepth"] = pd ? json(pd->comp[0].depth) : json(nullptr);
    AVRational fr = av_guess_frame_rate(const_cast<AVFormatContext*>(fmt), const_cast<AVStream*>(st), nullptr);
    s["frameRate"] = fr.num > 0 && fr.den > 0 ? num(av_q2d(fr)) : json(nullptr);
    s["averageFrameRate"] = st->avg_frame_rate.num > 0 && st->avg_frame_rate.den > 0 ? num(av_q2d(st->avg_frame_rate)) : json(nullptr);
    s["variableFrameRate"] = st->avg_frame_rate.num > 0 && st->r_frame_rate.num > 0 &&
                             std::fabs(av_q2d(st->avg_frame_rate) - av_q2d(st->r_frame_rate)) > 0.01;
    AVColorSpace space = safeColorSpace(p->color_space);
    AVColorPrimaries prim = safeColorPrimaries(p->color_primaries);
    AVColorTransferCharacteristic trc = safeColorTrc(p->color_trc);
    AVColorRange range = safeColorRange(p->color_range);
    const char* cs = av_color_space_name(space);
    const char* cp = av_color_primaries_name(prim);
    const char* ct = av_color_transfer_name(trc);
    const char* cr = av_color_range_name(range);
    s["colorSpace"] = cs && space != AVCOL_SPC_UNSPECIFIED ? json(cs) : json(nullptr);
    s["colorPrimaries"] = cp && prim != AVCOL_PRI_UNSPECIFIED ? json(cp) : json(nullptr);
    s["colorTransfer"] = ct && trc != AVCOL_TRC_UNSPECIFIED ? json(ct) : json(nullptr);
    s["colorRange"] = cr && range != AVCOL_RANGE_UNSPECIFIED ? json(cr) : json(nullptr);
    s["hdr"] = hdrKind(p);
    static const char* fields[] = {"unknown", "progressive", "tt", "bb", "tb", "bt"};
    int fo = enumBits(p->field_order);
    s["fieldOrder"] = fo > AV_FIELD_UNKNOWN && fo <= 5 ? json(fields[fo]) : json(nullptr);
  } else if (p->codec_type == AVMEDIA_TYPE_AUDIO) {
    s["sampleRate"] = p->sample_rate;
    s["channels"] = p->ch_layout.nb_channels;
    std::string layout = channelLayoutName(p->ch_layout);
    s["channelLayout"] = layout.empty() ? json(nullptr) : json(layout);
    std::string sf = sampleFmtName(p->format);
    s["sampleFormat"] = sf.empty() ? json(nullptr) : json(sf);
    s["bitsPerSample"] = p->bits_per_raw_sample > 0 ? json(p->bits_per_raw_sample)
                         : p->bits_per_coded_sample > 0 ? json(p->bits_per_coded_sample) : json(nullptr);
  }
  s["tags"] = tags(st->metadata);
  return s;
}

Result probe(Job& job, const Input& input, const std::string& options) {
  json o = parseOptions(options);
  JobScope scope(job);
  InputFile in(job, input, true);
  const AVFormatContext* fmt = in.fmt;

  json format = json::object();
  format["name"] = fmt->iformat->name;
  format["longName"] = fmt->iformat->long_name ? json(fmt->iformat->long_name) : json(nullptr);
  format["mimeType"] = fmt->iformat->mime_type ? json(fmt->iformat->mime_type) : json(nullptr);
  format["duration"] = in.duration() > 0 ? json(in.duration()) : json(nullptr);
  format["startTime"] = fmt->start_time != AV_NOPTS_VALUE ? json(static_cast<double>(fmt->start_time) / AV_TIME_BASE) : json(nullptr);
  format["bitRate"] = fmt->bit_rate > 0 ? json(fmt->bit_rate) : json(nullptr);
  int64_t size = fmt->pb ? avio_size(fmt->pb) : -1;
  format["size"] = size >= 0 ? json(size) : json(nullptr);
  format["tags"] = tags(fmt->metadata);
  if (std::string(fmt->iformat->name) == "ogg") {
    // Ogg keeps its comments (title, artist…) on each stream: the main one's are the file's.
    int main = in.bestStream(AVMEDIA_TYPE_AUDIO);
    if (main < 0) main = in.bestStream(AVMEDIA_TYPE_VIDEO);
    if (main >= 0) {
      // Bound to a name: a range-for over a temporary's items() reads freed memory.
      json streamTags = tags(fmt->streams[main]->metadata);
      for (auto& [k, v] : streamTags.items())
        if (!format["tags"].contains(k)) format["tags"][k] = v;
    }
  }

  json streams = json::array();
  for (unsigned i = 0; i < fmt->nb_streams; i++) streams.push_back(describeStream(fmt, fmt->streams[i]));

  json chapters = json::array();
  for (unsigned i = 0; i < fmt->nb_chapters; i++) {
    const AVChapter* c = fmt->chapters[i];
    const AVDictionaryEntry* t = av_dict_get(c->metadata, "title", nullptr, 0);
    chapters.push_back({{"start", toSeconds(c->start, c->time_base)},
                        {"end", toSeconds(c->end, c->time_base)},
                        {"title", t ? json(t->value) : json(nullptr)}});
  }

  json r = json::object();
  r["format"] = format;
  r["duration"] = format["duration"];
  int v = in.bestStream(AVMEDIA_TYPE_VIDEO);
  int a = in.bestStream(AVMEDIA_TYPE_AUDIO);
  // A cover picture is not the video.
  if (v >= 0 && (fmt->streams[v]->disposition & AV_DISPOSITION_ATTACHED_PIC)) v = -1;
  r["video"] = v >= 0 ? streams[v] : json(nullptr);
  r["audio"] = a >= 0 ? streams[a] : json(nullptr);
  r["streams"] = std::move(streams);
  r["chapters"] = std::move(chapters);
  (void)o;
  job.throwIfCancelled();
  return {dumpJson(r), {}};
}

}  // namespace ffb
