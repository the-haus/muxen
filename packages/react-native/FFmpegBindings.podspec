require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = "FFmpegBindings"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = "https://github.com/the-haus/ffmpeg-bindings"
  s.license      = package["license"]
  s.authors      = "The Haus"
  s.platforms    = { :ios => "15.1" }
  s.source       = { :git => "https://github.com/the-haus/ffmpeg-bindings.git", :tag => "v#{s.version}" }

  # The HybridObject; the core, FFmpeg and its codecs come prebuilt.
  s.source_files = ["cpp/**/*.{hpp,cpp}"]
  s.private_header_files = ["cpp/**/*.hpp"]
  s.vendored_frameworks = "prebuilt/FFmpegBindingsCore.xcframework"
  s.preserve_paths = ["prebuilt/include/**/*"]

  s.frameworks = ["VideoToolbox", "AudioToolbox", "CoreMedia", "CoreVideo", "CoreFoundation"]
  s.libraries  = ["z", "c++"]

  s.pod_target_xcconfig = {
    "HEADER_SEARCH_PATHS" => "\"$(PODS_TARGET_SRCROOT)/prebuilt/include\"",
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++20",
  }

  unless File.exist?(File.join(__dir__, "prebuilt/FFmpegBindingsCore.xcframework"))
    Pod::UI.warn "[FFmpegBindings] prebuilt/FFmpegBindingsCore.xcframework is missing: run `npm run prebuilt` in @ffmpeg-bindings/react-native"
  end

  load "nitrogen/generated/ios/FFmpegBindings+autolinking.rb"
  add_nitrogen_files(s)

  install_modules_dependencies(s)
end
