// A mutation fuzzer for the core, for clangs without libFuzzer (Apple's).
// Built only with -DFFB_FUZZ=ON, meant to run under ASan+UBSan.
//
//   ffb-fuzz <target> --seeds DIR [--time SECONDS] [--timeout SECONDS] [--out DIR] [--seed N]
//   ffb-fuzz <target> --run FILE...           replay inputs (crashers, hangs)
//
// target: probe | thumbnail | waveform | transcode | frames | samples | all
//         | options (unmutated seeds, random hostile JSON options for every task;
//           replay with --opts JSON --run FILE)
//
// Each execution takes a seed file, mutates it (bit flips, interesting
// values, truncation, chunk duplication/removal, header corruption, splicing
// with another seed) and runs the task on it from memory. Typed ffb::Errors
// are the expected outcome for broken input; anything else is a finding:
//   crash-*   a sanitizer report or a signal (saved from the death callback)
//   exc-*     an exception that is not an ffb::Error
//   hang-*    a run that took longer than --timeout (the process then exits 3)
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cinttypes>
#include <csignal>
#include <cstdio>
#include <cstring>
#include <dirent.h>
#include <fstream>
#include <iterator>
#include <mutex>
#include <random>
#include <string>
#include <sys/stat.h>
#include <thread>
#include <unistd.h>
#include <vector>

#include "ffb/ffb.hpp"

extern "C" void __sanitizer_set_death_callback(void (*)(void)) __attribute__((weak));

