# The core as a static library, linked against one FFmpeg build from
# build/build.mjs. Every binding (Node, WebAssembly, React Native) adds this
# directory and links ffb_core.
#
#   FFB_TARGET   e.g. macos-arm64 (default: the build for this machine)
#   FFB_PROFILE  standard | min | full  (default standard)
#   FFB_FFMPEG_ROOT / FFB_DEPS_ROOT override where the libraries are.
cmake_minimum_required(VERSION 3.20)
project(ffb_core CXX C)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

get_filename_component(FFB_ROOT "${CMAKE_CURRENT_LIST_DIR}/.." ABSOLUTE)
set(FFB_PROFILE "standard" CACHE STRING "FFmpeg build profile")
if(NOT FFB_TARGET)
  if(CMAKE_HOST_SYSTEM_PROCESSOR MATCHES "arm64|aarch64")
    set(_arch arm64)
  else()
    set(_arch x64)
  endif()
  if(APPLE)
    set(FFB_TARGET "macos-${_arch}")
  elseif(WIN32)
    set(FFB_TARGET "win-${_arch}")
  else()
    set(FFB_TARGET "linux-${_arch}")
  endif()
endif()
if(NOT FFB_FFMPEG_ROOT)
  set(FFB_FFMPEG_ROOT "${FFB_ROOT}/.build/${FFB_TARGET}/ffmpeg-${FFB_PROFILE}")
endif()
if(NOT FFB_DEPS_ROOT)
  set(FFB_DEPS_ROOT "${FFB_ROOT}/.build/${FFB_TARGET}/prefix")
endif()
if(NOT EXISTS "${FFB_FFMPEG_ROOT}/lib/pkgconfig/libavcodec.pc")
  message(FATAL_ERROR "No FFmpeg at ${FFB_FFMPEG_ROOT}: run `node build/build.mjs ${FFB_TARGET} --profile ${FFB_PROFILE}`")
endif()

# FFmpeg's .pc files list every static dependency (codec libs, frameworks).
find_package(PkgConfig REQUIRED)
set(ENV{PKG_CONFIG_LIBDIR} "${FFB_FFMPEG_ROOT}/lib/pkgconfig:${FFB_DEPS_ROOT}/lib/pkgconfig")
set(ENV{PKG_CONFIG_PATH} "")
set(PKG_CONFIG_ARGN --static)
pkg_check_modules(FFMPEG REQUIRED libavfilter libavformat libavcodec libswscale libswresample libavutil)

add_library(ffb_core STATIC
  src/common.cpp
  src/decoder.cpp
  src/probe.cpp
  src/transcode.cpp
  src/image.cpp
  src/audio.cpp
  src/readers.cpp
  src/capabilities.cpp
)
target_include_directories(ffb_core
  PUBLIC include
  PRIVATE src third_party ${FFMPEG_STATIC_INCLUDE_DIRS} ${FFB_FFMPEG_ROOT}/include)
# What the FFmpeg build contains, compiled in for capabilities().
file(READ "${FFB_FFMPEG_ROOT}/build.json" FFB_BUILD_INFO)
configure_file(src/build_info.hpp.in "${CMAKE_CURRENT_BINARY_DIR}/generated/build_info.hpp" @ONLY)
target_include_directories(ffb_core PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/generated")
# Link with every static flag pkg-config gives. Libraries (-L, -l) go in as
# link libraries, so they come after libffb_core.a on the command line: GNU ld
# only takes from an archive what earlier objects asked for. Frameworks stay
# options, joined ("-framework X"), or CMake's de-duplication splits the pairs.
set(FFB_LINK_LIBS "")
set(FFB_LINK_FLAGS "")
set(_pending "")
foreach(flag IN LISTS FFMPEG_STATIC_LDFLAGS)
  if(_pending)
    list(APPEND FFB_LINK_FLAGS "SHELL:-framework ${flag}")
    set(_pending "")
  elseif(flag STREQUAL "-framework")
    set(_pending ON)
  elseif(flag MATCHES "^-[lL]")
    list(APPEND FFB_LINK_LIBS "${flag}")
  elseif(flag MATCHES "^-sPTHREAD_POOL_SIZE=")
    # FFmpeg's configure leaves its own pool size (4) in its link flags; coming
    # after the binding's, it won. The binding sizes the pool (packages/web).
  else()
    list(APPEND FFB_LINK_FLAGS "${flag}")
  endif()
endforeach()
set(FFB_LINK_FLAGS "${FFB_LINK_FLAGS}" CACHE INTERNAL "FFmpeg link flags")
set(FFB_LINK_LIBS "${FFB_LINK_LIBS}" CACHE INTERNAL "FFmpeg link libraries")
target_link_libraries(ffb_core INTERFACE ${FFB_LINK_LIBS})
target_link_options(ffb_core INTERFACE ${FFB_LINK_FLAGS})
if(MSVC)
  target_compile_options(ffb_core PRIVATE /W3 /O2)
else()
  target_compile_options(ffb_core PRIVATE -Wall -Wextra -Wno-unused-parameter -O3)
endif()

option(FFB_TOOLS "Build the ffb test CLI" ON)
if(FFB_TOOLS AND NOT EMSCRIPTEN)
  add_executable(ffb tools/ffb.cpp)
  target_link_libraries(ffb PRIVATE ffb_core)
endif()

# A mutation fuzzer (core/tools/fuzz.cpp): configure with -DFFB_FUZZ=ON and
# sanitizer flags (-fsanitize=address,undefined).
option(FFB_FUZZ "Build the ffb-fuzz mutation fuzzer" OFF)
if(FFB_FUZZ AND NOT EMSCRIPTEN)
  add_executable(ffb-fuzz tools/fuzz.cpp)
  target_link_libraries(ffb-fuzz PRIVATE ffb_core)
  # Weak: without a sanitizer (a leaks run) the death callback is absent.
  if(APPLE)
    target_link_options(ffb-fuzz PRIVATE "LINKER:-U,___sanitizer_set_death_callback")
  endif()
endif()

# Hardening tests (core/test/hostile.cpp), run by core/test/run.sh.
option(FFB_TESTS "Build the ffb-test hardening tests" OFF)
if(FFB_TESTS AND NOT EMSCRIPTEN)
  add_executable(ffb-test test/hostile.cpp)
  target_link_libraries(ffb-test PRIVATE ffb_core)
endif()
