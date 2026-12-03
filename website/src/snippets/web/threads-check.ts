import { capabilities, configure } from "@ffmpeg-bindings/wasm";
// ---cut---
// #region check
console.log(crossOriginIsolated);           // true: the page may use SharedArrayBuffer
const caps = await capabilities();
console.log(caps.threads);                  // true: the threaded build is in use
console.log(caps.webCodecs);                // codecs WebCodecs can encode in hardware here
// #endregion check

// #region force
// Before the first job: always single-threaded (or `true` to insist on threads).
configure({ threads: false });
// #endregion force
