# The Android library: the HybridObject plus the prebuilt core, FFmpeg and
# codecs for this ABI (prebuilt/android/<abi>/libFFmpegBindingsCore.a).
cmake_minimum_required(VERSION 3.22)
project(FFmpegBindings)

set(CMAKE_CXX_STANDARD 20)
set(PKG_ROOT ${CMAKE_SOURCE_DIR}/..)
set(CORE_LIB ${PKG_ROOT}/prebuilt/android/${ANDROID_ABI}/libFFmpegBindingsCore.a)
if(NOT EXISTS ${CORE_LIB})
  message(FATAL_ERROR "Missing ${CORE_LIB}: run `npm run prebuilt` in @ffmpeg-bindings/react-native")
endif()

add_library(FFmpegBindings SHARED
  src/main/cpp/cpp-adapter.cpp
  ../cpp/HybridFFmpeg.cpp
)
include(${CMAKE_SOURCE_DIR}/../nitrogen/generated/android/FFmpegBindings+autolinking.cmake)

target_include_directories(FFmpegBindings PRIVATE ../cpp ${PKG_ROOT}/prebuilt/include)

add_library(ffb_core_prebuilt STATIC IMPORTED)
set_target_properties(ffb_core_prebuilt PROPERTIES IMPORTED_LOCATION ${CORE_LIB})

find_library(LOG_LIB log)
target_link_libraries(FFmpegBindings
  ffb_core_prebuilt
  ${LOG_LIB}
  android
  mediandk
  z
  m
)
# -Bsymbolic: FFmpeg's NEON assembly addresses its C tables directly (FFmpeg links its own
# shared builds this way). --exclude-libs: FFmpeg stays private to this library,
# so another FFmpeg in the app can't clash with it.
target_link_options(FFmpegBindings PRIVATE -Wl,-Bsymbolic -Wl,--exclude-libs,ALL -Wl,--gc-sections -Wl,-z,max-page-size=16384)
