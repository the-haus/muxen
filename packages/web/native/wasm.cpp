// The WebAssembly bridge: a C API over the core for src/worker.ts.
//
// Threads (the -mt build): every task and every reader runs on its own
// pthread. The thread that loaded the module (the "host", a Web Worker) only
// dispatches, so it stays free to start the pthreads FFmpeg asks for on
// demand: no pool to size up front, no deadlock when a codec wants one more
// thread. Callbacks into JS (reads from a Blob, progress, logs, results) are
// proxied to the host: synchronously when the job needs an answer (a read),
// asynchronously otherwise.
//
// Single-threaded build (-st, for pages that aren't cross-origin isolated):
// the same calls run inline on the host and complete before they return.
//
// Strings and results cross as pointers into the heap; JS copies them out and
// frees them with ffb_free.

#include <emscripten.h>
#include <emscripten/threading.h>

#include <atomic>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#ifdef __EMSCRIPTEN_PTHREADS__
#include <thread>
#endif

#include "ffb/ffb.hpp"
#include "json.hpp"

using json = nlohmann::json;

namespace {

char* dup(const std::string& s) {
  char* p = static_cast<char*>(std::malloc(s.size() + 1));
  std::memcpy(p, s.c_str(), s.size() + 1);
  return p;
}

// ---------------------------------------------------------------------------
// JS sources and sinks, reached through the host thread.
//
// The heap can grow past 2 GB (MAXIMUM_MEMORY=4GB; a burst of concurrent jobs
// does): pointers reach JS as signed 32-bit numbers, so each is made unsigned
// (>>> 0) before it indexes the heap.

// Reads `len` bytes at `offset` of JS source `id` into `dst`; returns the count or -1.
EM_JS(int, js_source_read, (int id, double offset, uint8_t* dst, int len), {
  return Module.ffbSourceRead(id, offset, dst >>> 0, len);
});
EM_JS(int, js_sink_write, (int id, const uint8_t* src, int len), {
  return Module.ffbSinkWrite(id, src >>> 0, len);
});
EM_JS(double, js_sink_seek, (int id, double pos), {
  return Module.ffbSinkSeek(id, pos);
});
EM_JS(void, js_event, (int jobId, int kind, char* text), {
  // kind 0: progress JSON, 1: log "level\tline". Takes ownership of text.
  Module.ffbEvent(jobId, kind, text >>> 0);
});
EM_JS(void, js_complete, (int jobId, int ok, char* jsonText, uint8_t* data, int dataLen, char* code), {
  // Takes ownership of jsonText, data and code.
  Module.ffbComplete(jobId, ok, jsonText >>> 0, data >>> 0, dataLen, code >>> 0);
});

#ifdef __EMSCRIPTEN_PTHREADS__
// Calls into JS run on the host thread (the worker that loaded the module):
// the sources, sinks and callbacks live there. Through Emscripten's system
// queue, which the host drains whenever it's idle.
void runCall(void* p) { (*static_cast<std::function<void()>*>(p))(); }
void runCallOnce(void* p) {
  std::unique_ptr<std::function<void()>> f(static_cast<std::function<void()>*>(p));
  (*f)();
}

template <typename Fn>
void onHostSync(Fn&& fn) {
  if (emscripten_is_main_runtime_thread()) {
    fn();
    return;
  }
  std::function<void()> f(fn);
  emscripten_sync_run_in_main_runtime_thread(EM_FUNC_SIG_VI, runCall, &f);
}

void onHostAsync(std::function<void()> fn) {
  if (emscripten_is_main_runtime_thread()) {
    fn();
    return;
  }
  emscripten_async_run_in_main_runtime_thread(EM_FUNC_SIG_VI, runCallOnce, new std::function<void()>(std::move(fn)));
}
#else
template <typename Fn>
void onHostSync(Fn&& fn) { fn(); }
void onHostAsync(std::function<void()> fn) { fn(); }
#endif

int sourceRead(int id, int64_t offset, uint8_t* dst, int len) {
  int r = -1;
  onHostSync([&] { r = js_source_read(id, static_cast<double>(offset), dst, len); });
  return r;
}

int sinkWrite(int id, const uint8_t* src, int len) {
  int r = -1;
  onHostSync([&] { r = js_sink_write(id, src, len); });
  return r;
}

double sinkSeek(int id, double pos) {
  double r = -1;
  onHostSync([&] { r = js_sink_seek(id, pos); });
  return r;
}

void event(int jobId, int kind, const std::string& text) {
  char* t = dup(text);
  onHostAsync([=] { js_event(jobId, kind, t); });
}

void complete(int jobId, bool ok, const std::string& text, std::vector<uint8_t>* bytes, const std::string& code) {
  char* j = dup(text);
  char* c = dup(code);
  uint8_t* data = nullptr;
  int len = 0;
  if (bytes && !bytes->empty()) {
    len = static_cast<int>(bytes->size());
    data = static_cast<uint8_t*>(std::malloc(len));
    std::memcpy(data, bytes->data(), len);
  }
  onHostAsync([=] { js_complete(jobId, ok ? 1 : 0, j, data, len, c); });
}

/// A source the host reads: a Blob (FileReaderSync), bytes, or ranges over HTTP.
class JsSource final : public ffb::ByteSource {
 public:
  JsSource(int id, int64_t size, ffb::Job& job) : id_(id), size_(size), job_(job) {}
  int read(uint8_t* buf, int size) override {
    if (job_.cancelled()) return -1;
    if (pos_ >= size_) return 0;
    int want = static_cast<int>(std::min<int64_t>(size, size_ - pos_));
    // Read ahead in 1 MiB blocks: each call crosses to the host thread.
    if (pos_ >= blockStart_ && pos_ < blockStart_ + static_cast<int64_t>(block_.size())) {
      int n = static_cast<int>(std::min<int64_t>(want, blockStart_ + block_.size() - pos_));
      std::memcpy(buf, block_.data() + (pos_ - blockStart_), n);
      pos_ += n;
      return n;
    }
    if (want >= kBlock) {
      int n = sourceRead(id_, pos_, buf, want);
      if (n > 0) pos_ += n;
      return n;
    }
    int ask = static_cast<int>(std::min<int64_t>(kBlock, size_ - pos_));
    block_.resize(ask);
    int n = sourceRead(id_, pos_, block_.data(), ask);
    if (n < 0) return -1;
    block_.resize(n);
    blockStart_ = pos_;
    int m = std::min(want, n);
    std::memcpy(buf, block_.data(), m);
    pos_ += m;
    return m;
  }
  int64_t seek(int64_t offset, int whence) override {
    int64_t base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? pos_ : size_;
    int64_t to = base + offset;
    if (to < 0) return -1;
    pos_ = to;
    return to;
  }
  int64_t size() override { return size_; }
  bool seekable() const override { return true; }

