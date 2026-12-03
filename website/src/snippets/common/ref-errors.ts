import { FFmpegError, InvalidInputError, LimitError, transcode } from "@ffmpeg-bindings/ffmpeg";
declare function tooLong(): void;
declare function notAVideo(): void;
// ---cut---
try {
  await transcode(input, { limits: { maxDuration: 60 } });
} catch (e) {
  if (e instanceof LimitError) tooLong();
  else if (e instanceof InvalidInputError) notAVideo();
  else if (e instanceof FFmpegError) console.error(e.code, e.message, e.log);
  else throw e;
}
