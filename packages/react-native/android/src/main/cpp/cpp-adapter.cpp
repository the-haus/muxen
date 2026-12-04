// Library entry: hands FFmpeg the JavaVM (MediaCodec needs it), keeps what
// content:// URIs need, then registers the Nitro HybridObjects.
#include <fbjni/fbjni.h>
#include <jni.h>

#include <string>

#include "MuxenOnLoad.hpp"

extern "C" {
// From libavcodec/jni.h, declared here so the headers needn't ship.
int av_jni_set_java_vm(void* vm, void* log_ctx);
}

namespace {
JavaVM* gVm = nullptr;
jclass gContent = nullptr;     // com.margelo.nitro.muxen.MuxenContent
jmethodID gOpenFd = nullptr;   // static int openFd(String)
}  // namespace

namespace margelo::nitro::muxen {

/// Opens a content:// URI through the ContentResolver: a file descriptor the
/// caller owns, or -1 with `error` set. Any thread.
int openContentUri(const std::string& uri, std::string& error) {
  if (!gVm || !gContent || !gOpenFd) {
    error = "content:// URIs can't be opened: the module isn't initialised";
    return -1;
  }
  JNIEnv* env = nullptr;
  bool attached = false;
  if (gVm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_EDETACHED) {
    if (gVm->AttachCurrentThread(&env, nullptr) != JNI_OK) {
      error = "can't attach the thread to the JVM";
      return -1;
    }
    attached = true;
  }
  jstring juri = env->NewStringUTF(uri.c_str());
  jint fd = env->CallStaticIntMethod(gContent, gOpenFd, juri);
  env->DeleteLocalRef(juri);
  if (env->ExceptionCheck()) {
    jthrowable ex = env->ExceptionOccurred();
    env->ExceptionClear();
    jclass cls = env->GetObjectClass(ex);
    jmethodID toString = env->GetMethodID(cls, "toString", "()Ljava/lang/String;");
    auto msg = static_cast<jstring>(env->CallObjectMethod(ex, toString));
    if (env->ExceptionCheck()) env->ExceptionClear();
    if (msg) {
      const char* c = env->GetStringUTFChars(msg, nullptr);
      error = c ? c : "the ContentResolver failed";
      if (c) env->ReleaseStringUTFChars(msg, c);
      env->DeleteLocalRef(msg);
    } else {
      error = "the ContentResolver failed";
    }
    env->DeleteLocalRef(cls);
    env->DeleteLocalRef(ex);
    fd = -1;
  }
  if (attached) gVm->DetachCurrentThread();
  return fd;
}

}  // namespace margelo::nitro::muxen

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  av_jni_set_java_vm(vm, nullptr);
  gVm = vm;
  JNIEnv* env = nullptr;
  if (vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_OK) {
    // Looked up now: on other threads FindClass can't see the app's classes.
    if (jclass c = env->FindClass("com/margelo/nitro/muxen/MuxenContent")) {
      gContent = static_cast<jclass>(env->NewGlobalRef(c));
      gOpenFd = env->GetStaticMethodID(gContent, "openFd", "(Ljava/lang/String;)I");
      env->DeleteLocalRef(c);
    }
    if (env->ExceptionCheck()) env->ExceptionClear();
  }
  return facebook::jni::initialize(vm, [] {
    margelo::nitro::muxen::registerAllNatives();
  });
}
