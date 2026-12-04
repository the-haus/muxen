# The WebAssembly module, built with emcmake for one variant:
#   -DFFB_VARIANT=mt  threads (SharedArrayBuffer, cross-origin isolated pages)
#   -DFFB_VARIANT=st  single thread (any page)
# Output: wasm/muxen-<variant>.mjs + .wasm, loaded by src/worker.ts.
cmake_minimum_required(VERSION 3.20)
project(ffb_wasm CXX C)
set(CMAKE_CXX_STANDARD 17)

if(NOT FFB_VARIANT)
  set(FFB_VARIANT mt)
endif()
set(FFB_TARGET "wasm-${FFB_VARIANT}" CACHE STRING "" FORCE)
set(FFB_PROFILE "standard" CACHE STRING "")
set(FFB_TOOLS OFF CACHE BOOL "" FORCE)

set(FFB_WASM_FLAGS -fwasm-exceptions -msimd128)
if(FFB_VARIANT STREQUAL "mt")
  list(APPEND FFB_WASM_FLAGS -pthread)
endif()
add_compile_options(${FFB_WASM_FLAGS})

add_subdirectory(../../core core)

add_executable(ffb native/wasm.cpp)
target_include_directories(ffb PRIVATE ../../core/third_party)
target_link_libraries(ffb PRIVATE ffb_core)
set_target_properties(ffb PROPERTIES OUTPUT_NAME "muxen-${FFB_VARIANT}" SUFFIX ".mjs"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/wasm")

set(FFB_LINK
  ${FFB_WASM_FLAGS}
  -O3
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sEXPORT_NAME=createFFB
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1
  -sINITIAL_MEMORY=64MB
  -sMAXIMUM_MEMORY=4GB
  -sSTACK_SIZE=2MB
  -sUSE_ZLIB=1
  # A filesystem, if only for /dev/urandom: muxers seed their stream IDs from it
  # (av_get_random_seed), and without one a thread aborts the runtime.
  # The runtime must never exit: leaving noExitRuntime out of the list above
  # makes it exit after the first call proxied from a thread, killing them all.
  -sEXIT_RUNTIME=0
  -sTEXTDECODER=2
  -sINCOMING_MODULE_JS_API=[locateFile,wasmBinary,instantiateWasm,mainScriptUrlOrBlob,print,printErr,noExitRuntime]
  "-sEXPORTED_FUNCTIONS=[_ffb_start,_ffb_cancel,_ffb_reader_open,_ffb_reader_next,_ffb_reader_close,_ffb_session_open,_ffb_session_next,_ffb_session_packet,_ffb_session_finish,_ffb_session_close,_ffb_capabilities,_ffb_version,_ffb_warm,_ffb_free,_ffb_malloc]"
  "-sEXPORTED_RUNTIME_METHODS=[UTF8ToString,stringToNewUTF8,HEAPU8,wasmMemory]"
)
if(FFB_VARIANT STREQUAL "mt")
  # A few workers are started with the module (during preload()), enough
  # for a job and its codec threads; more start on demand: the host thread
  # stays free to create them, so nothing waits on a fixed pool.
  list(APPEND FFB_LINK "-sPTHREAD_POOL_SIZE=Math.min(globalThis.navigator?.hardwareConcurrency||4,8)+2"
    -sDEFAULT_PTHREAD_STACK_SIZE=2MB -sPTHREAD_POOL_SIZE_STRICT=0)
endif()
if(FFB_DEBUG)
  # Assertions and stack checks, for chasing a crash or a hang.
  list(APPEND FFB_LINK -sASSERTIONS=2 -sSTACK_OVERFLOW_CHECK=2)
endif()
target_link_options(ffb PRIVATE ${FFB_LINK})
