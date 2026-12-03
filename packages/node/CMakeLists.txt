# The Node.js addon, built by cmake-js: the core plus native/addon.cpp.
cmake_minimum_required(VERSION 3.20)
project(ffb_node CXX C)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

set(FFB_TOOLS OFF CACHE BOOL "" FORCE)
add_subdirectory(../../core core)

execute_process(COMMAND node -p "require('node-addon-api').include_dir"
  WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
  OUTPUT_VARIABLE NODE_ADDON_API_DIR OUTPUT_STRIP_TRAILING_WHITESPACE)

add_library(${PROJECT_NAME} SHARED native/addon.cpp ${CMAKE_JS_SRC})
set_target_properties(${PROJECT_NAME} PROPERTIES PREFIX "" SUFFIX ".node")
target_include_directories(${PROJECT_NAME} PRIVATE ${CMAKE_JS_INC} ${NODE_ADDON_API_DIR})
target_compile_definitions(${PROJECT_NAME} PRIVATE NAPI_VERSION=8 NAPI_CPP_EXCEPTIONS NODE_ADDON_API_ENABLE_TYPE_CHECK_ON_AS
  # A callback that runs while a worker_thread is being terminated cannot throw
  # into JS: drop the error instead of aborting the process.
  NODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS)
target_link_libraries(${PROJECT_NAME} PRIVATE ffb_core ${CMAKE_JS_LIB})
if(APPLE)
  # Keep the exported surface to the module's init; strip local symbols.
  target_link_options(${PROJECT_NAME} PRIVATE -Wl,-dead_strip -Wl,-x)
elseif(UNIX)
  target_link_options(${PROJECT_NAME} PRIVATE -Wl,--gc-sections -Wl,--exclude-libs,ALL -Wl,-Bsymbolic)
endif()
if(MSVC AND CMAKE_JS_NODELIB_DEF AND CMAKE_JS_NODELIB_TARGET)
  execute_process(COMMAND ${CMAKE_AR} /def:${CMAKE_JS_NODELIB_DEF} /out:${CMAKE_JS_NODELIB_TARGET} ${CMAKE_STATIC_LINKER_FLAGS})
endif()