 private:
  static constexpr int kBlock = 1 << 20;
  int id_;
  int64_t size_;
  ffb::Job& job_;
  int64_t pos_ = 0;
  std::vector<uint8_t> block_;
  int64_t blockStart_ = 0;
};

class JsSink final : public ffb::ByteSink {
 public:
  JsSink(int id, bool seekable) : id_(id), seekable_(seekable) {}
  int write(const uint8_t* buf, int size) override {
    int r = sinkWrite(id_, buf, size);
    if (r < 0) return r;
    pos_ += size;
    return 0;
  }
  int64_t seek(int64_t offset, int whence) override {
    if (!seekable_) return -1;
    int64_t to = whence == SEEK_SET ? offset : whence == SEEK_CUR ? pos_ + offset : -1;
    if (to < 0) return -1;
    double r = sinkSeek(id_, static_cast<double>(to));
    if (r < 0) return -1;
    pos_ = to;
    return to;
  }
  bool seekable() const override { return seekable_; }

 private:
  int id_;
  bool seekable_;
  int64_t pos_ = 0;
};

// ---------------------------------------------------------------------------
// Jobs

struct Task {
  int id;
  ffb::Job job;
  std::vector<ffb::Input> inputs;
  ffb::Output output;
  std::string kind, options;
};

std::mutex tasksMutex;
std::map<int, std::shared_ptr<Task>> tasks;
std::atomic<int> nextId{1};

ffb::Input parseInput(const json& j, ffb::Job& job) {
  ffb::Input in;
  std::string kind = j.at("kind");
  if (j.contains("format") && j["format"].is_string()) in.format = j["format"];
  if (kind == "url") {
    in.url = j.at("url");
  } else if (kind == "js") {
    in.source = std::make_shared<JsSource>(j.at("id").get<int>(), j.at("size").get<int64_t>(), job);
  } else {
    throw ffb::Error(ffb::Code::InvalidArgument, "unknown input kind " + kind);
  }
  return in;
}

ffb::Output parseOutput(const json& j) {
  ffb::Output out;
  if (j.is_null()) return out;
  if (j.contains("format") && j["format"].is_string()) out.format = j["format"];
  std::string kind = j.at("kind");
  if (kind == "sink") out.sink = std::make_shared<JsSink>(j.at("id").get<int>(), j.value("seekable", false));
  else if (kind != "memory") throw ffb::Error(ffb::Code::InvalidArgument, "unknown output kind " + kind);
  return out;
}

void configure(int id, ffb::Job& job, const json& jobJson) {
  job.threads = jobJson.value("threads", 0);
  job.progressInterval = jobJson.value("progressInterval", 100) / 1000.0;
  job.logLevel = jobJson.value("logLevel", 24);
  if (jobJson.value("progress", false)) {
    job.onProgress = [id](const ffb::Progress& p) {
      json j = {{"time", p.time}, {"duration", p.duration}, {"ratio", p.ratio}, {"frames", p.frames},
                {"fps", p.fps}, {"speed", p.speed}, {"bytes", p.bytes}, {"stage", p.stage}, {"etaMs", p.etaMs}};
      event(id, 0, j.dump());
    };
  }
  if (jobJson.value("log", false)) {
    job.onLog = [id](int level, const std::string& line) { event(id, 1, std::to_string(level) + "\t" + line); };
  }
}

void execute(std::shared_ptr<Task> t) {
  ffb::Result r;
  try {
    if (t->kind == "probe") r = ffb::probe(t->job, t->inputs.at(0), t->options);
    else if (t->kind == "transcode") r = ffb::transcode(t->job, t->inputs, t->output, t->options);
    else if (t->kind == "thumbnail") r = ffb::thumbnail(t->job, t->inputs.at(0), t->options);
    else if (t->kind == "waveform") r = ffb::waveform(t->job, t->inputs.at(0), t->options);
    else throw ffb::Error(ffb::Code::InvalidArgument, "unknown task " + t->kind);
    t->inputs.clear();
    complete(t->id, true, r.json, &r.bytes, "");
  } catch (const ffb::Error& e) {
    complete(t->id, false, e.what(), nullptr, ffb::codeName(e.code));
  } catch (const std::bad_alloc&) {
    complete(t->id, false, "out of memory", nullptr, "LIMIT");
  } catch (const std::exception& e) {
    complete(t->id, false, e.what(), nullptr, "INTERNAL");
  }
  std::lock_guard<std::mutex> l(tasksMutex);
  tasks.erase(t->id);
}

// ---------------------------------------------------------------------------
// Readers: one executor thread each, running open/next/close in order.

class Executor {
 public:
#ifdef __EMSCRIPTEN_PTHREADS__
  // The thread owns its state too: the last task it runs may drop the last
  // reference to this Executor (closing a reader), and the loop must outlive that.
  Executor() : state_(std::make_shared<State>()) {
    std::thread([s = state_] { loop(s); }).detach();
  }
  ~Executor() { stop(); }
  void post(std::function<void()> fn) {
    {
      std::lock_guard<std::mutex> l(state_->m);
      state_->q.push_back(std::move(fn));
    }
    state_->cv.notify_one();
  }
  void stop() {
    {
      std::lock_guard<std::mutex> l(state_->m);
      if (state_->stopping) return;
      state_->stopping = true;
    }
    state_->cv.notify_one();
  }

