/**
 * Ready-made option sets for common jobs. Spread one and override what you need:
 *
 * ```ts
 * await transcode(file, { ...presets.web, output: "out.mp4" });
 * await transcode(file, { ...presets.web, video: { ...presets.web.video, maxSize: 720 } });
 * ```
 *
 * @module
 */

import type { TranscodeOptions, VideoOptions, AudioOptions } from "./types.js";

type Preset = TranscodeOptions & { video: VideoOptions | false; audio: AudioOptions | false };

export const presets = {
  /** MP4 that plays everywhere: H.264 ≤ 1080p ≤ 30 fps, AAC 128 kb/s, index first. */
  web: {
    format: "mp4",
    video: { codec: "h264", maxSize: 1920, maxFps: 30, quality: 65, preset: "balanced" },
    audio: { codec: "aac", bitrate: 128_000, channels: 2 },
    faststart: true,
  },
  /** Phone upload: 720p H.264 at a modest bitrate, stripped of location and device tags. */
  upload: {
    format: "mp4",
    video: { codec: "h264", maxSize: 1280, maxFps: 30, quality: 55, preset: "fast" },
    audio: { codec: "aac", bitrate: 96_000, channels: 2 },
    metadata: "strip",
    faststart: true,
  },
  /** Small, quick previews: 480p, fast settings. */
  preview: {
    format: "mp4",
    video: { codec: "h264", maxSize: 854, maxFps: 30, quality: 45, preset: "fastest" },
    audio: { codec: "aac", bitrate: 64_000, channels: 1 },
    faststart: true,
  },
  /** Open web formats: VP9 + Opus in WebM. */
  webm: {
    format: "webm",
    video: { codec: "vp9", maxSize: 1920, quality: 65, preset: "fast" },
    audio: { codec: "opus", bitrate: 96_000 },
  },
  /** Speech: mono Opus at 32 kb/s. */
  voice: {
    format: "ogg",
    video: false,
    audio: { codec: "opus", bitrate: 32_000, channels: 1, sampleRate: 48_000 },
  },
  /** Music for the web: AAC 192 kb/s in M4A. */
  music: {
    format: "m4a",
    video: false,
    audio: { codec: "aac", bitrate: 192_000 },
  },
  /** A looping GIF: 12 fps, 480 px wide, palette per clip. */
  gif: {
    format: "gif",
    video: { codec: "gif", width: 480, fps: 12 },
    audio: false,
  },
} satisfies Record<string, Preset>;
