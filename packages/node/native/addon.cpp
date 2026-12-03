// The Node.js bridge: N-API over the core. Thin on purpose: every task runs
// on its own thread (never libuv's pool, which JS sources may need for their
// own reads), JS callbacks are reached through thread-safe functions, and the
// result settles a promise on the JS thread.
//
// JS sees (see src/native.ts):
//   run(task, inputs, output, optionsJson, job) → [Promise<{json, data?}>, cancel()]
//   open(kind, input, optionsJson, job)        → Promise<Reader>
//   reader.next() → Promise<Frame|null>, reader.close() → Promise<void>, reader.info
//   capabilities() → string, version() → string

#include <napi.h>

#include <condition_variable>
#include <cstring>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>

#include "ffb/ffb.hpp"

namespace {

// ---------------------------------------------------------------------------
// Errors cross as "CODE: message", with .code set too.

Napi::Error toJsError(Napi::Env env, const std::string& code, const std::string& message) {
  Napi::Error e = Napi::Error::New(env, code + ": " + message);
  e.Set("code", Napi::String::New(env, code));
  return e;
}

struct Failure {
  std::string code, message;
};

Failure failureOf(std::exception_ptr ep) {
  try {
    std::rethrow_exception(ep);
  } catch (const ffb::Error& e) {
    return {ffb::codeName(e.code), e.what()};
  } catch (const std::bad_alloc&) {
    return {"LIMIT", "out of memory"};
  } catch (const std::exception& e) {
    return {"INTERNAL", e.what()};
  } catch (...) {
    return {"INTERNAL", "unknown error"};
  }
}

// ---------------------------------------------------------------------------
// Calling JS from a job thread and waiting for its answer.

/// A one-shot rendezvous: the job thread waits, the JS thread fulfils.
struct Waiter {
  std::mutex m;
  std::condition_variable cv;
  bool done = false;
  bool failed = false;
  std::vector<uint8_t> bytes;
  bool isNull = false;
  int64_t number = 0;

  void fulfil(std::function<void(Waiter&)> fill) {
    {
      std::lock_guard<std::mutex> l(m);
      fill(*this);
      done = true;
    }
    cv.notify_all();
  }
  /// Waits, waking up to notice cancellation. False if cancelled.
  bool wait(ffb::Job& job) {
    std::unique_lock<std::mutex> l(m);
    while (!done) {
      cv.wait_for(l, std::chrono::milliseconds(50));
      if (job.cancelled() && !done) return false;
    }
    return true;
  }
};

/// Settles `w` from a JS value or promise, on the JS thread.
void settle(Napi::Env env, Napi::Value v, std::shared_ptr<Waiter> w, std::function<void(Waiter&, Napi::Value)> onValue) {
  if (v.IsPromise() || (v.IsObject() && v.As<Napi::Object>().Has("then") && v.As<Napi::Object>().Get("then").IsFunction())) {
    Napi::Object p = v.As<Napi::Object>();
    auto ok = Napi::Function::New(env, [w, onValue](const Napi::CallbackInfo& info) {
      Napi::Value val = info.Length() > 0 ? info[0] : info.Env().Undefined();
      w->fulfil([&](Waiter& x) { onValue(x, val); });
    });
    auto bad = Napi::Function::New(env, [w](const Napi::CallbackInfo&) { w->fulfil([](Waiter& x) { x.failed = true; }); });
    p.Get("then").As<Napi::Function>().Call(p, {ok, bad});
  } else {
    w->fulfil([&](Waiter& x) { onValue(x, v); });
  }
}

void copyBytes(Waiter& w, Napi::Value val) {
  if (val.IsNull() || val.IsUndefined()) {
    w.isNull = true;
    return;
  }
  if (val.IsTypedArray()) {
    auto ta = val.As<Napi::TypedArray>();
    auto buf = ta.ArrayBuffer();
    const uint8_t* p = static_cast<const uint8_t*>(buf.Data()) + ta.ByteOffset();
    w.bytes.assign(p, p + ta.ByteLength());
  } else if (val.IsArrayBuffer()) {
    auto ab = val.As<Napi::ArrayBuffer>();
    const uint8_t* p = static_cast<const uint8_t*>(ab.Data());
    w.bytes.assign(p, p + ab.ByteLength());
  } else {
    w.failed = true;
  }
}

/// A JS function callable from any thread; the call's result settles a Waiter.
class JsCall {
 public:
  JsCall(Napi::Env env, Napi::Function fn, const char* name) {
    tsfn_ = Napi::ThreadSafeFunction::New(env, fn, name, 0, 1);
  }
  ~JsCall() { tsfn_.Release(); }
  /// Queues fn(...args from make) on the JS thread; false if the env is gone.
  bool call(std::function<std::vector<napi_value>(Napi::Env)> make, std::shared_ptr<Waiter> w,
            std::function<void(Waiter&, Napi::Value)> onValue) {
    auto status = tsfn_.BlockingCall([make, w, onValue](Napi::Env env, Napi::Function fn) {
      try {
        Napi::Value v = fn.Call(make(env));
        settle(env, v, w, onValue);
      } catch (const Napi::Error&) {
        w->fulfil([](Waiter& x) { x.failed = true; });
      }
    });
    return status == napi_ok;
  }
  void unref(Napi::Env env) { tsfn_.Unref(env); }