 private:
  struct State {
    std::mutex m;
    std::condition_variable cv;
    std::deque<std::function<void()>> q;
    bool stopping = false;
  };
  static void loop(std::shared_ptr<State> s) {
    while (true) {
      std::function<void()> fn;
      {
        std::unique_lock<std::mutex> l(s->m);
        s->cv.wait(l, [&] { return !s->q.empty() || s->stopping; });
        if (s->q.empty()) return;  // stopping, and everything posted has run
        fn = std::move(s->q.front());
        s->q.pop_front();
      }
      fn();
    }
  }
  std::shared_ptr<State> state_;
#else
  void post(std::function<void()> fn) { fn(); }
  void stop() {}
#endif
};

struct ReaderTask {
  int id;
  ffb::Job job;
  std::unique_ptr<ffb::Reader> reader;
  std::shared_ptr<Executor> exec = std::make_shared<Executor>();
};

std::map<int, std::shared_ptr<ReaderTask>> readers;

void completeFrame(int id, std::optional<ffb::Frame>& f) {
  if (!f) {
    complete(id, true, "null", nullptr, "");
    return;
  }
  json j = {{"time", f->time}, {"duration", f->duration}, {"width", f->width}, {"height", f->height},
            {"channels", f->channels}, {"sampleRate", f->sampleRate}, {"samples", f->samples},
            {"keyframe", f->keyframe}, {"format", f->format}, {"planes", f->planes}};
  complete(id, true, j.dump(), &f->data, "");
}

template <typename Fn>
void guarded(int id, Fn fn) {
  try {
    fn();
  } catch (const ffb::Error& e) {
    complete(id, false, e.what(), nullptr, ffb::codeName(e.code));
  } catch (const std::bad_alloc&) {
    complete(id, false, "out of memory", nullptr, "LIMIT");
  } catch (const std::exception& e) {
    complete(id, false, e.what(), nullptr, "INTERNAL");
  }
}

// ---------------------------------------------------------------------------
// Transcode sessions: a transcode whose video the page encodes (WebCodecs).
// Like a reader, one executor thread runs its steps in order; packets coming
// back from the page are queued on it between the steps.

struct SessionTask {
  int id;
  ffb::Job job;
  std::unique_ptr<ffb::TranscodeSession> session;
  std::shared_ptr<Executor> exec = std::make_shared<Executor>();
  // A packet that failed to go in: the next step reports it.
  std::string error, errorCode;
};

std::map<int, std::shared_ptr<SessionTask>> sessions;

std::shared_ptr<SessionTask> findSession(int id) {
  std::lock_guard<std::mutex> l(tasksMutex);
  auto it = sessions.find(id);
  return it == sessions.end() ? nullptr : it->second;
}

void throwIfFailed(SessionTask& s) {
  if (s.error.empty()) return;
  ffb::Code code = ffb::Code::Internal;
  for (auto c : {ffb::Code::InvalidArgument, ffb::Code::InvalidInput, ffb::Code::NoStream, ffb::Code::Unsupported,
                 ffb::Code::Aborted, ffb::Code::Limit, ffb::Code::Io, ffb::Code::Internal})
    if (s.errorCode == ffb::codeName(c)) code = c;
  throw ffb::Error(code, s.error);
}

}  // namespace

