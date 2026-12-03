// Library entry: hands FFmpeg the JavaVM (MediaCodec needs it), then
// registers the Nitro HybridObjects.
#include <jni.h>

#include "FFmpegBindingsOnLoad.hpp"

extern "C" {
// From libavcodec/jni.h, declared here so the headers needn't ship.
int av_jni_set_java_vm(void* vm, void* log_ctx);
}

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  av_jni_set_java_vm(vm, nullptr);
  return margelo::nitro::ffmpegbindings::initialize(vm);
}
