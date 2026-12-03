// The benchmark jobs: each once through the bindings, once through the CLI doing the same work.
import { join } from "node:path";
export const media = join(import.meta.dirname, "../fixtures/media");
const f = (n) => join(media, n);

export const JOBS = [
  { name: "probe (mp4)", api: (ff) => ff.probe(f("h264-aac.mp4")),
    cli: ["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", f("h264-aac.mp4")] },
  { name: "thumbnail (jpeg, 320)", api: (ff) => ff.thumbnail(f("h264-aac.mp4"), { at: 2, width: 320 }),
    cli: ["ffmpeg", "-v", "error", "-ss", "2", "-i", f("h264-aac.mp4"), "-frames:v", "1", "-vf", "scale=320:-2", "-f", "mjpeg", "-y", "/dev/null"] },
  { name: "remux mp4 (copy)", api: (ff) => ff.remux(f("moov-at-end.mp4"), { format: "mp4" }),
    cli: ["ffmpeg", "-v", "error", "-i", f("moov-at-end.mp4"), "-c", "copy", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "-y", "/dev/null"] },
  { name: "transcode 720p→360p H.264 (VideoToolbox)", api: (ff) => ff.transcode(f("h264-aac.mp4"), { video: { codec: "h264", maxSize: 640, hardware: "require" }, audio: { codec: "aac" } }),
    cli: ["ffmpeg", "-v", "error", "-i", f("h264-aac.mp4"), "-vf", "scale=640:-2", "-c:v", "h264_videotoolbox", "-c:a", "aac", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov", "-y", "/dev/null"], platform: "darwin" },
  { name: "transcode 720p→360p VP9 (libvpx, realtime)", api: (ff) => ff.transcode(f("h264-aac.mp4"), { format: "webm", video: { codec: "vp9", maxSize: 640, preset: "fast" }, audio: { codec: "opus" } }),
    cli: ["ffmpeg", "-v", "error", "-i", f("h264-aac.mp4"), "-vf", "scale=640:-2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "7", "-row-mt", "1", "-tile-columns", "1", "-c:a", "libopus", "-f", "webm", "-y", "/dev/null"] },
  { name: "audio wav→opus", api: (ff) => ff.transcode(f("stereo.wav"), { format: "ogg", audio: { codec: "opus" } }),
    cli: ["ffmpeg", "-v", "error", "-i", f("stereo.wav"), "-c:a", "libopus", "-f", "ogg", "-y", "/dev/null"] },
  { name: "waveform (1000 buckets)", api: (ff) => ff.waveform(f("voice.m4a"), { buckets: 1000 }),
    cli: ["ffmpeg", "-v", "error", "-i", f("voice.m4a"), "-ac", "1", "-f", "f32le", "-y", "/dev/null"] },
];

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
