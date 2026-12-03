// An upload endpoint for user video: saved to disk, checked, re-encoded with
// limits and a deadline, metadata stripped. Plain node:http; the same steps
// fit Express, Fastify or a queue worker.
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FFmpegError, presets, probe, transcode } from "@ffmpeg-bindings/node";

const MAX_UPLOAD = 2 * 1024 ** 3;          // 2 GB received
const MAX_SECONDS = 10 * 60;               // 10 minutes of video
const MAX_PIXELS = 3840 * 2160;            // 4K sources at most
const MAX_OUTPUT = 300 * 1024 ** 2;        // 300 MB written

function send(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

const STATUS: Record<string, [number, string]> = {
  INVALID_INPUT: [415, "That isn't a video we can read."],
  NO_STREAM: [422, "That file has no video."],
  UNSUPPORTED: [415, "That format isn't supported."],
  LIMIT: [413, "That video is too long or too large."],
  ABORTED: [408, "That took too long."],
};

createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/upload") return send(res, 404, { error: "not found" });
  const dir = await mkdtemp(join(tmpdir(), "upload-"));
  const source = join(dir, "source");
  const output = join(dir, "video.mp4");
  try {
    // 1. Save the body, refusing it past MAX_UPLOAD. A path is read as FFmpeg
    //    needs it, and probe and transcode can both open it.
    let received = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        received += chunk.length;
        done(received > MAX_UPLOAD ? new Error("too large") : null, chunk);
      },
    });
    await pipeline(req, cap, createWriteStream(source));

    // 2. Probe: quick, headers only. Reject early, with a clear message.
    const info = await probe(source, { signal: AbortSignal.timeout(10_000) });
    if (!info.video) return send(res, 422, { error: "That file has no video." });
    if ((info.duration ?? Infinity) > MAX_SECONDS) return send(res, 413, { error: "Videos can be at most 10 minutes." });

    // 3. Re-encode within limits and a deadline; strip GPS and device tags.
    const result = await transcode(source, {
      ...presets.upload,                                   // 720p H.264 + AAC, metadata: "strip", faststart
      output,
      limits: { maxDuration: MAX_SECONDS, maxPixels: MAX_PIXELS, maxOutputBytes: MAX_OUTPUT },
      signal: AbortSignal.timeout(5 * 60_000),
    });

    // 4. Store `output` (object storage, CDN…) and answer.
    send(res, 201, { duration: result.duration, width: result.video?.width, height: result.video?.height, size: result.size });
  } catch (e) {
    if (e instanceof FFmpegError && STATUS[e.code]) {
      const [status, error] = STATUS[e.code]!;
      return send(res, status, { error });
    }
    if (e instanceof Error && e.message === "too large") return send(res, 413, { error: "That file is too large." });
    console.error(e, e instanceof FFmpegError ? e.log : "");
    send(res, 500, { error: "Something went wrong." });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}).listen(8080);
