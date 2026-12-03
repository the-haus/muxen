import ffmpeg, { ffmpegVersion } from "@ffmpeg-bindings/react-native";
// ---cut---
console.log(ffmpegVersion(), ffmpeg.engine); // "react-native"
