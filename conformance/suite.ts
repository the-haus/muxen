/**
 * The conformance suite: one set of expectations every engine must meet.
 * Node.js runs it with vitest; the browser engine runs it in Chromium,
 * Firefox and WebKit; React Native runs it inside the example app.
 *
 * It only uses the public API and a way to load fixtures as bytes.
 */

import type { Api, InputSource } from "../packages/shared/src/index.js";

export interface Harness {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => Promise<void> | void, timeout?: number): void;
  expect: (v: unknown, message?: string) => any;
  /** A fixture from fixtures/media, as the most natural input for this engine (a path in Node, a Blob in the browser). */
  fixture(name: string): InputSource;
  /** The same fixture as bytes. */
  bytes(name: string): Promise<Uint8Array>;
  /** The fixture served over http(s) by a server that answers range requests, if the harness has one. */
  url?(name: string): string;
  /** Engines skip what they can't do (e.g. hardware encoders), by name. */
  skip?: Set<string>;
}

/** Engines bundle their own copy of the error classes: compare by code. */
const AbortError = "ABORTED", InvalidArgumentError = "INVALID_ARGUMENT", InvalidInputError = "INVALID_INPUT",
  LimitError = "LIMIT", NoStreamError = "NO_STREAM", UnsupportedError = "UNSUPPORTED";

async function rejectsWith(expect: Harness["expect"], p: Promise<unknown>, code: string) {
  let err: any;
  try { await p; } catch (e) { err = e; }
  expect(err, `expected a rejection with ${code}`).toBeInstanceOf(Error);
  expect(err.code).toBe(code);
  expect(err.name).toMatch(/Error$/);
}

const MP4_FTYP = [0x66, 0x74, 0x79, 0x70]; // "ftyp"

