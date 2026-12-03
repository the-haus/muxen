#include "HybridFFmpeg.hpp"

#include <stdexcept>
#include <utility>

#include "json.hpp"

namespace margelo::nitro::ffmpegbindings {

using json = nlohmann::json;

// ---------------------------------------------------------------------------

SerialThread::SerialThread() {
  std::thread([st = state_] {
    while (true) {
      std::function<void()> fn;
      {
        std::unique_lock<std::mutex> l(st->m);
        st->cv.wait(l, [&] { return st->stopping || !st->q.empty(); });
        if (st->q.empty()) return;  // stopped, and nothing left to run
        fn = std::move(st->q.front());
        st->q.pop_front();
      }
      fn();
    }
  }).detach();
}

void SerialThread::post(std::function<void()> fn) {
  {
    std::lock_guard<std::mutex> l(state_->m);
    state_->q.push_back(std::move(fn));
  }
  state_->cv.notify_one();
}

void SerialThread::stop() {
  {
    std::lock_guard<std::mutex> l(state_->m);
    state_->stopping = true;
  }
  state_->cv.notify_one();
}

// ---------------------------------------------------------------------------

namespace {

/// Errors cross to JS as "CODE: message", which the shared layer maps to classes.
std::exception_ptr toJsError(const std::exception& e, const char* code) {
  return std::make_exception_ptr(std::runtime_error(std::string(code) + ": " + e.what()));
}

template <typename Fn>
std::exception_ptr guard(Fn&& fn) {
  try {
    fn();
    return nullptr;
  } catch (const ffb::Error& e) {
    return toJsError(e, ffb::codeName(e.code));
  } catch (const std::bad_alloc& e) {
    return toJsError(e, "LIMIT");
  } catch (const std::exception& e) {
    return toJsError(e, "INTERNAL");
  }
}

/// JS-owned ArrayBuffers may only be read on the JS thread: copy them now.
std::vector<std::shared_ptr<ArrayBuffer>> own(const std::vector<std::shared_ptr<ArrayBuffer>>& buffers) {
  std::vector<std::shared_ptr<ArrayBuffer>> out;
  out.reserve(buffers.size());
  for (const auto& b : buffers) out.push_back(b->isOwner() ? b : ArrayBuffer::copy(b));
  return out;
}

ffb::Input parseInput(const json& j, const std::vector<std::shared_ptr<ArrayBuffer>>& buffers) {
  ffb::Input in;
  std::string kind = j.at("kind");
  if (j.contains("format") && j["format"].is_string()) in.format = j["format"];
  if (kind == "url") {
    in.url = j.at("url");
  } else if (kind == "bytes") {
    size_t i = j.at("index");
    if (i >= buffers.size()) throw ffb::Error(ffb::Code::InvalidArgument, "input buffer index out of range");
    const auto& b = buffers[i];
    // The buffer outlives the job: the caller keeps `buffers` alive.
    in.source = std::make_shared<ffb::MemorySource>(b->data(), b->size());
  } else {
    throw ffb::Error(ffb::Code::InvalidArgument, "unknown input kind " + kind);
  }
  return in;
}

/// Streams output to JS as it is written. It can't seek, so the core writes
/// formats that need no going back (fragmented MP4). Nitro delivers the
/// chunks on the JS thread in order, ahead of the job's result.
class ChunkSink final : public ffb::ByteSink {
 public:
  explicit ChunkSink(std::function<void(const std::shared_ptr<ArrayBuffer>&)> cb) : cb_(std::move(cb)) {}
  int write(const uint8_t* buf, int size) override {
    if (size > 0) {
      cb_(ArrayBuffer::copy(buf, static_cast<size_t>(size)));
      count++;
    }
    return 0;
  }
  double count = 0;