 private:
  Napi::ThreadSafeFunction tsfn_;
};

/// A random-access JS reader as an ffb::ByteSource.
class JsRandomSource final : public ffb::ByteSource {
 public:
  JsRandomSource(Napi::Env env, Napi::Function read, int64_t size, ffb::Job& job)
      : call_(env, read, "ffb.read"), size_(size), job_(job) {}

  int read(uint8_t* buf, int size) override {
    if (pos_ >= size_) return 0;
    int64_t want = std::min<int64_t>(size, size_ - pos_);
    // Serve from the read-ahead block when possible: small reads stay local.
    if (pos_ >= blockStart_ && pos_ < blockStart_ + static_cast<int64_t>(block_.size())) {
      int64_t n = std::min<int64_t>(want, blockStart_ + block_.size() - pos_);
      std::memcpy(buf, block_.data() + (pos_ - blockStart_), n);
      pos_ += n;
      return static_cast<int>(n);
    }
    int64_t ask = std::max<int64_t>(want, kBlock);
    ask = std::min<int64_t>(ask, size_ - pos_);
    auto w = std::make_shared<Waiter>();
    int64_t offset = pos_;
    if (!call_.call([offset, ask](Napi::Env env) {
          return std::vector<napi_value>{Napi::Number::New(env, static_cast<double>(offset)), Napi::Number::New(env, static_cast<double>(ask))};
        }, w, copyBytes))
      return -1;
    if (!w->wait(job_) || w->failed) return -1;
    block_ = std::move(w->bytes);
    blockStart_ = offset;
    if (block_.empty()) return 0;
    int64_t n = std::min<int64_t>(want, block_.size());
    std::memcpy(buf, block_.data(), n);
    pos_ += n;
    return static_cast<int>(n);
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
  static constexpr int64_t kBlock = 1 << 20;
  JsCall call_;
  int64_t size_;
  int64_t pos_ = 0;
  ffb::Job& job_;
  std::vector<uint8_t> block_;
  int64_t blockStart_ = 0;
};

/// A front-to-back JS stream, made seekable by keeping what was read.
class JsStreamSource final : public ffb::ByteSource {
 public:
  JsStreamSource(Napi::Env env, Napi::Function read, int64_t sizeHint, ffb::Job& job)
      : call_(env, read, "ffb.stream"), sizeHint_(sizeHint), job_(job) {}

  int read(uint8_t* buf, int size) override {
    while (pos_ >= static_cast<int64_t>(data_.size()) && !ended_) pull();
    if (pos_ >= static_cast<int64_t>(data_.size())) return ended_ && !failed_ ? 0 : -1;
    int64_t n = std::min<int64_t>(size, data_.size() - pos_);
    std::memcpy(buf, data_.data() + pos_, n);
    pos_ += n;
    return static_cast<int>(n);
  }
  int64_t seek(int64_t offset, int whence) override {
    int64_t end = sizeHint_ >= 0 ? sizeHint_ : -1;
    int64_t base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? pos_ : end;
    if (whence == SEEK_END) {
      // Only possible once the whole stream has been read.
      while (!ended_) pull();
      base = static_cast<int64_t>(data_.size());
    }
    if (base < 0) return -1;
    int64_t to = base + offset;
    if (to < 0) return -1;
    while (to > static_cast<int64_t>(data_.size()) && !ended_) pull();
    if (to > static_cast<int64_t>(data_.size())) return -1;
    pos_ = to;
    return to;
  }
  int64_t size() override { return ended_ ? static_cast<int64_t>(data_.size()) : sizeHint_; }
  bool seekable() const override { return true; }

