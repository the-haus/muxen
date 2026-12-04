// Engine-level hardening tests for the core: hostile inputs and options,
// cancellation and failing I/O at every point of every task. Each case must
// end in a typed ffb::Error (or a result) within a few seconds; anything
// else (another exception, a crash, a hang, a leak) is a failure.
//
//   ffb-test <fixtures/media> [only cases whose name contains this]
//
// Built with -DFFB_TESTS=ON; run by core/test/run.sh, which also runs it
// under `leaks --atExit` (macOS) and ASan when those builds exist.
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <functional>
#include <iterator>
#include <string>
#include <thread>
#include <vector>

#include "ffb/ffb.hpp"

namespace {

std::string gMedia, gFilter;
int gFailures = 0, gCases = 0;

std::vector<uint8_t> slurp(const std::string& name) {
  std::ifstream f(gMedia + "/" + name, std::ios::binary);
  if (!f) {
    std::fprintf(stderr, "missing fixture %s\n", name.c_str());
    std::exit(2);
  }
  return std::vector<uint8_t>((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
}

/// Bytes from memory that cancel the job, or fail, after `after` reads.
class TrapSource final : public ffb::ByteSource {
 public:
  enum Mode { Cancel, Fail };
  TrapSource(const std::vector<uint8_t>& d, ffb::Job& job, int after, Mode mode) : view_(d.data(), d.size()), job_(job), after_(after), mode_(mode) {}
  int read(uint8_t* buf, int size) override {
    if (++reads_ > after_) {
      if (mode_ == Cancel) job_.cancel();
      else return -1;
    }
    // Small reads: many chances to trip in every stage.
    return view_.read(buf, std::min(size, 4096));
  }
  int64_t seek(int64_t o, int w) override { return view_.seek(o, w); }
  int64_t size() override { return view_.size(); }
  bool seekable() const override { return true; }
  int reads_ = 0;

 private:
  ffb::MemorySource view_;
  ffb::Job& job_;
  int after_;
  Mode mode_;
};

/// A sink that fails after `after` writes.
class TrapSink final : public ffb::ByteSink {
 public:
  explicit TrapSink(int after) : after_(after) {}
  int write(const uint8_t*, int size) override {
    if (++writes_ > after_) return -1;
    bytes += size;
    return 0;
  }
  int writes_ = 0;
  int64_t bytes = 0;

 private:
  int after_;
};

enum class Expect { Ok, Error, Any };

/// Runs `fn`; it must return or throw an ffb::Error (of `code` if given), within `seconds`.
void expect(const std::string& name, Expect e, std::function<void()> fn, const char* code = nullptr, double seconds = 10) {
  if (!gFilter.empty() && name.find(gFilter) == std::string::npos) return;
  gCases++;
  auto t0 = std::chrono::steady_clock::now();
  std::string got;
  bool ok = true;
  try {
    fn();
    got = "ok";
    if (e == Expect::Error) ok = false;
  } catch (const ffb::Error& err) {
    got = std::string(ffb::codeName(err.code)) + ": " + std::string(err.what()).substr(0, 120);
    if (e == Expect::Ok) ok = false;
    if (code && std::strcmp(code, ffb::codeName(err.code)) != 0) ok = false;
  } catch (const std::exception& ex) {
    got = std::string("non-ffb exception: ") + ex.what();
    ok = false;
  } catch (...) {
    got = "unknown exception";
    ok = false;
  }
  double s = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
  if (s > seconds) {
    ok = false;
    got += " (took " + std::to_string(s) + " s)";
  }
  if (!ok) {
    gFailures++;
    std::printf("FAIL %s → %s\n", name.c_str(), got.c_str());
  } else if (std::getenv("FFB_TEST_VERBOSE")) {
    std::printf("ok   %s → %s (%.2f s)\n", name.c_str(), got.c_str(), s);
  }
}

ffb::Input mem(const std::vector<uint8_t>& d) {
  ffb::Input in;
  in.source = std::make_shared<ffb::MemorySource>(d.data(), d.size());
  return in;
}

size_t drain(ffb::Reader& r, size_t max = SIZE_MAX) {
  (void)r.info();
  size_t n = 0;
  while (n < max && r.next()) n++;
  return n;
}

// Every task once over `in` (built fresh by `make` for each run). A task
// whose job was cancelled must end in ABORTED: no result, no other error.
void everyTask(const std::string& name, const std::function<ffb::Input(ffb::Job&)>& make, Expect e, const char* code = nullptr) {
  auto run = [&](const std::function<void(ffb::Job&)>& task) {
    return [&make, task] {
      ffb::Job j;
      try {
        task(j);
      } catch (const ffb::Error& err) {
        if (j.cancelled() && err.code != ffb::Code::Aborted)
          throw std::runtime_error(std::string("cancelled, but ended in ") + ffb::codeName(err.code) + ": " + err.what());
        throw;
      }
      if (j.cancelled()) throw std::runtime_error("returned a result after cancel()");
    };
  };
  (void)make;
  expect(name + " probe", e, run([&](ffb::Job& j) { ffb::probe(j, make(j), ""); }), code);
  expect(name + " thumbnail", e, run([&](ffb::Job& j) { ffb::thumbnail(j, make(j), R"({"maxSize":64})"); }), code);
  expect(name + " waveform", e, run([&](ffb::Job& j) { ffb::waveform(j, make(j), R"({"buckets":16})"); }), code);
  expect(name + " transcode", e, run([&](ffb::Job& j) {
    ffb::transcode(j, {make(j)}, ffb::Output{}, R"({"video":{"codec":"h264","maxSize":64},"end":1})");
  }), code);
  expect(name + " frames", e, run([&](ffb::Job& j) { auto r = ffb::openFrames(j, make(j), R"({"maxSize":32})"); drain(*r); }), code);
  expect(name + " samples", e, run([&](ffb::Job& j) { auto r = ffb::openSamples(j, make(j), ""); drain(*r); }), code);
}

}  // namespace

int main(int argc, char** argv) {
  gMedia = argc > 1 ? argv[1] : "fixtures/media";
  gFilter = argc > 2 ? argv[2] : "";  // run only the cases whose name contains this
  auto mp4 = slurp("h264-aac.mp4");
  auto webm = slurp("vp9-opus.webm");

  // -- regressions: each of these crashed, hung or escaped as a non-ffb exception.
  {
    // A WAV that says DTS: no sample format until a frame decodes. Was a null
    // char* appended to a std::string in audioSourceArgs (SEGV).
    auto d = slurp("dts-no-sample-format.wav");
    expect("dts-no-sample-format waveform", Expect::Error, [&] { ffb::Job j; ffb::waveform(j, mem(d), ""); }, "INVALID_INPUT");
    expect("dts-no-sample-format transcode", Expect::Any, [&] { ffb::Job j; ffb::transcode(j, {mem(d)}, ffb::Output{}, R"({"format":"mp3"})"); });
    expect("dts-no-sample-format samples", Expect::Any, [&] { ffb::Job j; auto r = ffb::openSamples(j, mem(d), ""); drain(*r); });
  }
  {
    // A corrupt last access unit: the decoder errors while draining. next() spun for ever.
    auto d = slurp("truncated.mp4");
    expect("truncated frames ends", Expect::Ok, [&] { ffb::Job j; auto r = ffb::openFrames(j, mem(d), R"({"maxSize":32})"); drain(*r); }, nullptr, 5);
  }
  {
    // Ogg keeps its tags on the stream; probe copied them by iterating a
    // temporary's items(): a use-after-free that Android turned into
    // invalid_iterator.214 (ASan: heap-use-after-free).
    auto d = slurp("voice.opus");
    expect("ogg stream tags probe", Expect::Ok, [&] { ffb::Job j; ffb::probe(j, mem(d), ""); });
  }
  {
    // Tags with invalid UTF-8: json::dump threw type_error.316.
    auto d = slurp("bad-utf8-tag.mp3");
    expect("bad-utf8-tag probe", Expect::Ok, [&] { ffb::Job j; ffb::probe(j, mem(d), ""); });
  }
  {
    // av1.mp4 with three bytes changed: the AV1 sequence header then says
    // matrix_coefficients 255, which no AVColorSpace names; loading it
    // through the enum was undefined behaviour (UBSan: invalid enum load).
    auto d = slurp("av1.mp4");
    d[28] = 0145;
    d[38] = 0203;
    d[50] = 034;
    expect("av1 bad colour enum thumbnail", Expect::Any, [&] { ffb::Job j; ffb::thumbnail(j, mem(d), R"({"maxSize":48})"); });
    expect("av1 bad colour enum probe", Expect::Any, [&] { ffb::Job j; ffb::probe(j, mem(d), ""); });
    expect("av1 bad colour enum transcode", Expect::Any, [&] { ffb::Job j; ffb::transcode(j, {mem(d)}, ffb::Output{}, R"({"video":"h264","end":0.5})"); });
  }
  // Hostile options: UB (float-cast-overflow), std::invalid_argument, json::type_error, huge allocations.
  for (const char* o : {R"({"at":"xms"})", R"({"at":"1e999ms"})", R"({"at":1e300})", R"({"width":"abc"})", R"({"width":1e20})",
                        R"({"quality":1e10})", R"({"width":30000,"height":30000})", R"({"maxSize":-1})"}) {
    expect(std::string("thumbnail options ") + o, Expect::Error, [&] { ffb::Job j; ffb::thumbnail(j, mem(mp4), o); }, "INVALID_ARGUMENT");
  }
  for (const char* o : {R"({"buckets":1e20})", R"({"start":1e300})", R"({"channel":1e20})", R"({"end":"ms"})"}) {
    expect(std::string("waveform options ") + o, Expect::Error, [&] { ffb::Job j; ffb::waveform(j, mem(webm), o); }, "INVALID_ARGUMENT");
  }
  for (const char* o : {R"({"fps":1e9})", R"({"fps":0})", R"({"width":30000,"height":30000})", R"({"start":1e300})", R"({"width":-5})"}) {
    expect(std::string("frames options ") + o, Expect::Error, [&] { ffb::Job j; auto r = ffb::openFrames(j, mem(mp4), o); drain(*r); }, "INVALID_ARGUMENT");
  }
  for (const char* o : {R"({"sampleRate":0})", R"({"sampleRate":2e9})", R"({"chunkSize":2e9})", R"({"channels":1e6})"}) {
    expect(std::string("samples options ") + o, Expect::Error, [&] { ffb::Job j; auto r = ffb::openSamples(j, mem(webm), o); drain(*r); }, "INVALID_ARGUMENT");
  }
  for (const char* o : {R"({"start":1e300})", R"({"video":{"width":1e9}})", R"({"video":{"keyframeInterval":1e300}})",
                        R"({"audio":{"sampleRate":0}})", R"({"limits":{"maxOutputBytes":-1}})", R"({"segments":[{"start":1e300}]})"}) {
    expect(std::string("transcode options ") + o, Expect::Error, [&] { ffb::Job j; ffb::transcode(j, {mem(mp4)}, ffb::Output{}, o); }, "INVALID_ARGUMENT");
  }
  // limits.maxOutputBytes is a hard bound on the output, trailer included
  // (a 743887-byte copy came back under a 740000 limit).
  expect("maxOutputBytes in memory", Expect::Error, [&] {
    ffb::Job j;
    ffb::transcode(j, {mem(mp4)}, ffb::Output{}, R"({"limits":{"maxOutputBytes":740000}})");
  }, "LIMIT");
  expect("maxOutputBytes to a sink", Expect::Error, [&] {
    ffb::Job j;
    ffb::Output out;
    auto sink = std::make_shared<TrapSink>(1 << 30);
    out.sink = sink;
    out.format = "mp4";
    try {
      ffb::transcode(j, {mem(mp4)}, out, R"({"limits":{"maxOutputBytes":100000}})");
    } catch (...) {
      if (sink->bytes > 100000) throw std::runtime_error("the sink got " + std::to_string(sink->bytes) + " bytes");
      throw;
    }
  }, "LIMIT");
  expect("maxOutputBytes fits", Expect::Ok, [&] {
    ffb::Job j;
    auto r = ffb::transcode(j, {mem(mp4)}, ffb::Output{}, R"({"limits":{"maxOutputBytes":750000}})");
    if (r.bytes.size() > 750000) throw std::runtime_error("output over the limit");
  });

  // -- cancellation at every read, for every task: ABORTED (or done), no leak.
  for (int after : {0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89}) {
    everyTask("cancel after " + std::to_string(after) + " reads", [&](ffb::Job& j) {
      ffb::Input in;
      in.source = std::make_shared<TrapSource>(mp4, j, after, TrapSource::Cancel);
      return in;
    }, Expect::Any, nullptr);
  }
  // A source that fails mid-stream: IO / INVALID_INPUT or a partial result, no leak.
  for (int after : {0, 1, 3, 8, 21, 55}) {
    everyTask("read error after " + std::to_string(after) + " reads", [&](ffb::Job& j) {
      ffb::Input in;
      in.source = std::make_shared<TrapSource>(webm, j, after, TrapSource::Fail);
      return in;
    }, Expect::Any, nullptr);
  }
  // Cancelled from the progress callback (the encoder thread is running).
  expect("cancel from progress", Expect::Error, [&] {
    ffb::Job j;
    j.progressInterval = 0;
    j.onProgress = [&](const ffb::Progress&) { j.cancel(); };
    ffb::transcode(j, {mem(mp4)}, ffb::Output{}, R"({"video":"h264"})");
  }, "ABORTED");
  // Cancelled from another thread, mid-encode.
  expect("cancel from another thread", Expect::Any, [&] {
    ffb::Job j;
    std::thread t([&] { std::this_thread::sleep_for(std::chrono::milliseconds(30)); j.cancel(); });
    try {
      ffb::transcode(j, {mem(mp4)}, ffb::Output{}, R"({"video":"vp9","format":"webm"})");
    } catch (...) {
      t.join();
      throw;
    }
    t.join();
  });
  // A sink that fails after k writes: IO, no leak.
  for (int after : {0, 1, 2, 5}) {
    expect("sink fails after " + std::to_string(after) + " writes", Expect::Error, [&] {
      ffb::Job j;
      ffb::Output out;
      out.sink = std::make_shared<TrapSink>(after);
      out.format = "matroska";
      ffb::transcode(j, {mem(mp4)}, out, R"({"video":"h264"})");
    }, "IO");
  }
  // Readers abandoned mid-stream, and next() after cancel.
  expect("frames abandoned", Expect::Ok, [&] { ffb::Job j; auto r = ffb::openFrames(j, mem(mp4), ""); drain(*r, 2); });
  expect("samples abandoned", Expect::Ok, [&] { ffb::Job j; auto r = ffb::openSamples(j, mem(webm), ""); drain(*r, 2); });
  expect("next after cancel", Expect::Error, [&] {
    ffb::Job j;
    auto r = ffb::openFrames(j, mem(mp4), "");
    r->next();
    j.cancel();
    r->next();
  }, "ABORTED");

  // Transcode sessions: the video encoded "outside" by a fake encoder that
  // answers each frame with a packet (bytes the muxer doesn't look into).
  const uint8_t avcc[] = {1, 0x64, 0, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x1f, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80};
  // reorder: 0 in order; 1 the second and third frames swapped; 2 every three
  // frames after the first given as B-frames come (c, a, b: a pyramid); 3 the
  // same, but only from frame 40 on (past what the session measures).
  auto session = [&](const std::vector<ffb::Input>& ins, const std::string& opts, size_t abandonAfter = SIZE_MAX, int reorder = 0) {
    ffb::Job j;
    auto s = ffb::openTranscode(j, ins, ffb::Output{}, opts);
    std::string cfg = s->config();
    if (cfg == "null") throw std::runtime_error("no external video: " + opts);
    size_t n = 0, sent = 0;
    std::vector<std::pair<int64_t, bool>> held;  // frames the fake encoder holds back
    auto send = [&](int64_t ts, bool key) {
      const uint8_t pkt[] = {0, 0, 0, 2, 0x65, static_cast<uint8_t>(sent)};
      s->packet(pkt, sizeof pkt, ts, key, sent == 0 ? avcc : nullptr, sent == 0 ? sizeof avcc : 0);
      sent++;
    };
    while (auto f = s->next()) {
      if (f->data.size() != static_cast<size_t>(f->width * f->height * 3 / 2)) throw std::runtime_error("frame size");
      if (n == 0 && !f->keyframe) throw std::runtime_error("the first frame isn't a keyframe");
      bool groups = (reorder == 2 && n > 0) || (reorder == 3 && n >= 40) || (reorder == 4 && n > 0 && n < 30);
      bool deeper = reorder == 4 && n >= 30;  // then four at a time, d b a c: two deep
      if (deeper && !f->keyframe) {
        held.push_back({f->timestamp, false});
        if (held.size() == 4) { send(held[3].first, false); send(held[1].first, false); send(held[0].first, false); send(held[2].first, false); held.clear(); }
        if (++n >= abandonAfter) return n;
        continue;
      }
      if (reorder == 1 && (n == 1 || n == 2)) {
        held.push_back({f->timestamp, f->keyframe});
        if (n == 2) { send(held[1].first, false); send(held[0].first, false); held.clear(); }
      } else if (groups && !f->keyframe) {
        held.push_back({f->timestamp, false});
        if (held.size() == 3) { send(held[2].first, false); send(held[0].first, false); send(held[1].first, false); held.clear(); }
      } else {
        for (auto& h : held) send(h.first, h.second);
        held.clear();
        send(f->timestamp, f->keyframe);
      }
      if (++n >= abandonAfter) return n;  // dropped mid-way: everything released
    }
    for (auto& h : held) send(h.first, h.second);
    ffb::Result r = s->finish("fake", false);
    if (r.json.find("\"encoder\":\"fake\"") == std::string::npos) throw std::runtime_error("result: " + r.json);
    if (r.bytes.empty()) throw std::runtime_error("no output");
    ffb::Job pj;
    std::string probe = ffb::probe(pj, mem(r.bytes), "").json;
    // MP4 counts its frames; Matroska doesn't, but the length still has to hold.
    bool counted = probe.find("\"frames\":null") == std::string::npos;
    if (counted && probe.find("\"frames\":" + std::to_string(n)) == std::string::npos) throw std::runtime_error("frames: " + std::to_string(n) + " sent, " + probe.substr(probe.find("\"frames\":"), 16));
    if (!counted && probe.find("\"duration\":0.0,") != std::string::npos) throw std::runtime_error("no length: " + probe.substr(0, 400));
    return n;
  };
  auto still = slurp("still.jpg");
  expect("session: a transcode", Expect::Ok, [&] { session({mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160},"audio":"aac"})"); });
  expect("session: a join of trimmed inputs", Expect::Ok, [&] {
    session({mem(mp4), mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160},"segments":[{"start":1,"end":2},{"start":3}]})");
  });
  expect("session: a graph", Expect::Ok, [&] {
    session({mem(mp4), mem(still)},
            R"({"inputs":[{"start":0.5,"end":2},{"loop":true,"fps":30,"duration":1.5}],"graph":"[0:v]scale=320:180,setsar=1[a];[1:v]scale=320:180,setsar=1[b];[a][b]concat=n=2:v=1:a=0[v]","map":{"video":"[v]","audio":"[0:a]"},"video":{"codec":"h264","hardware":"prefer","fps":30}})");
  });
  expect("session: abandoned mid-way", Expect::Ok, [&] { session({mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160}})", 7); });
  // Encoders with B-frames (WebCodecs in Firefox, VideoToolbox) give packets
  // in decode order with presentation times only: the session finds the decode times.
  expect("session: two frames swapped", Expect::Ok, [&] { session({mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160}})", SIZE_MAX, 1); });
  expect("session: B-frames throughout (MP4)", Expect::Ok, [&] { session({mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160}})", SIZE_MAX, 2); });
  expect("session: B-frames throughout (Matroska)", Expect::Ok, [&] { session({mem(mp4)}, R"({"format":"matroska","video":{"codec":"h264","hardware":"prefer","maxSize":160}})", SIZE_MAX, 2); });
  expect("session: B-frames, a short clip", Expect::Ok, [&] { session({mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160},"end":0.3})", SIZE_MAX, 2); });
  expect("session: B-frames that reorder deeper later", Expect::Ok, [&] { session({mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160}})", SIZE_MAX, 4); });
  expect("session: reordering that starts late", Expect::Error, [&] { session({mem(mp4)}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160}})", SIZE_MAX, 3); }, "UNSUPPORTED");
  expect("session: a packet for no frame", Expect::Error, [&] {
    ffb::Job j;
    auto s = ffb::openTranscode(j, {mem(mp4)}, ffb::Output{}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160}})");
    const uint8_t pkt[] = {0, 0, 0, 1, 0x65};
    s->packet(pkt, sizeof pkt, 123456789, true, avcc, sizeof avcc);
  }, "INTERNAL");
  expect("session: cancelled", Expect::Error, [&] {
    ffb::Job j;
    auto s = ffb::openTranscode(j, {mem(mp4)}, ffb::Output{}, R"({"video":{"codec":"h264","hardware":"prefer","maxSize":160}})");
    s->next();
    j.cancel();
    while (s->next()) {}
  }, "ABORTED");
  expect("session: not for the caller (VP9)", Expect::Ok, [&] {
    ffb::Job j;
    auto s = ffb::openTranscode(j, {mem(mp4)}, ffb::Output{}, R"({"format":"webm","video":{"codec":"vp9","hardware":"prefer","maxSize":64,"preset":"fastest"},"end":1})");
    if (s->config() != "null") throw std::runtime_error("vp9 handed out");
    if (s->next()) throw std::runtime_error("a frame for nobody");
    if (s->finish("", false).bytes.empty()) throw std::runtime_error("no output");
  });

  std::printf("%d/%d cases passed\n", gCases - gFailures, gCases);
  return gFailures ? 1 : 0;
}
