import { extensionOf, mimeTypeFor, seconds } from "@ffmpeg-bindings/node";
// ---cut---
extensionOf("https://x.test/clip.MOV?sig=1"); // "mov"
mimeTypeFor("mp4", false);                     // "audio/mp4": MP4 without video
mimeTypeFor("webm", true);                     // "video/webm"
seconds("2:30");                               // 150
