// The benchmark jobs: each once through the bindings, once through the CLI doing the same work.
import { join } from "node:path";
export const media = join(import.meta.dirname, "../fixtures/media");
const f = (n) => join(media, n);

// A longer clip, where encoding dominates and process start-up doesn't:
// 30 s of 1080p30 with stereo audio, made once with the ffmpeg CLI.
import { existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
const longClip = join(import.meta.dirname, "../.build/bench/long-1080p.mp4");
if (!existsSync(longClip)) {
  mkdirSync(join(import.meta.dirname, "../.build/bench"), { recursive: true });
  const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
    "-ac", "2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-y", longClip]);
  if (r.status) throw new Error("can't make the long clip: " + r.stderr);
}

export const JOBS = [
  { name: "probe (mp4)", api: (ff) => ff.probe(f("h264-aac.mp4")),
    cli: ["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", f("h264-aac.mp4")] },
  { name: "probe (wav)", api: (ff) => ff.probe(f("stereo.wav")),
    cli: ["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", f("stereo.wav")] },
  { name: "thumbnail (jpeg, 320)", api: (ff) => ff.thumbnail(f("h264-aac.mp4"), { at: 2, width: 320 }),
    cli: ["ffmpeg", "-v", "error", "-ss", "2", "-i", f("h264-aac.mp4"), "-frames:v", "1", "-vf", "scale=320:-2", "-f", "mjpeg", "-y", "/dev/null"] },
  { name: "remux mp4 (copy)", api: (ff) => ff.remux(f("moov-at-end.mp4"), { format: "mp4" }),
    cli: ["ffmpeg", "-v", "error", "-i", f("moov-at-end.mp4"), "-c", "copy", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "-y", "/dev/null"] },
  { name: "remux 30 s 1080p mp4 (copy, 29 MB)", api: (ff) => ff.remux(longClip, { format: "mp4" }),
    cli: ["ffmpeg", "-v", "error", "-i", longClip, "-c", "copy", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "-y", "/dev/null"] },
  { name: "transcode 720p→360p H.264 (VideoToolbox)", api: (ff) => ff.transcode(f("h264-aac.mp4"), { video: { codec: "h264", maxSize: 640, hardware: "require" }, audio: { codec: "aac" } }),
    cli: ["ffmpeg", "-v", "error", "-i", f("h264-aac.mp4"), "-vf", "scale=640:-2", "-c:v", "h264_videotoolbox", "-c:a", "aac", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "-y", "/dev/null"], platform: "darwin" },
  { name: "transcode 720p→360p VP9 (libvpx, realtime)", api: (ff) => ff.transcode(f("h264-aac.mp4"), { format: "webm", video: { codec: "vp9", maxSize: 640, preset: "fast" }, audio: { codec: "opus" } }),
    cli: ["ffmpeg", "-v", "error", "-i", f("h264-aac.mp4"), "-vf", "scale=640:-2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "7", "-row-mt", "1", "-tile-columns", "1", "-c:a", "libopus", "-f", "webm", "-y", "/dev/null"] },
  { name: "30 s 1080p → 720p H.264 (VideoToolbox)", long: true, api: (ff) => ff.transcode(longClip, { video: { codec: "h264", maxSize: 1280, hardware: "require" }, audio: { codec: "aac" } }),
    cli: ["ffmpeg", "-v", "error", "-i", longClip, "-vf", "scale=1280:-2", "-c:v", "h264_videotoolbox", "-c:a", "aac", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "-y", "/dev/null"], platform: "darwin" },
  { name: "30 s 1080p → 720p VP9 (libvpx, realtime)", long: true, api: (ff) => ff.transcode(longClip, { format: "webm", video: { codec: "vp9", maxSize: 1280, preset: "fast" }, audio: { codec: "opus" } }),
    cli: ["ffmpeg", "-v", "error", "-i", longClip, "-vf", "scale=1280:-2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "7", "-row-mt", "1", "-tile-columns", "2", "-c:a", "libopus", "-f", "webm", "-y", "/dev/null"] },
  { name: "cut 2 s at 15 s of 1080p → 720p H.264 (VideoToolbox)", api: (ff) => ff.transcode(longClip, { start: 15, duration: 2, video: { codec: "h264", maxSize: 1280, hardware: "require" }, audio: { codec: "aac" } }),
    cli: ["ffmpeg", "-v", "error", "-ss", "15", "-t", "2", "-i", longClip, "-vf", "scale=1280:-2", "-c:v", "h264_videotoolbox", "-c:a", "aac", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "-y", "/dev/null"], platform: "darwin" },
  { name: "frames: 1 s at 15 s of 1080p (rgba, 320)", api: async (ff) => { for await (const _ of ff.frames(longClip, { start: 15, duration: 1, width: 320 })); },
    cli: ["ffmpeg", "-v", "error", "-ss", "15", "-t", "1", "-i", longClip, "-vf", "scale=320:-2,format=rgba", "-f", "rawvideo", "-y", "/dev/null"] },
  { name: "audio wav→opus", api: (ff) => ff.transcode(f("stereo.wav"), { format: "ogg", audio: { codec: "opus" } }),
    cli: ["ffmpeg", "-v", "error", "-i", f("stereo.wav"), "-c:a", "libopus", "-f", "ogg", "-y", "/dev/null"] },
  { name: "waveform (1000 buckets)", api: (ff) => ff.waveform(f("voice.m4a"), { buckets: 1000 }),
    cli: ["ffmpeg", "-v", "error", "-i", f("voice.m4a"), "-ac", "1", "-f", "f32le", "-y", "/dev/null"] },
];

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