extern "C" {

/// Starts a task; completion arrives through Module.ffbComplete(id, …).
EMSCRIPTEN_KEEPALIVE int ffb_start(const char* kind, const char* inputsJson, const char* outputJson, const char* options, const char* jobJson) {
  auto t = std::make_shared<Task>();
  t->id = nextId++;
  t->kind = kind;
  t->options = options;
  try {
    configure(t->id, t->job, json::parse(jobJson));
    for (const auto& j : json::parse(inputsJson)) t->inputs.push_back(parseInput(j, t->job));
    t->output = parseOutput(json::parse(outputJson));
  } catch (const std::exception& e) {
    complete(t->id, false, e.what(), nullptr, "INVALID_ARGUMENT");
    return t->id;
  }
  {
    std::lock_guard<std::mutex> l(tasksMutex);
    tasks[t->id] = t;
  }
#ifdef __EMSCRIPTEN_PTHREADS__
  std::thread([t] { execute(t); }).detach();
#else
  execute(t);
#endif
  return t->id;
}

EMSCRIPTEN_KEEPALIVE void ffb_cancel(int id) {
  std::lock_guard<std::mutex> l(tasksMutex);
  auto it = tasks.find(id);
  if (it != tasks.end()) it->second->job.cancel();
  auto r = readers.find(id);
  if (r != readers.end()) r->second->job.cancel();
  auto s = sessions.find(id);
  if (s != sessions.end()) s->second->job.cancel();
}

/// Opens a reader; the id doubles as the completion id of each step.
EMSCRIPTEN_KEEPALIVE int ffb_reader_open(const char* kind, const char* inputJson, const char* options, const char* jobJson) {
  auto r = std::make_shared<ReaderTask>();
  r->id = nextId++;
  std::string k = kind, o = options;
  json in, jj;
  try {
    in = json::parse(inputJson);
    jj = json::parse(jobJson);
  } catch (const std::exception& e) {
    complete(r->id, false, e.what(), nullptr, "INVALID_ARGUMENT");
    return r->id;
  }
  {
    std::lock_guard<std::mutex> l(tasksMutex);
    readers[r->id] = r;
  }
  r->job.threads = jj.value("threads", 0);
  r->exec->post([r, k, o, in]() {
    guarded(r->id, [&] {
      ffb::Input input = parseInput(in, r->job);
      r->reader = k == "frames" ? ffb::openFrames(r->job, input, o) : ffb::openSamples(r->job, input, o);
      complete(r->id, true, r->reader->info(), nullptr, "");
    });
  });
  return r->id;
}

EMSCRIPTEN_KEEPALIVE void ffb_reader_next(int id) {
  std::shared_ptr<ReaderTask> r;
  {
    std::lock_guard<std::mutex> l(tasksMutex);
    auto it = readers.find(id);
    if (it == readers.end()) {
      complete(id, true, "null", nullptr, "");
      return;
    }
    r = it->second;
  }
  r->exec->post([r]() {
    guarded(r->id, [&] {
      auto f = r->reader ? r->reader->next() : std::nullopt;
      completeFrame(r->id, f);
    });
  });
}

EMSCRIPTEN_KEEPALIVE void ffb_reader_close(int id) {
  std::shared_ptr<ReaderTask> r;
  {
    std::lock_guard<std::mutex> l(tasksMutex);
    auto it = readers.find(id);
    if (it == readers.end()) return;
    r = it->second;
    readers.erase(it);
  }
  r->job.cancel();
  r->exec->post([r]() { r->reader.reset(); });
  r->exec->stop();
}

/// Opens a transcode session; completes with the encoder config (or "null").
/// The id doubles as the completion id of each step.
EMSCRIPTEN_KEEPALIVE int ffb_session_open(const char* inputsJson, const char* outputJson, const char* options, const char* jobJson) {
  auto s = std::make_shared<SessionTask>();
  s->id = nextId++;
  json ins, out, jj;
  try {
    ins = json::parse(inputsJson);
    out = json::parse(outputJson);
    jj = json::parse(jobJson);
  } catch (const std::exception& e) {
    complete(s->id, false, e.what(), nullptr, "INVALID_ARGUMENT");
    return s->id;
  }
  configure(s->id, s->job, jj);
  {
    std::lock_guard<std::mutex> l(tasksMutex);
    sessions[s->id] = s;
  }
  std::string o = options;
  s->exec->post([s, ins, out, o]() {
    guarded(s->id, [&] {
      std::vector<ffb::Input> inputs;
      for (const auto& j : ins) inputs.push_back(parseInput(j, s->job));
      s->session = ffb::openTranscode(s->job, std::move(inputs), parseOutput(out), o);
      complete(s->id, true, s->session->config(), nullptr, "");
    });
  });
  return s->id;
}

/// The next frame for the page's encoder: JSON (timestamp, duration, keyframe, size) + I420 bytes, or "null" at the end.
EMSCRIPTEN_KEEPALIVE void ffb_session_next(int id) {
  auto s = findSession(id);
  if (!s) return complete(id, false, "the session is closed", nullptr, "ABORTED");
  s->exec->post([s]() {
    guarded(s->id, [&] {
      throwIfFailed(*s);
      if (!s->session) throw ffb::Error(ffb::Code::Aborted, "the session is closed");
      auto f = s->session->next();
      if (!f) return complete(s->id, true, "null", nullptr, "");
      json j = {{"timestamp", f->timestamp}, {"duration", f->duration}, {"keyframe", f->keyframe},
                {"width", f->width}, {"height", f->height}};
      complete(s->id, true, j.dump(), &f->data, "");
    });
  });
}

/// An encoded frame from the page. Takes ownership of data and config (from ffb_malloc).
EMSCRIPTEN_KEEPALIVE void ffb_session_packet(int id, uint8_t* data, int size, double timestamp, int keyframe, uint8_t* config, int configSize) {
  auto s = findSession(id);
  if (!s) {
    std::free(data);
    std::free(config);
    return;
  }
  s->exec->post([s, data, size, timestamp, keyframe, config, configSize]() {
    std::unique_ptr<uint8_t, decltype(&std::free)> d(data, &std::free), c(config, &std::free);
    if (!s->error.empty() || !s->session) return;
    try {
      s->session->packet(data, static_cast<size_t>(size), static_cast<int64_t>(timestamp), keyframe != 0, config,
                         static_cast<size_t>(std::max(0, configSize)));
    } catch (const ffb::Error& e) {
      s->error = e.what();
      s->errorCode = ffb::codeName(e.code);
    } catch (const std::exception& e) {
      s->error = e.what();
      s->errorCode = "INTERNAL";
    }
  });
}

/// After the last packet: the result (JSON + bytes when in memory). The session ends.
EMSCRIPTEN_KEEPALIVE void ffb_session_finish(int id, const char* encoder, int hardware) {
  auto s = findSession(id);
  if (!s) return complete(id, false, "the session is closed", nullptr, "ABORTED");
  std::string name = encoder;
  s->exec->post([s, name, hardware]() {
    guarded(s->id, [&] {
      throwIfFailed(*s);
      if (!s->session) throw ffb::Error(ffb::Code::Aborted, "the session is closed");
      ffb::Result r = s->session->finish(name, hardware != 0);
      complete(s->id, true, r.json, &r.bytes, "");
    });
  });
}

/// Ends a session, finished or not.
EMSCRIPTEN_KEEPALIVE void ffb_session_close(int id) {
  std::shared_ptr<SessionTask> s;
  {
    std::lock_guard<std::mutex> l(tasksMutex);
    auto it = sessions.find(id);
    if (it == sessions.end()) return;
    s = it->second;
    sessions.erase(it);
  }
  s->job.cancel();
  s->exec->post([s]() { s->session.reset(); });
  s->exec->stop();
}

// Starts `threads` threads that wait for one another, then end: the runtime
// gives each a Web Worker, and the workers stay in its pool for the jobs that
// follow. Returns at once; the host stays free to start the workers.
EMSCRIPTEN_KEEPALIVE void ffb_warm(int threads) {
#ifdef __EMSCRIPTEN_PTHREADS__
  if (threads < 2) return;
  std::thread([threads] {
    std::mutex m;
    std::condition_variable cv;
    int started = 1;
    std::vector<std::thread> all;
    for (int i = 1; i < threads; i++)
      all.emplace_back([&] {
        std::unique_lock<std::mutex> l(m);
        if (++started == threads) cv.notify_all();
        cv.wait(l, [&] { return started == threads; });
      });
    for (auto& t : all) t.join();
  }).detach();
#else
  (void)threads;
#endif
}

EMSCRIPTEN_KEEPALIVE char* ffb_capabilities() { return dup(ffb::capabilities()); }
EMSCRIPTEN_KEEPALIVE char* ffb_version() { return dup(ffb::ffmpegVersion()); }
EMSCRIPTEN_KEEPALIVE void ffb_free(void* p) { std::free(p); }
EMSCRIPTEN_KEEPALIVE void* ffb_malloc(int n) { return std::malloc(n); }

}  // extern "C"