 private:
  void pull() {
    auto w = std::make_shared<Waiter>();
    if (!call_.call([](Napi::Env) { return std::vector<napi_value>{}; }, w, copyBytes) || !w->wait(job_) || w->failed) {
      ended_ = true;
      failed_ = true;
      return;
    }
    if (w->isNull) {
      ended_ = true;
      return;
    }
    data_.insert(data_.end(), w->bytes.begin(), w->bytes.end());
  }
  JsCall call_;
  int64_t sizeHint_;
  ffb::Job& job_;
  std::vector<uint8_t> data_;
  int64_t pos_ = 0;
  bool ended_ = false, failed_ = false;
};

/// A JS sink { write(chunk), seek?(pos) } as an ffb::ByteSink.
class JsSink final : public ffb::ByteSink {
 public:
  JsSink(Napi::Env env, Napi::Function write, Napi::Value seek, ffb::Job& job) : write_(env, write, "ffb.write"), job_(job) {
    if (seek.IsFunction()) seek_ = std::make_unique<JsCall>(env, seek.As<Napi::Function>(), "ffb.seek");
  }
  int write(const uint8_t* buf, int size) override {
    auto copy = std::make_shared<std::vector<uint8_t>>(buf, buf + size);
    auto w = std::make_shared<Waiter>();
    if (!write_.call([copy](Napi::Env env) {
          auto b = Napi::Buffer<uint8_t>::Copy(env, copy->data(), copy->size());
          return std::vector<napi_value>{b};
        }, w, [](Waiter&, Napi::Value) {}))
      return -1;
    if (!w->wait(job_) || w->failed) return -1;
    pos_ += size;
    return 0;
  }
  int64_t seek(int64_t offset, int whence) override {
    if (!seek_) return -1;
    int64_t to = whence == SEEK_SET ? offset : whence == SEEK_CUR ? pos_ + offset : -1;
    if (to < 0) return -1;
    auto w = std::make_shared<Waiter>();
    if (!seek_->call([to](Napi::Env env) { return std::vector<napi_value>{Napi::Number::New(env, static_cast<double>(to))}; }, w,
                     [](Waiter&, Napi::Value) {}))
      return -1;
    if (!w->wait(job_) || w->failed) return -1;
    pos_ = to;
    return to;
  }
  bool seekable() const override { return seek_ != nullptr; }

 private:
  JsCall write_;
  std::unique_ptr<JsCall> seek_;
  ffb::Job& job_;
  int64_t pos_ = 0;
};

// ---------------------------------------------------------------------------
// A job: inputs/outputs resolved on the JS thread, run on its own thread.

const char* levelName(int level) {
  if (level <= 16) return "error";
  if (level <= 24) return "warning";
  if (level <= 32) return "info";
  if (level <= 40) return "verbose";
  return "debug";
}

int levelNumber(const std::string& s) {
  if (s == "quiet") return -8;
  if (s == "error") return 16;
  if (s == "info") return 32;
  if (s == "verbose") return 40;
  if (s == "debug") return 48;
  return 24;
}

struct JobContext {
  ffb::Job job;
  std::vector<Napi::Reference<Napi::Value>> keep;  // byte inputs, alive for the job
  Napi::ThreadSafeFunction progress, log;
  bool hasProgress = false, hasLog = false;

  void configure(Napi::Env env, Napi::Object j) {
    job.threads = j.Has("threads") ? j.Get("threads").As<Napi::Number>().Int32Value() : 0;
    job.progressInterval = j.Has("progressInterval") ? j.Get("progressInterval").As<Napi::Number>().DoubleValue() / 1000.0 : 0.1;
    job.logLevel = j.Has("logLevel") && j.Get("logLevel").IsString() ? levelNumber(j.Get("logLevel").As<Napi::String>()) : 24;
    if (j.Has("onProgress") && j.Get("onProgress").IsFunction()) {
      progress = Napi::ThreadSafeFunction::New(env, j.Get("onProgress").As<Napi::Function>(), "ffb.progress", 0, 1);
      hasProgress = true;
      job.onProgress = [this](const ffb::Progress& p) {
        auto copy = new ffb::Progress(p);
        progress.NonBlockingCall(copy, [](Napi::Env env, Napi::Function fn, ffb::Progress* p) {
          Napi::Object o = Napi::Object::New(env);
          o.Set("time", p->time);
          o.Set("duration", p->duration);
          o.Set("ratio", p->ratio);
          o.Set("frames", static_cast<double>(p->frames));
          o.Set("fps", p->fps);
          o.Set("speed", p->speed);
          o.Set("bytes", static_cast<double>(p->bytes));
          delete p;
          try { fn.Call({o}); } catch (...) {}
        });
      };
    }
    if (j.Has("onLog") && j.Get("onLog").IsFunction()) {
      log = Napi::ThreadSafeFunction::New(env, j.Get("onLog").As<Napi::Function>(), "ffb.log", 0, 1);
      hasLog = true;
      job.onLog = [this](int level, const std::string& line) {
        auto copy = new std::pair<int, std::string>(level, line);
        log.NonBlockingCall(copy, [](Napi::Env env, Napi::Function fn, std::pair<int, std::string>* l) {
          auto lvl = Napi::String::New(env, levelName(l->first));
          auto msg = Napi::String::New(env, l->second);
          delete l;
          try { fn.Call({lvl, msg}); } catch (...) {}
        });
      };
    }
  }

