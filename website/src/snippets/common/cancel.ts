import { transcode } from "@ffmpeg-bindings/ffmpeg";
declare const cancelButton: { onclick: (() => void) | null };
// ---cut---
// #region abort
const job = new AbortController();
cancelButton.onclick = () => job.abort();

try {
  await transcode(input, { video: { codec: "vp9" }, signal: job.signal });
} catch (e) {
  if ((e as { code?: string }).code === "ABORTED") console.log("cancelled");
  else throw e;
}
// #endregion abort

// #region timeout
// A deadline, a user's cancel, or whichever comes first:
const user = new AbortController();
await transcode(input, { signal: AbortSignal.any([user.signal, AbortSignal.timeout(60_000)]) });
// #endregion timeout
