import { canEncode, concat, extractAudio, presets, remux, transcode, trim } from "@muxen/media";
declare const a: string, b: string, c: string;
// ---cut---
// #region basics
// MP4 with H.264 + AAC: the default container, and its usual codecs.
const mp4 = await transcode(input, { video: { codec: "h264", maxSize: 1280 } });

// A codec name is shorthand for { codec }; false drops the stream.
const webm = await transcode(input, { format: "webm", video: "vp9", audio: "opus" });
const silent = await transcode(input, { audio: false });
const voice = await transcode(input, { format: "ogg", video: false, audio: { codec: "opus", bitrate: 32_000 } });
// #endregion basics

// #region quality
await transcode(input, { video: { codec: "h264", quality: 55 } });                 // 0–100, the same scale for every encoder
await transcode(input, { video: { codec: "vp9", crf: 32 } });                      // the encoder's own constant-rate factor
await transcode(input, { video: { codec: "h264", bitrate: 2_500_000 } });           // a target bit rate: overrides quality
await transcode(input, { video: { codec: "h264", quality: 70, maxBitrate: 4_000_000 } }); // with a ceiling
// #endregion quality

// #region size
await transcode(input, { video: { maxSize: 1280 } });                      // neither side over 1280, aspect kept
await transcode(input, { video: { width: 640 } });                         // 640 wide, height to match
await transcode(input, { video: { maxWidth: 1920, maxHeight: 1080 } });    // within 1920×1080, never enlarged
await transcode(input, { video: { width: 1080, height: 1080, fit: "cover" } });   // a square, cropped
await transcode(input, { video: { width: 1280, height: 720, fit: "contain" } });  // exactly 1280×720, black bars
// #endregion size

// #region fps
await transcode(input, { video: { fps: 30 } });       // exactly 30: frames dropped or repeated
await transcode(input, { video: { maxFps: 30 } });    // 60 fps becomes 30; 24 stays 24
// #endregion fps

// #region hardware
const r = await transcode(input, { video: { codec: "h264", hardware: "prefer" } }); // the default
console.log(r.video?.encoder, r.video?.hardware); // "h264_videotoolbox" true, or a software encoder and false

await transcode(input, { video: { codec: "hevc", hardware: "require" } }); // fail rather than fall back
await transcode(input, { video: { codec: "h264", hardware: "never" } });   // software only
await transcode(input, { video: { encoder: "libopenh264" } });             // name the FFmpeg encoder yourself
if (await canEncode("hevc")) { /* an HEVC encoder is in this build */ }
// #endregion hardware

// #region decode
const d = await transcode(input, { video: { codec: "h264", maxSize: 1080 }, decode: { hardware: "prefer" } }); // the default
console.log(d.decoders); // [{ input: 0, type: "video", decoder: "hevc_videotoolbox", hardware: true, fellBack: false }]

await transcode(input, { decode: { hardware: "require" } }); // UnsupportedError rather than software
await transcode(input, { decode: { hardware: "off" } });     // software only
// #endregion decode

// #region presets
await transcode(input, presets.web);
await transcode(input, { ...presets.upload, onProgress: (p) => (bar.value = p.ratio) });
// Override part of a preset's video options:
await transcode(input, { ...presets.web, video: { ...presets.web.video, maxSize: 720 } });
// #endregion presets

// #region trim
await transcode(input, { start: 10, end: 20 });                    // re-encoded: frame-exact
await transcode(input, { start: "1:02.5", end: "01:20" });          // times as strings: m:ss, h:mm:ss, "1500ms"
await trim(input, { start: 10, duration: 5 });                     // the same, named
await trim(input, { start: 10, duration: 5, exact: false });       // streams copied: instant, from the keyframe before 10 s
// #endregion trim

// #region concat
// Different sizes, codecs and rates: later inputs are scaled and resampled to match.
await concat([a, b, c], { video: { codec: "h264", width: 1280, height: 720, fit: "contain" } });
// Each input's own part:
await concat([a, b], { segments: [{ start: 5, end: 10 }, { duration: 3 }] });
// #endregion concat

// #region metadata
await transcode(input, { metadata: "keep" });                       // the default: the input's tags copied
await transcode(input, { metadata: "strip" });                      // none: no GPS location, no device names
await transcode(input, { metadata: { title: "Holiday", comment: null } }); // set and remove on top of what's kept
// #endregion metadata

// #region audio
await transcode(input, { audio: { codec: "aac", bitrate: 128_000, channels: 2 } });
await transcode(input, { format: "wav", audio: { sampleRate: 16_000, channels: 1 } });
await transcode(input, { audio: { normalize: true } });             // loudness to −16 LUFS (EBU R128)
await transcode(input, { audio: { volume: 0.5, filter: "highpass=f=80" } });
// #endregion audio

// #region filters
await transcode(input, { video: { filter: "hflip,eq=contrast=1.1", maxSize: 1280 } }); // after rotation, before scaling
await transcode(input, { video: { codec: "h264", profile: "high", keyframeInterval: 1 } }); // a keyframe every second
await transcode(input, { format: "mkv", subtitles: true });         // copy the subtitle streams MKV can hold
// #endregion filters

// #region helpers
await remux(input, { format: "mp4" });                    // .mov/.mkv → .mp4, streams copied
await extractAudio(input);                                // M4A; the AAC copied, not re-encoded
await extractAudio(input, { format: "mp3" });             // encoded when the container needs it
await transcode(input, { format: "gif", duration: 3, video: { width: 480, fps: 12 } }); // a GIF with its own palette
// #endregion helpers
console.log(mp4, webm, silent, voice);