  ~JobContext() {
    if (hasProgress) progress.Release();
    if (hasLog) log.Release();
  }

  ffb::Input input(Napi::Env env, Napi::Object o) {
    ffb::Input in;
    std::string kind = o.Get("kind").As<Napi::String>();
    if (o.Has("format") && o.Get("format").IsString()) in.format = o.Get("format").As<Napi::String>();
    if (kind == "url") {
      in.url = o.Get("url").As<Napi::String>();
    } else if (kind == "bytes") {
      auto ta = o.Get("data").As<Napi::TypedArray>();
      keep.push_back(Napi::Persistent(static_cast<Napi::Value>(ta)));
      auto buf = ta.ArrayBuffer();
      const uint8_t* p = static_cast<const uint8_t*>(buf.Data()) + ta.ByteOffset();
      in.source = std::make_shared<ffb::MemorySource>(p, ta.ByteLength());
    } else if (kind == "random") {
      auto read = o.Get("read").As<Napi::Function>();
      int64_t size = static_cast<int64_t>(o.Get("size").As<Napi::Number>().DoubleValue());
      in.source = std::make_shared<JsRandomSource>(env, read, size, job);
    } else if (kind == "stream") {
      auto read = o.Get("read").As<Napi::Function>();
      int64_t size = o.Has("size") && o.Get("size").IsNumber() ? static_cast<int64_t>(o.Get("size").As<Napi::Number>().DoubleValue()) : -1;
      in.source = std::make_shared<JsStreamSource>(env, read, size, job);
    } else {
      throw Napi::TypeError::New(env, "INVALID_ARGUMENT: unknown input kind " + kind);
    }
    return in;
  }

