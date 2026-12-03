import { transcode } from "@ffmpeg-bindings/ffmpeg";
declare function send(chunk: Uint8Array): Promise<void>;
// ---cut---
// Any object with write(chunk) is a sink. Return a promise to make the engine wait.
const result = await transcode(input, {
  format: "mp4",
  video: { codec: "h264", maxSize: 1280 },
  output: {
    write: (chunk) => send(chunk),        // backpressure: the next write waits for this one
    close: () => console.log("done"),     // called after the last write, on success and failure
  },
});
console.log(result.size, result.data);    // result.data is undefined: the bytes went to the sink
