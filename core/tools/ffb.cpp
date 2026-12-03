// A small CLI over the core, for testing it without a binding.
//
//   ffb probe <in> [--mem]
//   ffb transcode <in>... -o <out|-> [--opts JSON] [--mem]
//   ffb thumbnail <in> <out> [--opts JSON]
//   ffb waveform <in> [--opts JSON]
//   ffb frames <in> [--opts JSON]      counts frames, prints the first's info
//   ffb samples <in> [--opts JSON]
//   ffb caps
#include <chrono>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>
#include <vector>

#include "ffb/ffb.hpp"

static std::vector<uint8_t> slurp(const std::string& path) {
  std::ifstream f(path, std::ios::binary);
  return std::vector<uint8_t>((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
}

int main(int argc, char** argv) {
  if (argc < 2) { std::fprintf(stderr, "usage: ffb <probe|transcode|thumbnail|waveform|frames|samples|caps> …\n"); return 2; }
  std::string cmd = argv[1];
  std::vector<std::string> pos;
  std::string opts, out;
  bool mem = false, verbose = false;
  for (int i = 2; i < argc; i++) {
    std::string a = argv[i];
    if (a == "--opts" && i + 1 < argc) opts = argv[++i];
    else if (a == "-o" && i + 1 < argc) out = argv[++i];
    else if (a == "--mem") mem = true;
    else if (a == "-v") verbose = true;
    else pos.push_back(a);
  }
  std::vector<std::vector<uint8_t>> keep;
  auto input = [&](const std::string& p) {
    ffb::Input in;
    if (mem) { keep.push_back(slurp(p)); in.source = std::make_shared<ffb::MemorySource>(keep.back().data(), keep.back().size()); }
    else in.url = p;
    return in;
  };
  ffb::Job job;
  if (verbose) job.onLog = [](int, const std::string& l) { std::fprintf(stderr, "[log] %s\n", l.c_str()); };
  job.onProgress = [](const ffb::Progress& p) {
    std::fprintf(stderr, "\r%.1f%% t=%.2fs fps=%.0f speed=%.1fx   ", p.ratio * 100, p.time, p.fps, p.speed);
  };
  auto t0 = std::chrono::steady_clock::now();
  try {
    if (cmd == "caps") {
      std::cout << ffb::capabilities() << "\n";
    } else if (cmd == "probe") {
      std::cout << ffb::probe(job, input(pos.at(0)), opts).json << "\n";
    } else if (cmd == "transcode") {
      std::vector<ffb::Input> ins;
      for (auto& p : pos) ins.push_back(input(p));
      ffb::Output o;
      if (out != "-" && !mem) o.url = out;
      auto r = ffb::transcode(job, ins, o, opts);
      std::fprintf(stderr, "\n");
      std::cout << r.json << "\n";
      if (!r.bytes.empty()) {
        std::ofstream f(out == "-" ? "/dev/null" : out, std::ios::binary);
        f.write(reinterpret_cast<const char*>(r.bytes.data()), r.bytes.size());
        std::fprintf(stderr, "(%zu bytes from memory)\n", r.bytes.size());
      }
    } else if (cmd == "thumbnail") {
      auto r = ffb::thumbnail(job, input(pos.at(0)), opts);
      std::ofstream f(pos.at(1), std::ios::binary);
      f.write(reinterpret_cast<const char*>(r.bytes.data()), r.bytes.size());
      std::cout << r.json << "\n";
    } else if (cmd == "waveform") {
      auto r = ffb::waveform(job, input(pos.at(0)), opts);
      std::fprintf(stderr, "\n");
      std::cout << r.json << "\n";
      const float* v = reinterpret_cast<const float*>(r.bytes.data());
      size_t n = r.bytes.size() / 8;
      for (size_t i = 0; i < n && i < 16; i++) std::printf("%.3f/%.3f ", v[i], v[n + i]);
      std::printf("\n");
    } else if (cmd == "frames" || cmd == "samples") {
      auto rd = cmd == "frames" ? ffb::openFrames(job, input(pos.at(0)), opts) : ffb::openSamples(job, input(pos.at(0)), opts);
      std::cout << rd->info() << "\n";
      size_t n = 0, bytes = 0;
      double last = 0;
      while (auto f = rd->next()) {
        if (n == 0) std::printf("first: t=%.3f %dx%d %s %zu bytes planes=%zu samples=%d\n", f->time, f->width, f->height, f->format.c_str(), f->data.size(), f->planes.size(), f->samples);
        n++; bytes += f->data.size(); last = f->time;
      }
      std::printf("%zu %s, %zu bytes, last t=%.3f\n", n, cmd.c_str(), bytes, last);
    } else {
      std::fprintf(stderr, "unknown command %s\n", cmd.c_str());
      return 2;
    }
  } catch (const ffb::Error& e) {
    std::fprintf(stderr, "\nError %s: %s\n", ffb::codeName(e.code), e.what());
    return 1;
  }
  double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
  std::fprintf(stderr, "[%.0f ms]\n", ms);
  return 0;
}