  ffb::Output output(Napi::Env env, Napi::Value v) {
    ffb::Output out;
    if (v.IsNull() || v.IsUndefined()) return out;
    Napi::Object o = v.As<Napi::Object>();
    std::string kind = o.Get("kind").As<Napi::String>();
    if (o.Has("format") && o.Get("format").IsString()) out.format = o.Get("format").As<Napi::String>();
    if (kind == "url") out.url = o.Get("url").As<Napi::String>();
    else if (kind == "sink") out.sink = std::make_shared<JsSink>(env, o.Get("write").As<Napi::Function>(), o.Get("seek"), job);
    else if (kind != "memory") throw Napi::TypeError::New(env, "INVALID_ARGUMENT: unknown output kind " + kind);
    return out;
  }
};

/// Settles a promise from a job thread.
struct Completion {
  Napi::Promise::Deferred deferred;
  Napi::ThreadSafeFunction tsfn;
};

Napi::Value Run(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  std::string task = info[0].As<Napi::String>();
  Napi::Array inputs = info[1].As<Napi::Array>();
  Napi::Value outputVal = info[2];
  std::string options = info[3].As<Napi::String>();
  Napi::Object jobObj = info[4].As<Napi::Object>();

  auto ctx = std::make_shared<JobContext>();
  ctx->configure(env, jobObj);
  std::vector<ffb::Input> ins;
  for (uint32_t i = 0; i < inputs.Length(); i++) ins.push_back(ctx->input(env, inputs.Get(i).As<Napi::Object>()));
  ffb::Output out = ctx->output(env, outputVal);

  auto deferred = Napi::Promise::Deferred::New(env);
  struct Outcome {
    ffb::Result result;
    Failure failure;
    bool ok = false;
  };
  auto outcome = std::make_shared<Outcome>();
  auto done = Napi::ThreadSafeFunction::New(env, Napi::Function::New(env, [](const Napi::CallbackInfo&) {}), "ffb.done", 0, 1);
  auto settleOnJs = std::make_shared<Napi::Promise::Deferred>(deferred);

  std::thread([ctx, task, ins = std::move(ins), out = std::move(out), options, outcome, done, settleOnJs]() mutable {
    try {
      if (task == "probe") outcome->result = ffb::probe(ctx->job, ins.at(0), options);
      else if (task == "transcode") outcome->result = ffb::transcode(ctx->job, ins, out, options);
      else if (task == "thumbnail") outcome->result = ffb::thumbnail(ctx->job, ins.at(0), options);
      else if (task == "waveform") outcome->result = ffb::waveform(ctx->job, ins.at(0), options);
      else throw ffb::Error(ffb::Code::InvalidArgument, "unknown task " + task);
      outcome->ok = true;
    } catch (...) {
      outcome->failure = failureOf(std::current_exception());
    }
    // Free inputs (and JS callbacks) before settling.
    ins.clear();
    out = ffb::Output{};
    done.BlockingCall([outcome, settleOnJs, ctx](Napi::Env env, Napi::Function) {
      if (outcome->ok) {
        Napi::Object r = Napi::Object::New(env);
        r.Set("json", outcome->result.json);
        if (!outcome->result.bytes.empty()) {
          auto* bytes = new std::vector<uint8_t>(std::move(outcome->result.bytes));
          r.Set("data", Napi::Buffer<uint8_t>::NewOrCopy(env, bytes->data(), bytes->size(), [](Napi::Env, uint8_t*, std::vector<uint8_t>* v) { delete v; }, bytes));
        }
        settleOnJs->Resolve(r);
      } else {
        settleOnJs->Reject(toJsError(env, outcome->failure.code, outcome->failure.message).Value());
      }
      ctx->keep.clear();
    });
    done.Release();
  }).detach();

  std::weak_ptr<JobContext> weak = ctx;
  auto cancel = Napi::Function::New(env, [weak](const Napi::CallbackInfo&) {
    if (auto c = weak.lock()) c->job.cancel();
  });
  Napi::Array result = Napi::Array::New(env, 2);
  result.Set(0u, deferred.Promise());
  result.Set(1u, cancel);
  return result;
}

// ---------------------------------------------------------------------------
// Readers: one thread per reader runs next() calls in order.

class Serial {
 public:
  // The thread shares ownership of the queue: the last reference to a Serial
  // may be dropped by a task running on its own thread, and the loop has to
  // outlive that. Destroyed elsewhere, it waits for the thread.
  Serial() : state_(std::make_shared<State>()) {
    thread_ = std::thread([s = state_] { loop(s); });
  }
  ~Serial() {
    {
      std::lock_guard<std::mutex> l(state_->m);
      state_->stop = true;
    }
    state_->cv.notify_all();
    if (thread_.get_id() == std::this_thread::get_id()) thread_.detach();
    else if (thread_.joinable()) thread_.join();
  }
  void post(std::function<void()> fn) {
    {
      std::lock_guard<std::mutex> l(state_->m);
      state_->q.push_back(std::move(fn));
    }
    state_->cv.notify_one();
  }

