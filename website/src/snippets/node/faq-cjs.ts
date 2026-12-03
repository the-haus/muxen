// ---cut---
// ESM
import { probe } from "@ffmpeg-bindings/node";
// CommonJS works too: const { probe } = require("@ffmpeg-bindings/node");
console.log((await probe("in.mp4")).duration);