 private:
  std::function<void(const std::shared_ptr<ArrayBuffer>&)> cb_;
};

ffb::Output parseOutput(const json& j, const std::optional<std::function<void(const std::shared_ptr<ArrayBuffer>&)>>& onChunk) {
  ffb::Output out;
  if (j.is_null()) return out;
  if (j.contains("format") && j["format"].is_string()) out.format = j["format"];
  std::string kind = j.at("kind");
  if (kind == "url") {
    out.url = j.at("url");
  } else if (kind == "sink") {
    if (!onChunk) throw ffb::Error(ffb::Code::InvalidArgument, "a sink output needs onChunk");
    out.sink = std::make_shared<ChunkSink>(*onChunk);
  } else if (kind != "memory") {
    throw ffb::Error(ffb::Code::InvalidArgument, "unknown output kind " + kind);
  }
  return out;
}

void configureJob(ffb::Job& job, const json& j) {
  job.threads = j.value("threads", 0);
  job.progressInterval = j.value("progressInterval", 100.0) / 1000.0;
  job.logLevel = j.value("logLevel", 24);
}

std::string progressJson(const ffb::Progress& p) {
  json j = {{"time", p.time}, {"duration", p.duration}, {"ratio", p.ratio}, {"frames", p.frames},
            {"fps", p.fps}, {"speed", p.speed}, {"bytes", p.bytes}};
  return j.dump();
}

NativeRunResult withBytes(std::string text, std::vector<uint8_t>&& bytes, std::optional<double> chunks = std::nullopt) {
  std::optional<std::shared_ptr<ArrayBuffer>> data;
  if (!bytes.empty()) data = ArrayBuffer::move(std::move(bytes));
  return NativeRunResult(std::move(text), std::move(data), chunks);
}

}  // namespace

// ---------------------------------------------------------------------------
// Tasks

std::shared_ptr<Promise<NativeRunResult>> HybridFFmpeg::run(
    double idNum, const std::string& task, const std::string& inputsJson, const std::vector<std::shared_ptr<ArrayBuffer>>& buffersIn,
    const std::string& outputJson, const std::string& optionsJson, const std::string& jobJson,
    const std::optional<std::function<void(const std::string&)>>& onProgress,
    const std::optional<std::function<void(double, const std::string&)>>& onLog,
    const std::optional<std::function<void(const std::shared_ptr<ArrayBuffer>&)>>& onChunk) {
  auto promise = Promise<NativeRunResult>::create();
  int id = static_cast<int>(idNum);
  auto job = std::make_shared<ffb::Job>();
  auto buffers = own(buffersIn);
  std::vector<ffb::Input> inputs;
  ffb::Output output;
  auto err = guard([&] {
    configureJob(*job, json::parse(jobJson));
    for (const auto& j : json::parse(inputsJson)) inputs.push_back(parseInput(j, buffers));
    output = parseOutput(json::parse(outputJson), onChunk);
  });
  if (err) {
    promise->reject(err);
    return promise;
  }
  if (onProgress) {
    auto cb = *onProgress;
    job->onProgress = [cb](const ffb::Progress& p) { cb(progressJson(p)); };
  }
  if (onLog) {
    auto cb = *onLog;
    job->onLog = [cb](int level, const std::string& line) { cb(static_cast<double>(level), line); };
  }
  {
    std::lock_guard<std::mutex> l(mutex_);
    jobs_[id] = job;
  }
  // The thread holds the object alive (shared_from_this) until the job ends.
  auto self = shared_cast<HybridFFmpeg>();
  std::thread([self, id, job, task, buffers = std::move(buffers), inputs = std::move(inputs), output = std::move(output),
               options = optionsJson, promise]() mutable {
    ffb::Result r;
    auto e = guard([&] {
      if (task == "probe") r = ffb::probe(*job, inputs.at(0), options);
      else if (task == "transcode") r = ffb::transcode(*job, inputs, output, options);
      else if (task == "thumbnail") r = ffb::thumbnail(*job, inputs.at(0), options);
      else if (task == "waveform") r = ffb::waveform(*job, inputs.at(0), options);
      else throw ffb::Error(ffb::Code::InvalidArgument, "unknown task " + task);
    });
    inputs.clear();
    buffers.clear();
    {
      std::lock_guard<std::mutex> l(self->mutex_);
      self->jobs_.erase(id);
    }
    std::optional<double> chunks;
    if (auto* cs = dynamic_cast<ChunkSink*>(output.sink.get())) chunks = cs->count;
    if (e) promise->reject(e);
    else promise->resolve(withBytes(std::move(r.json), std::move(r.bytes), chunks));
  }).detach();
  return promise;
}

void HybridFFmpeg::cancel(double idNum) {
  int id = static_cast<int>(idNum);
  std::lock_guard<std::mutex> l(mutex_);
  if (auto it = jobs_.find(id); it != jobs_.end()) it->second->cancel();
  if (auto it = readers_.find(id); it != readers_.end()) it->second->job.cancel();
}

// ---------------------------------------------------------------------------
// Readers

std::shared_ptr<Promise<std::string>> HybridFFmpeg::openReader(double idNum, const std::string& kind, const std::string& inputJson,
                                                               const std::vector<std::shared_ptr<ArrayBuffer>>& buffers,
                                                               const std::string& optionsJson, const std::string& jobJson) {
  auto promise = Promise<std::string>::create();
  int id = static_cast<int>(idNum);
  auto r = std::make_shared<Reader>();
  r->buffers = own(buffers);
  json in, jj;
  auto err = guard([&] {
    in = json::parse(inputJson);
    jj = json::parse(jobJson);
    configureJob(r->job, jj);
  });
  if (err) {
    promise->reject(err);
    return promise;
  }
  {
    std::lock_guard<std::mutex> l(mutex_);
    readers_[id] = r;
  }
  std::weak_ptr<Reader> weak = r;
  r->thread.post([weak, kind, in, options = optionsJson, promise]() {
    auto r = weak.lock();
    if (!r) return promise->reject(std::make_exception_ptr(std::runtime_error("ABORTED: the reader was closed")));
    std::string info;
    auto e = guard([&] {
      ffb::Input input = parseInput(in, r->buffers);
      r->reader = kind == "frames" ? ffb::openFrames(r->job, input, options) : ffb::openSamples(r->job, input, options);
      info = r->reader->info();
    });
    if (e) promise->reject(e);
    else promise->resolve(std::move(info));
  });
  return promise;
}

std::shared_ptr<Promise<NativeRunResult>> HybridFFmpeg::readNext(double idNum) {
  auto promise = Promise<NativeRunResult>::create();
  std::shared_ptr<Reader> r;
  {
    std::lock_guard<std::mutex> l(mutex_);
    auto it = readers_.find(static_cast<int>(idNum));
    if (it != readers_.end()) r = it->second;
  }
  if (!r) {
    promise->resolve(NativeRunResult("null", std::nullopt, std::nullopt));
    return promise;
  }
  std::weak_ptr<Reader> weak = r;
  r->thread.post([weak, promise]() {
    auto r = weak.lock();
    if (!r || !r->reader) return promise->resolve(NativeRunResult("null", std::nullopt, std::nullopt));
    std::optional<ffb::Frame> f;
    auto e = guard([&] { f = r->reader->next(); });
    if (e) return promise->reject(e);
    if (!f) return promise->resolve(NativeRunResult("null", std::nullopt, std::nullopt));
    json j = {{"time", f->time}, {"duration", f->duration}, {"width", f->width}, {"height", f->height},
              {"channels", f->channels}, {"sampleRate", f->sampleRate}, {"samples", f->samples},
              {"keyframe", f->keyframe}, {"format", f->format}, {"planes", f->planes}};
    promise->resolve(withBytes(j.dump(), std::move(f->data)));
  });
  return promise;
}

std::shared_ptr<Promise<void>> HybridFFmpeg::closeReader(double idNum) {
  auto promise = Promise<void>::create();
  std::shared_ptr<Reader> r;
  {
    std::lock_guard<std::mutex> l(mutex_);
    auto it = readers_.find(static_cast<int>(idNum));
    if (it != readers_.end()) {
      r = it->second;
      readers_.erase(it);
    }
  }
  if (!r) {
    promise->resolve();
    return promise;
  }
  r->job.cancel();
  // The last step frees the decoder on the reader's own thread, then the
  // reader (and its thread) go away with the last reference.
  r->thread.post([r, promise]() mutable {
    r->reader.reset();
    r.reset();
    promise->resolve();
  });
  return promise;
}

// ---------------------------------------------------------------------------

std::string HybridFFmpeg::capabilities() { return ffb::capabilities(); }
std::string HybridFFmpeg::version() { return ffb::ffmpegVersion(); }

}  // namespace margelo::nitro::ffmpegbindings
