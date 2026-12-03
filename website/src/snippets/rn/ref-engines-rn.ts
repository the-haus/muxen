import ffmpeg, { ffmpegVersion } from "@muxen/react-native";
// ---cut---
console.log(ffmpegVersion(), ffmpeg.engine); // "react-native"
