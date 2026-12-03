// capabilities(): what this build can read, write and filter, and how it was
// built. Computed once; the TS layer caches it and answers canEncode() etc.

#include <mutex>

#include "build_info.hpp"
#include "internal.hpp"

namespace ffb {

static const char* typeName(AVMediaType t) {
  switch (t) {
    case AVMEDIA_TYPE_VIDEO: return "video";
    case AVMEDIA_TYPE_AUDIO: return "audio";
    case AVMEDIA_TYPE_SUBTITLE: return "subtitle";
    default: return "data";
  }
}

std::string capabilities() {
  static std::once_flag once;
  static std::string& cached = *new std::string;  // never destroyed: read by jobs during exit
  std::call_once(once, [] {
    ensureInit();
    json j = json::object();
    j["ffmpeg"] = av_version_info();
    json build = json::parse(kBuildInfo, nullptr, false);
    j["build"] = build.is_discarded() ? json(nullptr) : build;
    j["license"] = avcodec_license();

    json decoders = json::array(), encoders = json::array();
    void* it = nullptr;
    while (const AVCodec* c = av_codec_iterate(&it)) {
      json e = json::object();
      e["name"] = c->name;
      e["codec"] = avcodec_get_name(c->id);
      e["type"] = typeName(c->type);
      e["hardware"] = (c->capabilities & AV_CODEC_CAP_HARDWARE) != 0 || std::string(c->name).find("videotoolbox") != std::string::npos ||
                      std::string(c->name).find("mediacodec") != std::string::npos;
      e["description"] = c->long_name ? json(c->long_name) : json(nullptr);
      (av_codec_is_encoder(c) ? encoders : decoders).push_back(e);
    }
    j["decoders"] = decoders;
    j["encoders"] = encoders;

    json demuxers = json::array(), muxers = json::array();
    it = nullptr;
    while (const AVInputFormat* f = av_demuxer_iterate(&it)) {
      demuxers.push_back({{"name", f->name}, {"description", f->long_name ? json(f->long_name) : json(nullptr)},
                          {"extensions", f->extensions ? json(f->extensions) : json(nullptr)}});
    }
    it = nullptr;
    while (const AVOutputFormat* f = av_muxer_iterate(&it)) {
      muxers.push_back({{"name", f->name}, {"description", f->long_name ? json(f->long_name) : json(nullptr)},
                        {"extensions", f->extensions ? json(f->extensions) : json(nullptr)},
                        {"mimeType", f->mime_type ? json(f->mime_type) : json(nullptr)}});
    }
    j["demuxers"] = demuxers;
    j["muxers"] = muxers;

    json filters = json::array();
    it = nullptr;
    while (const AVFilter* f = av_filter_iterate(&it)) filters.push_back(f->name);
    j["filters"] = filters;

    json protocols = json::array();
    void* op = nullptr;
    while (const char* p = avio_enum_protocols(&op, 0)) protocols.push_back(p);
    j["protocols"] = protocols;

    json hw = json::array();
    AVHWDeviceType t = AV_HWDEVICE_TYPE_NONE;
    while ((t = av_hwdevice_iterate_types(t)) != AV_HWDEVICE_TYPE_NONE) hw.push_back(av_hwdevice_get_type_name(t));
    j["hardwareDevices"] = hw;
    cached = j.dump();
  });
  return cached;
}

}  // namespace ffb
