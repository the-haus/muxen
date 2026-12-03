// The React Native binding: a Nitro HybridObject over the core, the same C++
// on iOS and Android.
//
// Every task runs on its own std::thread (never the JS thread, never a shared
// pool a long transcode could starve). Each reader owns one thread that runs
// its open/next/close steps in order. Nitro promises and callbacks may be
// settled and called from any thread; Nitro hops to the JS thread.

#pragma once

#include <condition_variable>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <thread>

#include "HybridFFmpegSpec.hpp"
#include "ffb/ffb.hpp"

namespace margelo::nitro::ffmpegbindings {

/// A thread that runs posted steps one after another. Destroying it (or
/// stop()) lets it finish what is queued, then exit. Its state is shared with
/// the thread, so the owner may go away from inside one of the steps.
class SerialThread {
 public:
  SerialThread();
  ~SerialThread() { stop(); }
  SerialThread(const SerialThread&) = delete;
  SerialThread& operator=(const SerialThread&) = delete;
  void post(std::function<void()> fn);
  void stop();

 private:
  struct State {
    std::mutex m;
    std::condition_variable cv;
    std::deque<std::function<void()>> q;
    bool stopping = false;
  };
  std::shared_ptr<State> state_ = std::make_shared<State>();
};

class HybridFFmpeg : public HybridFFmpegSpec {
 public:
  HybridFFmpeg() : HybridObject(TAG) {}

  std::shared_ptr<Promise<NativeRunResult>> run(
      double id, const std::string& task, const std::string& inputsJson, const std::vector<std::shared_ptr<ArrayBuffer>>& buffers,
      const std::string& outputJson, const std::string& optionsJson, const std::string& jobJson,
      const std::optional<std::function<void(const std::string&)>>& onProgress,
      const std::optional<std::function<void(double, const std::string&)>>& onLog,
      const std::optional<std::function<void(const std::shared_ptr<ArrayBuffer>&)>>& onChunk) override;
  void cancel(double id) override;

  std::shared_ptr<Promise<std::string>> openReader(double id, const std::string& kind, const std::string& inputJson,
                                                   const std::vector<std::shared_ptr<ArrayBuffer>>& buffers, const std::string& optionsJson,
                                                   const std::string& jobJson) override;
  std::shared_ptr<Promise<NativeRunResult>> readNext(double id) override;
  std::shared_ptr<Promise<void>> closeReader(double id) override;

  std::string capabilities() override;
  std::string version() override;

  struct Reader {
    ffb::Job job;
    std::unique_ptr<ffb::Reader> reader;
    std::vector<std::shared_ptr<ArrayBuffer>> buffers;  // owned copies the reader reads from
    SerialThread thread;
  };

 private:
  std::mutex mutex_;
  std::map<int, std::shared_ptr<ffb::Job>> jobs_;
  std::map<int, std::shared_ptr<Reader>> readers_;
};

}  // namespace margelo::nitro::ffmpegbindings
