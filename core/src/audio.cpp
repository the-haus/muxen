// waveform(): the loudness outline of the audio, for drawing it.
//
// Peaks are collected at a fine resolution first (so an unknown duration is
// fine) and then folded into the requested number of buckets: each bucket
// gets the highest absolute sample and the RMS of its fine bins.

#include <algorithm>

#include "internal.hpp"

namespace ffb {

Result waveform(Job& job, const Input& input, const std::string& options) {
  json o = parseOptions(options);
  int buckets = optInt(o, "buckets", 1, 1000000).value_or(512);
  std::string channelOpt = o.contains("channel") && o["channel"].is_number() ? std::to_string(opt<int>(o, "channel", 0)) : opt<std::string>(o, "channel", "mix");
  auto startOpt = optTime(o, "start");
  auto endOpt = optTime(o, "end");
  checkRange(startOpt, endOpt);

  JobScope scope(job);
  InputFile in(job, input, true);
  int idx = in.bestStream(AVMEDIA_TYPE_AUDIO, opt<int>(o, "stream", -1));
  if (idx < 0) throw Error(Code::NoStream, "the input has no audio");
  AVStream* st = in.fmt->streams[idx];
  discardOthers(in.fmt, {idx});
  CodecPtr dec = openDecoder(job, st);

  double base = in.fmt->start_time != AV_NOPTS_VALUE ? static_cast<double>(in.fmt->start_time) / AV_TIME_BASE : 0;
  double duration = in.duration();
  double from = startOpt.value_or(0);
  double to = endOpt.value_or(duration > 0 ? duration : 0);
  double span = to > from ? to - from : 0;
  if (dec->sample_rate <= 0 || dec->ch_layout.nb_channels <= 0 || dec->sample_fmt == AV_SAMPLE_FMT_NONE)
    throw Error(Code::InvalidInput, "the audio has no sample rate, channels or sample format");
  int rate = dec->sample_rate;
  // Fine bins: at least 4 per bucket, at least 200 a second.
  double binsPerSecond = std::max(200.0, span > 0 ? buckets * 4.0 / span : 200.0);
  int64_t samplesPerBin = std::max<int64_t>(1, static_cast<int64_t>(rate / binsPerSecond));

  std::vector<std::string> chain;
  if (startOpt || endOpt) {
    std::string t = "atrim=start=" + fmtDouble(base + from);
    if (endOpt) t += ":end=" + fmtDouble(base + *endOpt);
    chain.push_back(t);
  }
  int channels = dec->ch_layout.nb_channels;
  if (channelOpt == "mix" || channels <= 1) {
    chain.push_back("aformat=sample_fmts=flt:channel_layouts=mono");
  } else {
    int ch = std::atoi(channelOpt.c_str());
    if (ch < 0 || ch >= channels) throw Error(Code::InvalidArgument, "channel " + channelOpt + " doesn't exist");
    chain.push_back("pan=mono|c0=c" + std::to_string(ch));
    chain.push_back("aformat=sample_fmts=flt");
  }
  if (startOpt && *startOpt > 0) {
    int64_t ts = secondsToAv(base + *startOpt);
    avformat_seek_file(in.fmt, -1, INT64_MIN, ts, ts, 0);
  }
  Graph g = buildGraph(job, "abuffer", audioSourceArgs(dec.get(), st->time_base), "abuffersink", joinFilters(chain));

  std::vector<float> peak;
  std::vector<double> sumsq;
  std::vector<int64_t> counts;
  // A guess: `end` may lie far past the input's real end.
  double expected = std::min(span > 0 ? span : 0.0, duration > 0 ? duration : 3600.0);
  peak.reserve(std::min<size_t>(static_cast<size_t>(expected * binsPerSecond) + 16, 1 << 22));
  float curPeak = 0;
  double curSq = 0;
  int64_t curN = 0;
  int64_t total = 0;

  auto frame = makeFrame();
  auto out = makeFrame();
  auto pkt = makePacket();
  ProgressMeter meter(job, span);

  auto consume = [&]() {
    while (true) {
      int r = av_buffersink_get_frame(g.sink, out.get());
      if (r == AVERROR(EAGAIN) || r == AVERROR_EOF) { if (r == AVERROR_EOF) g.eof = true; return; }
      check(job, r, Code::Internal, "filtering audio");
      const float* s = reinterpret_cast<const float*>(out->data[0]);
      for (int i = 0; i < out->nb_samples; i++) {
        float v = std::fabs(s[i]);
        if (v > curPeak) curPeak = v;
        curSq += static_cast<double>(s[i]) * s[i];
        if (++curN == samplesPerBin) {
          peak.push_back(curPeak);
          sumsq.push_back(curSq);
          counts.push_back(curN);
          curPeak = 0; curSq = 0; curN = 0;
        }
      }
      total += out->nb_samples;
      meter.update(static_cast<double>(total) / rate, 0, 0);
      av_frame_unref(out.get());
    }
  };

  while (!g.eof) {
    job.throwIfCancelled();
    int ret = av_read_frame(in.fmt, pkt.get());
    bool eof = ret < 0;
    if (!eof && pkt->stream_index != idx) { av_packet_unref(pkt.get()); continue; }
    if (avcodec_send_packet(dec.get(), eof ? nullptr : pkt.get()) < 0 && !eof) {
      av_packet_unref(pkt.get());
      continue;  // damaged packet
    }
    av_packet_unref(pkt.get());
    while (avcodec_receive_frame(dec.get(), frame.get()) >= 0) {
      frame->pts = frame->best_effort_timestamp;
      (void)av_buffersrc_add_frame_flags(g.src, frame.get(), AV_BUFFERSRC_FLAG_KEEP_REF);
      av_frame_unref(frame.get());
      consume();
    }
    if (eof) {
      (void)av_buffersrc_add_frame(g.src, nullptr);
      consume();
      break;
    }
  }
  // A cancelled read ends the loop like the end of the file.
  job.throwIfCancelled();
  if (curN > 0) { peak.push_back(curPeak); sumsq.push_back(curSq); counts.push_back(curN); }

  // Fold the fine bins into `buckets`.
  std::vector<float> outPeak(buckets, 0.0f), outRms(buckets, 0.0f);
  size_t n = peak.size();
  if (n > 0) {
    for (int b = 0; b < buckets; b++) {
      size_t lo = static_cast<size_t>(static_cast<double>(b) * n / buckets);
      size_t hi = std::max(lo + 1, static_cast<size_t>(static_cast<double>(b + 1) * n / buckets));
      hi = std::min(hi, n);
      float p = 0; double sq = 0; int64_t c = 0;
      for (size_t i = lo; i < hi; i++) { p = std::max(p, peak[i]); sq += sumsq[i]; c += counts[i]; }
      outPeak[b] = std::min(p, 1.0f);
      outRms[b] = c > 0 ? static_cast<float>(std::sqrt(sq / c)) : 0.0f;
    }
  }
  meter.update(static_cast<double>(total) / rate, 0, 0, true);

  std::vector<uint8_t> bytes(buckets * 2 * sizeof(float));
  std::memcpy(bytes.data(), outPeak.data(), buckets * sizeof(float));
  std::memcpy(bytes.data() + buckets * sizeof(float), outRms.data(), buckets * sizeof(float));
  json r = json::object();
  r["buckets"] = buckets;
  r["duration"] = static_cast<double>(total) / rate;
  r["sampleRate"] = rate;
  r["channels"] = channels;
  return {dumpJson(r), std::move(bytes)};
}

}  // namespace ffb