 private:
  struct State {
    std::mutex m;
    std::condition_variable cv;
    std::deque<std::function<void()>> q;
    bool stop = false;
  };
  static void loop(std::shared_ptr<State> s) {
    while (true) {
      std::function<void()> fn;
      {
        std::unique_lock<std::mutex> l(s->m);
        s->cv.wait(l, [&] { return s->stop || !s->q.empty(); });
        if (s->q.empty()) return;
        fn = std::move(s->q.front());
        s->q.pop_front();
      }
      fn();
    }
  }
  std::shared_ptr<State> state_;
  std::thread thread_;
};

struct ReaderState {
  std::shared_ptr<JobContext> ctx;
  std::unique_ptr<ffb::Reader> reader;
  std::unique_ptr<Serial> serial = std::make_unique<Serial>();
  Napi::ThreadSafeFunction done;
  bool closed = false;
};

Napi::Object frameToJs(Napi::Env env, ffb::Frame& f) {
  Napi::Object o = Napi::Object::New(env);
  o.Set("time", f.time);
  o.Set("duration", f.duration);
  o.Set("width", f.width);
  o.Set("height", f.height);
  o.Set("channels", f.channels);
  o.Set("sampleRate", f.sampleRate);
  o.Set("samples", f.samples);
  o.Set("keyframe", f.keyframe);
  o.Set("format", f.format);
  auto* bytes = new std::vector<uint8_t>(std::move(f.data));
  o.Set("data", Napi::Buffer<uint8_t>::NewOrCopy(env, bytes->data(), bytes->size(), [](Napi::Env, uint8_t*, std::vector<uint8_t>* v) { delete v; }, bytes));
  Napi::Array planes = Napi::Array::New(env, f.planes.size());
  for (size_t i = 0; i < f.planes.size(); i++) planes.Set(static_cast<uint32_t>(i), f.planes[i]);
  o.Set("planes", planes);
  return o;
}

Napi::Value Open(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  std::string kind = info[0].As<Napi::String>();
  auto ctx = std::make_shared<JobContext>();
  ctx->configure(env, info[3].As<Napi::Object>());
  ffb::Input in = ctx->input(env, info[1].As<Napi::Object>());
  std::string options = info[2].As<Napi::String>();

  auto state = std::make_shared<ReaderState>();
  state->ctx = ctx;
  state->done = Napi::ThreadSafeFunction::New(env, Napi::Function::New(env, [](const Napi::CallbackInfo&) {}), "ffb.reader", 0, 1);
  state->done.Unref(env);  // an abandoned reader must not keep the process alive
  auto deferred = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
  Napi::Promise promise = deferred->Promise();

  state->serial->post([state, kind, in, options, deferred]() {
    auto failure = std::make_shared<Failure>();
    auto info = std::make_shared<std::string>();
    bool ok = false;
    try {
      state->reader = kind == "frames" ? ffb::openFrames(state->ctx->job, in, options) : ffb::openSamples(state->ctx->job, in, options);
      *info = state->reader->info();
      ok = true;
    } catch (...) {
      *failure = failureOf(std::current_exception());
    }
    state->done.BlockingCall([state, ok, failure, info, deferred](Napi::Env env, Napi::Function) {
      if (!ok) {
        deferred->Reject(toJsError(env, failure->code, failure->message).Value());
        return;
      }
      Napi::Object r = Napi::Object::New(env);
      r.Set("info", *info);
      r.Set("next", Napi::Function::New(env, [state](const Napi::CallbackInfo& ci) -> Napi::Value {
        Napi::Env env = ci.Env();
        auto d = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
        if (state->closed) {
          d->Resolve(env.Null());
          return d->Promise();
        }
        state->serial->post([state, d]() {
          auto frame = std::make_shared<std::optional<ffb::Frame>>();
          auto failure = std::make_shared<Failure>();
          bool ok = false;
          try {
            if (!state->closed) *frame = state->reader->next();
            ok = true;
          } catch (...) {
            *failure = failureOf(std::current_exception());
          }
          state->done.BlockingCall([frame, failure, ok, d](Napi::Env env, Napi::Function) {
            if (!ok) d->Reject(toJsError(env, failure->code, failure->message).Value());
            else if (!frame->has_value()) d->Resolve(env.Null());
            else d->Resolve(frameToJs(env, **frame));
          });
        });
        return d->Promise();
      }));
      r.Set("close", Napi::Function::New(env, [state](const Napi::CallbackInfo& ci) -> Napi::Value {
        Napi::Env env = ci.Env();
        auto d = std::make_shared<Napi::Promise::Deferred>(Napi::Promise::Deferred::New(env));
        if (state->closed) {
          d->Resolve(env.Undefined());
          return d->Promise();
        }
        state->closed = true;
        state->ctx->job.cancel();
        state->serial->post([state, d]() {
          state->reader.reset();
          state->done.BlockingCall([d](Napi::Env env, Napi::Function) { d->Resolve(env.Undefined()); });
          state->done.Release();
        });
        return d->Promise();
      }));
      deferred->Resolve(r);
    });
  });
  return promise;
}

Napi::Value Capabilities(const Napi::CallbackInfo& info) { return Napi::String::New(info.Env(), ffb::capabilities()); }
Napi::Value Version(const Napi::CallbackInfo& info) { return Napi::String::New(info.Env(), ffb::ffmpegVersion()); }

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("run", Napi::Function::New(env, Run));
  exports.Set("open", Napi::Function::New(env, Open));
  exports.Set("capabilities", Napi::Function::New(env, Capabilities));
  exports.Set("version", Napi::Function::New(env, Version));
  return exports;
}

}  // namespace

NODE_API_MODULE(ffb_node, Init)
