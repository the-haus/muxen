// A page's own worker using @muxen/web (whose engine starts workers of its own).
import * as ffmpeg from "../../dist/index.js";

self.onmessage = async (e: MessageEvent<Uint8Array>) => {
  try {
    const r = await ffmpeg.transcode(e.data, { video: { codec: "h264", hardware: "prefer", maxSize: 640 }, audio: { codec: "aac" } });
    self.postMessage({ encoder: r.video!.encoder, frames: r.video!.frames, size: r.data!.length });
  } catch (err) {
    self.postMessage({ error: String((err as Error)?.message ?? err) });
  }
};
