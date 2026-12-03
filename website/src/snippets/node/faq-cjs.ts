// ---cut---
// ESM
import { probe } from "@muxen/node";
// CommonJS works too: const { probe } = require("@muxen/node");
console.log((await probe("in.mp4")).duration);
