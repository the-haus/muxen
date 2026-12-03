import { FFmpegError, LimitError, transcode, type ErrorCode } from "@ffmpeg-bindings/ffmpeg";
declare function reply(status: number, message: string): void;
// ---cut---
// #region switch
try {
  await transcode(input, { limits: { maxDuration: 600 }, video: { maxSize: 1280 } });
} catch (e) {
  if (!(e instanceof FFmpegError)) throw e;          // not from the library: a bug of ours
  const messages: Record<ErrorCode, [number, string]> = {
    INVALID_INPUT: [415, "That file isn't a video we can read."],
    NO_STREAM: [422, "That file has no video."],
    LIMIT: [413, "Videos can be at most 10 minutes long."],
    UNSUPPORTED: [415, "That format isn't supported."],
    ABORTED: [499, "Cancelled."],
    INVALID_ARGUMENT: [500, "Our options are wrong."],
    IO: [502, "Couldn't read or write the file."],
    INTERNAL: [500, "Something went wrong."],
  };
  const [status, message] = messages[e.code];
  reply(status, message);
  console.error(e.name, e.message, e.log);           // e.log: FFmpeg's last warnings and errors
}
// #endregion switch

// #region instanceof
try {
  await transcode(input, { limits: { maxPixels: 3840 * 2160 } });
} catch (e) {
  if (e instanceof LimitError) console.log("too big:", e.message);
  else throw e;
}
// #endregion instanceof