function boxOrder(data: Uint8Array): string[] {
  const out: string[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 0;
  while (at + 8 <= data.length && out.length < 20) {
    let size = view.getUint32(at);
    const type = String.fromCharCode(...data.subarray(at + 4, at + 8));
    if (size === 1) size = Number(view.getBigUint64(at + 8));
    if (size === 0) size = data.length - at;
    if (size < 8) break;
    out.push(type);
    at += size;
  }
  return out;
}

export function conformance(api: Api, h: Harness) {
  const { describe, it, expect, fixture, bytes } = h;
  const run = (name: string, fn: () => Promise<void>, timeout = 60_000) => (h.skip?.has(name) ? undefined : it(name, fn, timeout));

  describe("probe", () => {
    run("reads an MP4's streams and duration", async () => {
      const r = await api.probe(fixture("h264-aac.mp4"));
      expect(r.format.name).toContain("mp4");
      expect(r.duration).toBeCloseTo(5, 1);
      expect(r.video?.codec).toBe("h264");
      expect(r.video?.width).toBe(1280);
      expect(r.video?.height).toBe(720);
      expect(r.video?.frameRate).toBeCloseTo(30, 1);
      expect(r.audio?.codec).toBe("aac");
      expect(r.audio?.sampleRate).toBe(48000);
      expect(r.streams).toHaveLength(2);
    });
    run("reports rotation and the displayed size", async () => {
      const r = await api.probe(fixture("iphone-hevc-rotated.mov"));
      expect(r.video?.codec).toBe("hevc");
      expect(r.video?.tag).toBe("hvc1");
      expect([90, 270]).toContain(r.video?.rotation);
      expect(r.video?.displayWidth).toBe(1080);
      expect(r.video?.displayHeight).toBe(1920);
    });
    run("recognises HDR10", async () => {
      const r = await api.probe(fixture("hdr10-hevc.mp4"));
      expect(r.video?.hdr).toBe("hdr10");
      expect(r.video?.bitDepth).toBe(10);
    });
    run("lists every audio track with its language", async () => {
      const r = await api.probe(fixture("two-audio.mkv"));
      const audio = r.streams.filter((s) => s.type === "audio");
      expect(audio.map((a) => a.language)).toEqual(["eng", "nld"]);
      expect(r.format.tags.title).toBe("Two audio tracks");
    });
    run("reads audio files and their tags", async () => {
      const r = await api.probe(fixture("sine.mp3"));
      expect(r.video).toBeNull();
      expect(r.audio?.codec).toBe("mp3");
      expect(r.format.tags.artist).toBe("Fixture");
    });
    run("reads from bytes in memory", async () => {
      const r = await api.probe(await bytes("vp9-opus.webm"));
      expect(r.video?.codec).toBe("vp9");
      expect(r.audio?.codec).toBe("opus");
    });
    run("reads a stream with its index at the end", async () => {
      const data = await bytes("moov-at-end.mp4");
      async function* chunks() {
        for (let i = 0; i < data.length; i += 65536) yield data.subarray(i, i + 65536);
      }
      const r = await api.probe({ stream: chunks() });
      expect(r.video?.codec).toBe("h264");
    });
    run("rejects what isn't media", async () => {
      await rejectsWith(expect, api.probe(await bytes("garbage.bin")), InvalidInputError);
      await rejectsWith(expect, api.probe(new Uint8Array(0)), InvalidInputError);
    });
  });

  describe("transcode", () => {
    run("copies streams into another container without re-encoding", async () => {
      const r = await api.remux(fixture("moov-at-end.mp4"), { format: "mp4" });
      expect(r.video?.copied).toBe(true);
      expect(r.audio?.copied).toBe(true);
      expect(r.data!.length).toBeGreaterThan(100_000);
      // In memory, the index is moved before the media (faststart).
      const order = boxOrder(r.data!);
      expect(order.indexOf("moov")).toBeLessThan(order.indexOf("mdat"));
      expect(Array.from(r.data!.subarray(4, 8))).toEqual(MP4_FTYP);
      expect(r.mimeType).toBe("video/mp4");
    });
    run("re-encodes to H.264, scaled, upright", async () => {
      const r = await api.transcode(fixture("iphone-hevc-rotated.mov"), { video: { codec: "h264", maxSize: 640 } });
      expect(r.video?.codec).toBe("h264");
      expect(r.video?.width).toBe(360);
      expect(r.video?.height).toBe(640);
      const back = await api.probe(r.data!);
      expect(back.video?.rotation).toBe(0);
      expect(back.video?.width).toBe(360);
      expect(back.duration).toBeCloseTo(3, 0);
    });
    run("trims frame-exactly", async () => {
      const r = await api.transcode(fixture("h264-aac.mp4"), { start: 1, end: 2.5, video: { codec: "h264", maxSize: 320 } });
      expect(r.duration).toBeGreaterThan(1.4);
      expect(r.duration).toBeLessThan(1.6);
      expect(r.video?.frames).toBe(45);
    });
    run("writes WebM with VP9 and Opus", async () => {
      const r = await api.transcode(fixture("h264-aac.mp4"), { format: "webm", video: { maxSize: 320, preset: "fastest" } });
      expect(r.video?.codec).toBe("vp9");
      expect(r.audio?.codec).toBe("opus");
      expect(r.mimeType).toBe("video/webm");
      const back = await api.probe(r.data!);
      expect(back.format.name).toContain("webm");
    });
    run("extracts audio", async () => {
      const r = await api.extractAudio(fixture("h264-aac.mp4"));
      expect(r.video).toBeNull();
      expect(r.audio?.copied).toBe(true);
      expect(r.mimeType).toBe("audio/mp4");
    });
    run("encodes audio to Opus, MP3 and WAV", async () => {
      const opus = await api.transcode(fixture("stereo.wav"), { format: "ogg", audio: { codec: "opus", bitrate: 64000 } });
      expect(opus.audio?.codec).toBe("opus");
      expect(opus.audio?.sampleRate).toBe(48000);
      const mp3 = await api.transcode(fixture("stereo.wav"), { format: "mp3" });
      expect(mp3.audio?.codec).toBe("mp3");
      const wav = await api.transcode(fixture("voice.m4a"), { format: "wav", audio: { sampleRate: 16000, channels: 1 } });
      expect(wav.audio?.sampleRate).toBe(16000);
      expect(wav.audio?.channels).toBe(1);
    });
    run("joins different inputs end to end", async () => {
      const r = await api.concat([fixture("h264-aac.mp4"), fixture("vp9-opus.webm"), fixture("av1.mp4")], {
        video: { codec: "h264", width: 320, height: 180, fit: "contain", preset: "fastest" },
      });
      expect(r.duration).toBeGreaterThan(9.8);
      expect(r.duration).toBeLessThan(10.3);
      const back = await api.probe(r.data!);
      // The audio runs as long as the video, silence where an input had none.
      expect(back.audio!.duration!).toBeGreaterThan(9.8);
    }, 120_000);
    run("makes a GIF with a palette", async () => {
      const r = await api.transcode(fixture("h264-aac.mp4"), { format: "gif", duration: 1, video: { width: 160, fps: 10 } });
      expect(r.video?.pixelFormat).toBe("pal8");
      expect(String.fromCharCode(...r.data!.subarray(0, 3))).toBe("GIF");
    });
    run("streams fragmented MP4 to a sink that can't seek", async () => {
      const chunks: Uint8Array[] = [];
      const r = await api.transcode(fixture("h264-aac.mp4"), {
        output: { write: (c: Uint8Array) => { chunks.push(c); } },
        format: "mp4",
        video: { maxSize: 320, preset: "fastest" },
      });
      expect(r.data).toBeUndefined();
      const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let o = 0;
      for (const c of chunks) { all.set(c, o); o += c.length; }
      expect(boxOrder(all)).toContain("moof");
      const back = await api.probe(all);
      expect(back.video?.codec).toBe("h264");
    });
    run("reports progress up to 1", async () => {
      const seen: number[] = [];
      await api.transcode(fixture("h264-aac.mp4"), { video: { maxSize: 320, preset: "fastest" }, onProgress: (p) => seen.push(p.ratio), progressInterval: 1 });
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.at(-1)).toBe(1);
    });
    run("strips metadata on request", async () => {
      const r = await api.transcode(fixture("sine.mp3"), { format: "mp3", metadata: "strip" });
      const back = await api.probe(r.data!);
      expect(back.format.tags.artist).toBeUndefined();
      const kept = await api.transcode(fixture("sine.mp3"), { format: "mp3", metadata: { title: "New" } });
      const k = await api.probe(kept.data!);
      expect(k.format.tags.title).toBe("New");
      expect(k.format.tags.artist).toBe("Fixture");
    });
    run("enforces limits", async () => {
      await rejectsWith(expect, api.transcode(fixture("h264-aac.mp4"), { limits: { maxDuration: 2 } }), LimitError);
      await rejectsWith(expect, api.transcode(fixture("h264-aac.mp4"), { limits: { maxPixels: 1000 } }), LimitError);
    });
    run("aborts", async () => {
      const ac = new AbortController();
      const p = api.transcode(fixture("h264-aac.mp4"), { video: { codec: "vp9", preset: "best" }, signal: ac.signal });
      setTimeout(() => ac.abort(), 50);
      await rejectsWith(expect, p, AbortError);
      const pre = new AbortController();
      pre.abort();
      await rejectsWith(expect, api.probe(fixture("h264-aac.mp4"), { signal: pre.signal }), AbortError);
    });
    run("explains bad options", async () => {
      await rejectsWith(expect, api.transcode(fixture("h264-aac.mp4"), { video: { codec: "no-such-codec" } }), UnsupportedError);
      await rejectsWith(expect, api.transcode(fixture("h264-aac.mp4"), { start: 3, end: 2 }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode(fixture("sine.mp3"), { video: { codec: "h264" } }), NoStreamError);
      // A filter this build doesn't have is unsupported; a broken one is an argument error.
      await rejectsWith(expect, api.transcode(fixture("h264-aac.mp4"), { video: { filter: "no_such_filter" } }), UnsupportedError);
      await rejectsWith(expect, api.transcode(fixture("h264-aac.mp4"), { video: { filter: "scale=w=banana" } }), InvalidArgumentError);
    });
    run("survives a truncated file", async () => {
      const r = await api.transcode(fixture("truncated.mp4"), { video: { maxSize: 320 } });
      expect(r.duration).toBeGreaterThanOrEqual(0);
    });
  });

  describe("thumbnail", () => {
    run("takes a JPEG at a time, upright and scaled", async () => {
      const t = await api.thumbnail(fixture("iphone-hevc-rotated.mov"), { at: 1, maxSize: 320 });
      expect(t.mimeType).toBe("image/jpeg");
      expect(t.width).toBe(180);
      expect(t.height).toBe(320);
      expect(t.time).toBeCloseTo(1, 1);
      expect(Array.from(t.data.subarray(0, 2))).toEqual([0xff, 0xd8]);
    });
    run("writes WebP and PNG", async () => {
      const w = await api.thumbnail(fixture("h264-aac.mp4"), { format: "webp", width: 200 });
      expect(String.fromCharCode(...w.data.subarray(8, 12))).toBe("WEBP");
      const p = await api.thumbnail(fixture("still.png"), { format: "png" });
      expect(p.width).toBe(400);
      expect(Array.from(p.data.subarray(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    });
    run("several at once", async () => {
      const ts = await api.thumbnails(fixture("h264-aac.mp4"), { count: 4, width: 64 });
      expect(ts).toHaveLength(4);
      expect(ts[0]!.time!).toBeLessThan(ts[3]!.time!);
    });
    run("past the end takes the last frame", async () => {
      const t = await api.thumbnail(fixture("h264-aac.mp4"), { at: 999, width: 64 });
      expect(t.time!).toBeGreaterThan(4.5);
    });
  });

  describe("waveform", () => {
    run("finds the loud part", async () => {
      const w = await api.waveform(fixture("burst.wav"), { buckets: 30 });
      expect(w.peaks).toHaveLength(30);
      expect(w.duration).toBeCloseTo(3, 1);
      expect(w.peaks[2]).toBeLessThan(0.01);
      expect(w.peaks[15]).toBeCloseTo(0.8, 1);
      expect(w.rms[15]).toBeCloseTo(0.8 / Math.SQRT2, 1);
      expect(w.peaks[28]).toBeLessThan(0.01);
    });
    run("needs audio", async () => {
      await rejectsWith(expect, api.waveform(fixture("av1.mp4")), NoStreamError);
    });
  });

  describe("frames and samples", () => {
    run("yields RGBA frames at a rate", async () => {
      const reader = api.frames(fixture("vp9-opus.webm"), { fps: 5, width: 64 });
      const info = await reader.info();
      expect(info.width).toBe(64);
      expect(info.height).toBe(36);
      let n = 0;
      for await (const f of reader) {
        expect(f.data.length).toBe(64 * 36 * 4);
        n++;
      }
      expect(n).toBe(15);
    });
    run("stops early without decoding the rest", async () => {
      let n = 0;
      for await (const f of api.frames(fixture("h264-aac.mp4"), { start: 2, pixelFormat: "gray", width: 32 })) {
        expect(f.time).toBeGreaterThanOrEqual(2);
        if (++n === 3) break;
      }
      expect(n).toBe(3);
    });
    run("yields PCM chunks", async () => {
      let total = 0;
      for await (const c of api.samples(fixture("stereo.wav"), { sampleRate: 8000, channels: 1, chunkSize: 800 })) {
        expect(c.data).toBeInstanceOf(Float32Array);
        total += c.samples;
      }
      expect(total).toBe(24000);
    });
  });

  describe("concurrency and lifetimes", () => {
    run("runs many jobs at once", async () => {
      const jobs = [
        ...Array.from({ length: 6 }, (_, i) => api.thumbnail(fixture("h264-aac.mp4"), { at: i * 0.7, width: 64 }).then((t) => t.width)),
        ...Array.from({ length: 4 }, () => api.probe(fixture("vp9-opus.webm")).then((r) => r.video?.width)),
        api.transcode(fixture("h264-aac.mp4"), { duration: 1, video: { maxSize: 160, preset: "fastest" } }).then((r) => r.video?.width),
        api.waveform(fixture("burst.wav"), { buckets: 10 }).then((w) => w.peaks.length),
      ];
      const out = await Promise.all(jobs);
      expect(out.slice(0, 6)).toEqual([64, 64, 64, 64, 64, 64]);
      expect(out.slice(6, 10)).toEqual([640, 640, 640, 640]);
      expect(out[10]).toBe(160);
      expect(out[11]).toBe(10);
    }, 120_000);
    run("abandons readers early, again and again", async () => {
      for (let round = 0; round < 8; round++) {
        let n = 0;
        for await (const f of api.frames(fixture("h264-aac.mp4"), { width: 32, pixelFormat: "gray" })) {
          expect(f.data.length).toBe(32 * 18);
          if (++n === 2) break;
        }
        let m = 0;
        for await (const c of api.samples(fixture("stereo.wav"), { chunkSize: 1000 })) {
          expect(c.samples).toBe(1000);
          if (++m === 2) break;
        }
        expect([n, m]).toEqual([2, 2]);
      }
    });
    run("aborts a reader", async () => {
      const ac = new AbortController();
      let n = 0;
      let err: any;
      try {
        for await (const _ of api.frames(fixture("h264-aac.mp4"), { width: 32, signal: ac.signal })) {
          if (++n === 3) ac.abort();
        }
      } catch (e) {
        err = e;
      }
      expect(n).toBeLessThanOrEqual(4);
      expect(err?.code).toBe("ABORTED");
      // The engine is still healthy afterwards.
      expect((await api.probe(fixture("sine.mp3"))).audio?.codec).toBe("mp3");
    });
    if (h.url) {
      run("reads an http URL by range", async () => {
        const r = await api.probe(h.url!("moov-at-end.mp4"));
        expect(r.video?.codec).toBe("h264");
        const t = await api.thumbnail(h.url!("h264-aac.mp4"), { at: 4, width: 64 });
        expect(t.time!).toBeGreaterThan(3.9);
        await rejectsWith(expect, api.probe(h.url!("no-such-file.mp4")), "IO");
      });
    }
  });

  describe("hostile input", () => {
    // Each of these crashed, hung or threw a non-media error in the core once.
    run("a WAV whose codec never names a sample format", async () => {
      // Says DTS, holds noise: the decoder has no sample format until a frame decodes.
      await rejectsWith(expect, api.waveform(fixture("dts-no-sample-format.wav")), InvalidInputError);
    });
    run("tags that aren't UTF-8", async () => {
      const r = await api.probe(fixture("bad-utf8-tag.mp3"));
      expect(r.format.tags.artist).toBe("Fix\uFFFDure");
    });
    run("a decoder that fails while draining", async () => {
      // truncated.mp4's last access unit is cut: the decoder errors at the flush.
      let n = 0;
      for await (const _ of api.frames(fixture("truncated.mp4"), { width: 32, pixelFormat: "gray" })) n++;
      expect(n).toBeGreaterThan(0);
    }, 20_000);
    run("options out of range", async () => {
      await rejectsWith(expect, api.thumbnail(fixture("h264-aac.mp4"), { at: "xms" }), InvalidArgumentError);
      await rejectsWith(expect, api.thumbnail(fixture("h264-aac.mp4"), { at: 1e300 }), InvalidArgumentError);
      await rejectsWith(expect, api.waveform(fixture("stereo.wav"), { buckets: 1e20 }), InvalidArgumentError);
      await rejectsWith(expect, api.frames(fixture("h264-aac.mp4"), { fps: 1e9 }).info(), InvalidArgumentError);
      await rejectsWith(expect, api.frames(fixture("h264-aac.mp4"), { width: 30000, height: 30000 }).info(), InvalidArgumentError);
      await rejectsWith(expect, api.samples(fixture("stereo.wav"), { sampleRate: 0 }).info(), InvalidArgumentError);
    });
    run("limits.maxOutputBytes is a hard bound", async () => {
      // A stream copy of 743887 bytes: the trailer used to slip past the check.
      await rejectsWith(expect, api.transcode(fixture("h264-aac.mp4"), { limits: { maxOutputBytes: 740000 } }), LimitError);
      const r = await api.transcode(fixture("h264-aac.mp4"), { limits: { maxOutputBytes: 750000 } });
      expect(r.data!.length).toBeLessThanOrEqual(750000);
    });
  });

  describe("capabilities", () => {
    run("lists what the build can do", async () => {
      const caps = await api.capabilities();
      expect(caps.engine).toBe(api.engine);
      expect(caps.ffmpeg).toMatch(/\d+\.\d+/);
      expect(caps.license).toMatch(/LGPL|GPL/);
      expect(await api.canDecode("h264")).toBe(true);
      expect(await api.canEncode("aac")).toBe(true);
      expect(await api.canEncode("opus")).toBe(true);
      expect(await api.canEncode("no-such-codec")).toBe(false);
    });
  });
}