namespace {

std::vector<uint8_t> slurp(const std::string& path) {
  std::ifstream f(path, std::ios::binary);
  return std::vector<uint8_t>((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
}

uint64_t fnv(const std::vector<uint8_t>& d) {
  uint64_t h = 1469598103934665603ull;
  for (uint8_t b : d) h = (h ^ b) * 1099511628211ull;
  return h;
}

std::string gOut = "fuzz-out";
std::vector<uint8_t> gCurrent;          // the input being run, for the death callback
std::string gCurrentTarget;
std::string gOptions;                   // set: the options for every task (the "options" target)
std::atomic<int64_t> gDeadline{0};      // steady-clock ms; 0 = idle
std::atomic<bool> gStop{false};

std::string save(const char* kind, const std::vector<uint8_t>& d, const std::string& target) {
  char name[256];
  std::snprintf(name, sizeof name, "%s/%s-%s-%016" PRIx64, gOut.c_str(), kind, target.c_str(), fnv(d));
  FILE* f = std::fopen(name, "wb");
  if (f) {
    if (!d.empty()) std::fwrite(d.data(), 1, d.size(), f);
    std::fclose(f);
  }
  return name;
}

void onDeath() {
  std::string p = save("crash", gCurrent, gCurrentTarget);
  std::fprintf(stderr, "\n[fuzz] crashing input saved to %s\n", p.c_str());
  if (!gOptions.empty()) std::fprintf(stderr, "[fuzz] with options %s\n", gOptions.c_str());
}

int64_t nowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// ---------------------------------------------------------------------------
// Targets

void drain(ffb::Reader& r, int max) {
  (void)r.info();
  for (int i = 0; i < max; i++)
    if (!r.next()) break;
}

const char* kFormats[] = {"mp4", "webm", "mkv", "mp3", "m4a", "ogg", "wav", "flac", "gif", "mov"};

void runTarget(const std::string& target, const std::vector<uint8_t>& data, uint32_t variant) {
  if (!gOptions.empty()) {
    ffb::Job job;
    ffb::Input in;
    in.source = std::make_shared<ffb::MemorySource>(data.data(), data.size());
    // A transcode with a hostile option may legitimately run long: keep it short.
    switch (variant % 5) {
      case 0: ffb::thumbnail(job, in, gOptions); break;
      case 1: ffb::waveform(job, in, gOptions); break;
      case 2: { ffb::Output out; ffb::transcode(job, {in}, out, gOptions); break; }
      case 3: { auto r = ffb::openFrames(job, in, gOptions); drain(*r, 10); break; }
      default: { auto r = ffb::openSamples(job, in, gOptions); drain(*r, 20); break; }
    }
    return;
  }
  ffb::Job job;
  job.threads = variant & 1 ? 1 : 0;
  ffb::Input in;
  in.source = std::make_shared<ffb::MemorySource>(data.data(), data.size());
  if (target == "probe") {
    ffb::probe(job, in, "");
  } else if (target == "thumbnail") {
    static const char* opts[] = {R"({"maxSize":48})", R"({"at":0.5,"maxSize":32,"format":"png"})",
                                 R"({"at":1000,"width":16,"height":16,"fit":"cover"})", R"({"exact":false,"maxSize":24,"format":"webp"})"};
    ffb::thumbnail(job, in, opts[variant % 4]);
  } else if (target == "waveform") {
    static const char* opts[] = {R"({"buckets":64})", R"({"buckets":8,"start":0.5,"end":1.5})", R"({"channel":1,"buckets":5})"};
    ffb::waveform(job, in, opts[variant % 3]);
  } else if (target == "transcode") {
    std::string opts = std::string(R"({"end":0.4,"video":{"maxSize":48,"preset":"fastest"},"format":")") + kFormats[variant % 10] + "\"}";
    ffb::Output out;  // in memory
    ffb::transcode(job, {in}, out, opts);
  } else if (target == "frames") {
    static const char* opts[] = {R"({"maxSize":32,"end":1})", R"({"pixelFormat":"yuv420p","width":17,"height":9,"start":0.3})",
                                 R"({"pixelFormat":"gray","fps":5,"maxSize":16})"};
    auto r = ffb::openFrames(job, in, opts[variant % 3]);
    drain(*r, 40);
  } else if (target == "samples") {
    static const char* opts[] = {R"({"format":"f32"})", R"({"format":"s16","sampleRate":8000,"channels":1,"chunkSize":1000})",
                                 R"({"start":0.5,"end":1.5,"channels":3})"};
    auto r = ffb::openSamples(job, in, opts[variant % 3]);
    drain(*r, 200);
  } else {
    std::fprintf(stderr, "unknown target %s\n", target.c_str());
    std::exit(2);
  }
}

// The "options" target: a valid input and hostile options, every task.
std::string randomValue(std::mt19937_64& rng, int depth = 0) {
  static const char* nums[] = {"0", "-1", "1", "0.5", "1e300", "-1e300", "1e20", "4294967297", "2147483648", "-2147483649",
                               "9223372036854775807", "1e-300", "3", "17", "65536", "100000", "48000", "16", "0.001"};
  static const char* strs[] = {"\"\"", "\"x\"", "\"1e999ms\"", "\"xms\"", "\"ms\"", "\"-5ms\"", "\"1:02.5\"", "\"99:99:99\"",
                               "\"copy\"", "\"h264\"", "\"vp9\"", "\"gif\"", "\"png\"", "\"webp\"", "\"rgba\"", "\"pal8\"",
                               "\"cover\"", "\"contain\"", "\"fill\"", "\"mix\"", "\"s16\"", "\"null\"", "\"scale=-1:-1\"",
                               "\"\\u0000\"", "\"\xff\xfe\""};
  switch (rng() % (depth < 2 ? 6 : 4)) {
    case 0: case 1: return nums[rng() % (sizeof nums / sizeof *nums)];
    case 2: return strs[rng() % (sizeof strs / sizeof *strs)];
    case 3: return rng() % 3 ? (rng() % 2 ? "true" : "false") : "null";
    case 4: return "[" + randomValue(rng, depth + 1) + "]";
    default: {
      static const char* keys[] = {"width", "height", "maxSize", "fps", "codec", "bitrate", "crf", "quality", "sampleRate", "channels",
                                   "start", "end", "duration", "options", "preset"};
      std::string o = "{";
      for (int i = 0, n = 1 + rng() % 3; i < n; i++)
        o += std::string(i ? "," : "") + "\"" + keys[rng() % (sizeof keys / sizeof *keys)] + "\":" + randomValue(rng, depth + 1);
      return o + "}";
    }
  }
}

std::string randomOptions(std::mt19937_64& rng) {
  static const char* keys[] = {"at", "start", "end", "duration", "width", "height", "maxWidth", "maxHeight", "maxSize", "fit",
                               "format", "quality", "exact", "representative", "autoRotate", "buckets", "channel", "stream",
                               "pixelFormat", "fps", "keyframesOnly", "sampleRate", "channels", "chunkSize", "video", "audio",
                               "segments", "limits", "metadata", "subtitles", "faststart"};
  std::string o = "{";
  for (int i = 0, n = 1 + rng() % 4; i < n; i++)
    o += std::string(i ? "," : "") + "\"" + keys[rng() % (sizeof keys / sizeof *keys)] + "\":" + randomValue(rng);
  return o + "}";
}

const char* kTargets[] = {"probe", "thumbnail", "waveform", "transcode", "frames", "samples"};

/// Runs one input; false if it was a finding (already saved).
bool execute(const std::string& target, const std::vector<uint8_t>& data, uint32_t variant, std::string* why) {
  gCurrent = data;
  gCurrentTarget = target;
  try {
    runTarget(target, data, variant);
  } catch (const ffb::Error&) {
    // Expected for broken input.
  } catch (const std::exception& e) {
    *why = std::string("non-ffb exception: ") + e.what();
    return false;
  } catch (...) {
    *why = "unknown exception";
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Mutations

struct Mutator {
  std::mt19937_64 rng;
  const std::vector<std::vector<uint8_t>>* seeds;

  size_t pick(size_t n) { return n ? std::uniform_int_distribution<size_t>(0, n - 1)(rng) : 0; }
  // Positions near the start matter most (headers, box/element sizes).
  size_t pos(size_t n) {
    if (!n) return 0;
    switch (pick(3)) {
      case 0: return pick(std::min<size_t>(n, 512));
      case 1: return pick(std::min<size_t>(n, 8192));
      default: return pick(n);
    }
  }

  void mutateOnce(std::vector<uint8_t>& d) {
    static const uint32_t interesting[] = {0, 1, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff, 16, 64, 100, 1000, 65536};
    switch (pick(11)) {
      case 0:  // bit flips
        if (!d.empty()) for (int i = 0, n = 1 + pick(8); i < n; i++) d[pos(d.size())] ^= uint8_t(1u << pick(8));
        break;
      case 1:  // random bytes
        if (!d.empty()) for (int i = 0, n = 1 + pick(16); i < n; i++) d[pos(d.size())] = uint8_t(rng());
        break;
      case 2: {  // an interesting 8/16/32-bit value, either endianness
        if (d.size() < 4) break;
        size_t at = pos(d.size() - 3);
        uint32_t v = interesting[pick(sizeof interesting / sizeof *interesting)];
        int width = 1 << pick(3);
        bool be = pick(2);
        for (int i = 0; i < width && at + i < d.size(); i++) d[at + i] = uint8_t(be ? v >> (8 * (width - 1 - i)) : v >> (8 * i));
        break;
      }
      case 3:  // truncation
        if (d.size() > 1) d.resize(1 + pick(d.size() - 1));
        break;
      case 4: {  // duplicate a chunk
        if (d.size() < 2 || d.size() > (8u << 20)) break;
        size_t a = pick(d.size()), len = 1 + pick(std::min<size_t>(d.size() - a, 4096));
        std::vector<uint8_t> chunk(d.begin() + a, d.begin() + a + len);
        size_t to = pick(d.size());
        int times = 1 + pick(4);
        for (int i = 0; i < times; i++) d.insert(d.begin() + to, chunk.begin(), chunk.end());
        break;
      }
      case 5: {  // remove a chunk
        if (d.size() < 2) break;
        size_t a = pick(d.size()), len = 1 + pick(std::min<size_t>(d.size() - a, 4096));
        d.erase(d.begin() + a, d.begin() + a + len);
        break;
      }
      case 6: {  // header corruption: rewrite bytes in the first 64
        size_t n = std::min<size_t>(d.size(), 64);
        if (n) for (int i = 0, k = 1 + pick(6); i < k; i++) d[pick(n)] = uint8_t(rng());
        break;
      }
      case 7: {  // splice with another seed
        const auto& o = (*seeds)[pick(seeds->size())];
        if (o.empty() || d.empty()) break;
        size_t a = pick(d.size()), b = pick(o.size());
        size_t len = std::min(o.size() - b, 1 + pick(65536));
        d.resize(a);
        d.insert(d.end(), o.begin() + b, o.begin() + b + len);
        break;
      }
      case 8: {  // overwrite a chunk with a copy of another place
        if (d.size() < 8) break;
        size_t a = pick(d.size()), b = pick(d.size());
        size_t len = std::min({d.size() - a, d.size() - b, size_t(1 + pick(256))});
        std::memmove(d.data() + a, d.data() + b, len);
        break;
      }
      case 9: {  // a size field (big-endian u32 like MP4's) set to a big or zero value
        if (d.size() < 16) break;
        size_t at = pos(d.size() - 4);
        uint32_t v = pick(2) ? 0 : uint32_t(rng());
        d[at] = uint8_t(v >> 24); d[at + 1] = uint8_t(v >> 16); d[at + 2] = uint8_t(v >> 8); d[at + 3] = uint8_t(v);
        break;
      }
      default: {  // insert random bytes
        size_t at = pick(d.size() + 1);
        std::vector<uint8_t> r(1 + pick(64));
        for (auto& b : r) b = uint8_t(rng());
        d.insert(d.begin() + at, r.begin(), r.end());
        break;
      }
    }
  }

  std::vector<uint8_t> mutate(const std::vector<uint8_t>& seed) {
    std::vector<uint8_t> d = seed;
    for (int i = 0, n = 1 + pick(4); i < n; i++) mutateOnce(d);
    return d;
  }
};

void watchdog(double timeout) {
  while (!gStop.load()) {
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    int64_t dl = gDeadline.load();
    if (dl && nowMs() > dl) {
      std::string p = save("hang", gCurrent, gCurrentTarget);
      std::fprintf(stderr, "\n[fuzz] HANG (> %.0f s) on %s; input saved to %s\n", timeout, gCurrentTarget.c_str(), p.c_str());
      if (!gOptions.empty()) std::fprintf(stderr, "[fuzz] with options %s\n", gOptions.c_str());
      std::fflush(stderr);
      _exit(3);
    }
  }
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 3) {
    std::fprintf(stderr, "usage: ffb-fuzz <target|all> --seeds DIR [--time S] [--timeout S] [--out DIR] [--seed N] | --run FILE...\n");
    return 2;
  }
  std::string target = argv[1];
  std::vector<std::string> seedDirs, runFiles;
  double seconds = 60, timeout = 20;
  uint64_t seed = static_cast<uint64_t>(std::chrono::system_clock::now().time_since_epoch().count());
  for (int i = 2; i < argc; i++) {
    std::string a = argv[i];
    if (a == "--seeds" && i + 1 < argc) seedDirs.push_back(argv[++i]);
    else if (a == "--time" && i + 1 < argc) seconds = std::atof(argv[++i]);
    else if (a == "--timeout" && i + 1 < argc) timeout = std::atof(argv[++i]);
    else if (a == "--out" && i + 1 < argc) gOut = argv[++i];
    else if (a == "--seed" && i + 1 < argc) seed = std::strtoull(argv[++i], nullptr, 10);
    else if (a == "--opts" && i + 1 < argc) gOptions = argv[++i];
    else if (a == "--run") { for (i++; i < argc; i++) runFiles.push_back(argv[i]); }
  }
  mkdir(gOut.c_str(), 0755);
  if (__sanitizer_set_death_callback) __sanitizer_set_death_callback(onDeath);
  std::thread dog(watchdog, timeout);

  auto targetsFor = [&](uint64_t n) -> std::string { return target == "all" ? kTargets[n % 6] : target; };

  if (!runFiles.empty()) {
    int bad = 0;
    for (const auto& f : runFiles) {
      auto d = slurp(f);
      for (uint32_t variant = 0; variant < 12; variant++) {
        std::string t = target == "all" ? kTargets[variant % 6] : target;
        std::string why;
        auto t0 = nowMs();
        gDeadline = nowMs() + static_cast<int64_t>(timeout * 1000);
        bool ok = execute(t, d, variant, &why);
        gDeadline = 0;
        std::printf("%s %s v%u: %s (%" PRId64 " ms)\n", f.c_str(), t.c_str(), variant, ok ? "ok" : why.c_str(), nowMs() - t0);
        bad += !ok;
      }
    }
    gStop = true;
    dog.join();
    return bad ? 1 : 0;
  }

  std::vector<std::vector<uint8_t>> seeds;
  for (const auto& dir : seedDirs) {
    DIR* dp = opendir(dir.c_str());
    if (!dp) continue;
    while (dirent* e = readdir(dp)) {
      if (e->d_name[0] == '.') continue;
      auto d = slurp(dir + "/" + e->d_name);
      if (!d.empty()) seeds.push_back(std::move(d));
    }
    closedir(dp);
  }
  if (seeds.empty()) { std::fprintf(stderr, "no seeds\n"); return 2; }
  std::fprintf(stderr, "[fuzz] %zu seeds, target %s, %.0f s, seed %" PRIu64 "\n", seeds.size(), target.c_str(), seconds, seed);

  Mutator m{std::mt19937_64(seed), &seeds};
  int64_t end = nowMs() + static_cast<int64_t>(seconds * 1000);
  uint64_t execs = 0, findings = 0;
  int64_t lastReport = nowMs();
  while (nowMs() < end) {
    std::string t = targetsFor(execs);
    std::vector<uint8_t> input;
    if (target == "options") {
      input = seeds[m.pick(seeds.size())];
      gOptions = randomOptions(m.rng);
      t = "options";
    } else {
      input = m.mutate(seeds[m.pick(seeds.size())]);
    }
    std::string why;
    gDeadline = nowMs() + static_cast<int64_t>(timeout * 1000);
    bool ok = execute(t, input, static_cast<uint32_t>(m.rng()), &why);
    gDeadline = 0;
    execs++;
    if (!ok) {
      findings++;
      std::string p = save("exc", input, t);
      std::fprintf(stderr, "[fuzz] %s: %s → %s%s%s\n", t.c_str(), why.c_str(), p.c_str(), gOptions.empty() ? "" : " options ",
                   gOptions.c_str());
    }
    if (nowMs() - lastReport > 30000) {
      lastReport = nowMs();
      std::fprintf(stderr, "[fuzz] %" PRIu64 " execs, %" PRIu64 " findings\n", execs, findings);
    }
  }
  std::fprintf(stderr, "[fuzz] done: %" PRIu64 " execs, %" PRIu64 " findings\n", execs, findings);
  std::printf("execs=%" PRIu64 " findings=%" PRIu64 "\n", execs, findings);
  gStop = true;
  dog.join();
  return findings ? 1 : 0;
}
