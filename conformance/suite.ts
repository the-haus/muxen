/**
 * The conformance suite: one set of expectations every engine must meet.
 * Node.js runs it with vitest; the browser engine runs it in Chromium,
 * Firefox and WebKit; React Native runs it inside the example app.
 *
 * It only uses the public API and a way to load fixtures as bytes.
 */

import type { Api, InputSource } from "../packages/shared/src/index.js";
import { editPlan } from "./edit-plan";  // no extension: Metro resolves .ts only so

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

/** When the picture first turns white, and when the sound first turns loud: the sync fixtures flash and click together. */
async function flashAndClick(api: Api, input: InputSource) {
  let flash: number | null = null, click: number | null = null;
  for await (const f of api.frames(input, { pixelFormat: "gray", width: 16 })) {
    if (f.data[100]! > 128) { flash = f.time; break; }
  }
  for await (const c of api.samples(input, { channels: 1 })) {
    for (let i = 0; i < c.samples; i++) if (Math.abs(c.data[i]!) > 0.3) { click = c.time + i / c.sampleRate; break; }
    if (click !== null) break;
  }
  return { flash: flash!, click: click! };
}

/** Which corner of the first frame the red box of the rotation fixtures is in. */
async function redCorner(api: Api, input: InputSource) {
  for await (const f of api.frames(input, { pixelFormat: "rgb24" })) {
    const W = f.width, H = f.height;
    const red = (x: number, y: number) => {
      const o = (y * W + x) * 3;
      return f.data[o]! > 150 && f.data[o + 1]! < 80 && f.data[o + 2]! < 80;
    };
    const q = { tl: red(2, 2), tr: red(W - 3, 2), bl: red(2, H - 3), br: red(W - 3, H - 3) };
    return { width: W, height: H, corner: Object.entries(q).filter(([, v]) => v).map(([k]) => k).join(",") };
  }
  return null;
}

/** The colour at (x, y) of a 64-pixel-wide copy of the frame on screen at `time`. */
async function pixelAt(api: Api, input: InputSource, time: number, x: number, y: number): Promise<[number, number, number]> {
  let last: [number, number, number] | null = null;
  for await (const f of api.frames(input, { pixelFormat: "rgb24", width: 64 })) {
    if (f.time > time + 1e-3 && last) break;
    const o = (y * f.width + x) * 3;
    last = [f.data[o]!, f.data[o + 1]!, f.data[o + 2]!];
  }
  return last!;
}

const isRed = ([r, g, b]: number[]) => r! > 180 && g! < 70 && b! < 70;
const isGreen = ([r, g, b]: number[]) => g! > 180 && r! < 70 && b! < 70;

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
    run("hardware: \"require\" encodes in hardware or fails, never in software", async () => {
      let r: Awaited<ReturnType<Api["transcode"]>> | undefined;
      let err: any;
      try {
        r = await api.transcode(fixture("h264-aac.mp4"), { duration: 0.5, video: { codec: "h264", hardware: "require", maxSize: 320 }, audio: false });
      } catch (e) {
        err = e;
      }
      if (r) expect(r.video?.hardware).toBe(true);
      else expect(err?.code).toBe(UnsupportedError);
    });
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
    run("seeks a reader, forward, back and after the end", async () => {
      const reader = api.frames(fixture("h264-aac.mp4"), { pixelFormat: "gray", width: 32 });
      expect((await reader.next()).value.time).toBeCloseTo(0, 3);
      await reader.seek(3);
      expect((await reader.next()).value.time).toBeCloseTo(3, 2);
      expect((await reader.next()).value.time).toBeCloseTo(3 + 1 / 30, 2);
      await reader.seek("0:01.5");
      expect((await reader.next()).value.time).toBeCloseTo(1.5, 2);
      let n = 0;
      for await (const _ of { [Symbol.asyncIterator]: () => reader }) n++;  // to the end, without closing
      expect(n).toBe(104);
      await reader.seek(4.9);
      const f = await reader.next();
      expect(f.done).toBe(false);
      expect(f.value.time).toBeGreaterThan(4.89);
      await reader.close();
      await rejectsWith(expect, reader.seek(1), InvalidArgumentError);
      const s = api.samples(fixture("stereo.wav"), { channels: 1, end: 2 });
      await s.seek(1.25);
      const c = await s.next();
      expect(c.value.time).toBeCloseTo(1.25, 3);
      await s.seek(2.5);  // past `end`: nothing
      expect((await s.next()).done).toBe(true);
      await s.close();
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

  describe("edge cases", () => {
    const small = { codec: "h264", preset: "fastest" } as const;

    run("keeps surround: 5.1 AAC and 7.1 Opus; MP3 downmixes", async () => {
      const aac = await api.transcode(fixture("surround-51.m4a"), { format: "m4a", audio: { codec: "aac" } });
      expect(aac.audio?.channels).toBe(6);
      const opus = await api.transcode(fixture("surround-71.flac"), { format: "opus" });
      expect(opus.audio?.channels).toBe(8);
      expect((await api.probe(opus.data!)).audio?.channels).toBe(8);
      const mp3 = await api.transcode(fixture("surround-51.m4a"), { format: "mp3" });
      expect(mp3.audio?.channels).toBe(2);
    });
    run("takes any sample format and rate; Opus plays at 48 kHz", async () => {
      for (const [name, seconds] of [["mono-u8-8k.wav", 1], ["mono-s32-22k.wav", 0.5], ["mono-dbl-96k.wav", 0.1]] as const) {
        for (const format of ["opus", "m4a", "mp3", "flac"] as const) {
          const r = await api.transcode(fixture(name), { format });
          const back = await api.probe(r.data!);
          expect(back.audio?.channels, `${name} → ${format}`).toBe(1);
          expect(back.duration!, `${name} → ${format}`).toBeGreaterThan(seconds * 0.95);
          if (format === "opus") expect(r.audio?.sampleRate).toBe(48000);
        }
      }
    }, 120_000);
    run("keeps sound and picture in sync: MPEG-TS start times, late audio, trims", async () => {
      for (const [name, opts] of [["sync.ts", {}], ["late-audio.mkv", {}], ["late-audio.mkv", { start: 0.2 }], ["sync.ts", { start: 0.5, format: "webm" }]] as const) {
        const r = await api.transcode(fixture(name), { video: { maxSize: 160, preset: "fastest" }, ...opts });
        const { flash, click } = await flashAndClick(api, r.data!);
        expect(Math.abs(click - flash), `${name} ${JSON.stringify(opts)}`).toBeLessThan(0.045);
      }
    }, 120_000);
    run("turns rotated video upright, also when trimmed", async () => {
      for (const [r, corner] of [[90, "tr"], [180, "br"], [270, "bl"]] as const) {
        const out = await api.transcode(fixture(`rotated-${r}.mp4`), { start: 0.5, video: small });
        expect(await redCorner(api, out.data!), `${r}°`).toEqual({ width: r === 180 ? 160 : 90, height: r === 180 ? 90 : 160, corner });
        expect((await api.probe(out.data!)).video?.rotation).toBe(0);
        const thumb = await api.thumbnail(fixture(`rotated-${r}.mp4`));
        expect(thumb.width).toBe(r === 180 ? 160 : 90);
      }
    });
    run("squares anamorphic pixels", async () => {
      const r = await api.transcode(fixture("anamorphic.mkv"), { video: small });
      expect([r.video?.width, r.video?.height]).toEqual([320, 180]);
      expect((await api.probe(r.data!)).video?.sampleAspectRatio).toBe("1:1");
      const c = await api.transcode(fixture("anamorphic.mkv"), { video: { ...small, width: 160, height: 160, fit: "contain" } });
      expect((await api.probe(c.data!)).video?.sampleAspectRatio).toBe("1:1");
    });
    run("maps HDR10 to SDR, 10-bit and 4:4:4 to 8-bit 4:2:0, interlaced to progressive", async () => {
      const hdr = await api.probe((await api.transcode(fixture("hdr10-hevc.mp4"), { duration: 0.3, video: { ...small, maxSize: 160 } })).data!);
      expect(hdr.video?.hdr).toBeNull();
      expect(hdr.video?.colorTransfer).toBe("bt709");
      expect(hdr.video?.bitDepth).toBe(8);
      const ten = await api.transcode(fixture("h264-10bit.mkv"), { video: small });
      expect(ten.video?.pixelFormat).toBe("yuv420p");
      const odd = await api.transcode(fixture("odd-641x359.mkv"), { video: small });
      expect([odd.video?.width, odd.video?.height, odd.video?.pixelFormat]).toEqual([640, 358, "yuv420p"]);
      const inter = await api.transcode(fixture("interlaced.mkv"), { video: small });
      expect((await api.probe(inter.data!)).video?.fieldOrder).toBe("progressive");
    });
    run("caps a 240 fps source; keeps a single frame", async () => {
      const r = await api.transcode(fixture("fps240.mp4"), { video: { ...small, maxFps: 30 } });
      expect(r.video?.frames).toBe(30);
      expect((await api.probe(r.data!)).video?.frameRate).toBeCloseTo(30, 1);
      const one = await api.transcode(fixture("one-frame.mp4"), { video: small });
      expect(one.video?.frames).toBe(1);
      expect((await api.probe(one.data!)).video?.frames).toBe(1);
    });
    run("treats album art as a cover, not a video", async () => {
      expect((await api.probe(fixture("cover.mp3"))).video).toBeNull();
      const m4a = await api.transcode(fixture("cover.mp3"), { format: "m4a" });
      expect(m4a.video).toBeNull();
      const back = await api.probe(m4a.data!);
      expect(back.streams.filter((s) => s.attachedPicture)).toHaveLength(1);
      await rejectsWith(expect, api.transcode(fixture("cover.mp3"), { format: "mp4", video: { codec: "h264" } }), NoStreamError);
      const t = await api.thumbnail(fixture("cover.mp3"));
      expect([t.width, t.height]).toEqual([64, 64]);
    });
    run("converts subtitles and keeps chapters, trimmed", async () => {
      const mkv = await api.transcode(fixture("subs.mp4"), { format: "mkv", subtitles: true, start: 1, video: small });
      const back = await api.probe(mkv.data!);
      expect(back.streams.find((s) => s.type === "subtitle")?.codec).toBe("subrip");
      expect(back.chapters.map((c) => [c.title, c.start, c.end])).toEqual([["Two", 0, 1]]);
      expect(back.format.tags.title).toBe("Chaptered");
      const webm = await api.transcode(fixture("subs.mkv"), { format: "webm", subtitles: true, video: { preset: "fastest" } });
      expect((await api.probe(webm.data!)).streams.find((s) => s.type === "subtitle")?.codec).toBe("webvtt");
    });
    run("seeks into an MPEG-TS whose first keyframe comes late", async () => {
      const t = await api.thumbnail(fixture("late-keyframe.ts"), { at: 0.5, width: 32 });
      expect(t.time!).toBeCloseTo(0.5, 2);
      const keys: number[] = [];
      for await (const f of api.frames(fixture("late-keyframe.ts"), { keyframesOnly: true, width: 16 })) keys.push(+f.time.toFixed(2));
      expect(keys).toEqual([0.3, 1.3]);
      const r = await api.transcode(fixture("late-keyframe.ts"), { start: 1, video: small });
      expect(r.duration).toBeGreaterThan(1.1);
    });
    run("rejects ranges that keep nothing and malformed times", async () => {
      await rejectsWith(expect, api.transcode(fixture("rotated-90.mp4"), { start: 10 }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode(fixture("rotated-90.mp4"), { start: 1, end: 1 }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode(fixture("rotated-90.mp4"), { duration: 0 }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode(fixture("rotated-90.mp4"), { start: -1 }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode(fixture("rotated-90.mp4"), { start: "xms" }), InvalidArgumentError);
      await rejectsWith(expect, api.thumbnails(fixture("rotated-90.mp4"), { times: ["1:x"] }), InvalidArgumentError);
      await rejectsWith(expect, api.waveform(fixture("stereo.wav"), { start: 2, end: 1 }), InvalidArgumentError);
      let err: any;
      try { for await (const _ of api.samples(fixture("stereo.wav"), { start: -1 })) break; } catch (e) { err = e; }
      expect(err?.code).toBe(InvalidArgumentError);
    });
    run("joins inputs with and without video or audio", async () => {
      const r = await api.concat([fixture("sine.mp3"), fixture("rotated-90.mp4"), fixture("cover.mp3")], {
        video: { ...small, width: 90, height: 160, fit: "contain" },
      });
      const back = await api.probe(r.data!);
      const total = (await api.probe(fixture("sine.mp3"))).duration! + 2 + 1;
      expect(back.video?.duration!).toBeCloseTo(total, 0);
      expect(back.audio?.duration!).toBeCloseTo(total, 0);
      const audioOnly = await api.concat([fixture("mono-u8-8k.wav"), fixture("stereo.wav")], { format: "wav" });
      expect(audioOnly.duration).toBeCloseTo(4, 1);
      expect(audioOnly.video).toBeNull();
    }, 120_000);
    run("writes every container with its defaults", async () => {
      const audio = ["m4a", "ogg", "opus", "mp3", "aac", "wav", "flac", "aiff", "caf"] as const;
      const video = ["mp4", "mov", "webm", "mkv", "mpegts", "ivf", "gif", "apng", "webp"] as const;
      for (const format of [...audio, ...video]) {
        const isAudio = (audio as readonly string[]).includes(format);
        let r;
        try {
          r = await api.transcode(fixture(isAudio ? "subs.mp4" : "rotated-90.mp4"), { format, duration: 1, video: isAudio ? undefined : { preset: "fastest" } });
        } catch (e: any) {
          // A build without the default encoder says so; nothing else may fail.
          expect(e.code, `${format}: ${e.message}`).toBe(UnsupportedError);
          continue;
        }
        expect(r.data!.length, format).toBeGreaterThan(100);
        if (isAudio) expect(r.video, format).toBeNull();
        if (format === "apng" || format === "webp") continue;  // these demuxers can't measure their files
        const back = await api.probe(r.data!);
        expect(back.duration!, format).toBeGreaterThan(0.9);
        expect(back.duration!, format).toBeLessThan(1.1);
        if (!isAudio) expect([back.video?.width, back.video?.height], format).toEqual([90, 160]);
      }
    }, 180_000);
    run("thumbnails: the frame on screen, the last frame at the end, times in the order given", async () => {
      const on = await api.thumbnail(fixture("sync.ts"), { at: 1.04, width: 32 });
      expect(on.time!).toBeCloseTo(1.0213, 3);
      const last = await api.thumbnail(fixture("rotated-90.mp4"), { at: 2, width: 32 });
      expect(last.time!).toBeCloseTo(1.9, 2);
      const ts = await api.thumbnails(fixture("rotated-90.mp4"), { times: [1.5, 0.5, "0:01", 99], width: 32 });
      expect(ts.map((t) => +t.time!.toFixed(3))).toEqual([1.5, 0.5, 1, 1.9]);
      const still = await api.thumbnail(fixture("still.jpg"), { at: 5, maxSize: 64 });
      expect(still.time).toBe(0);
    });
    run("frames: every pixel format tightly packed at an odd size", async () => {
      const half = (n: number) => Math.ceil(n / 2);
      const layouts: Record<string, (w: number, h: number) => number[]> = {
        rgba: (w, h) => [w * h * 4], rgb24: (w, h) => [w * h * 3], gray: (w, h) => [w * h],
        yuv420p: (w, h) => [w * h, half(w) * half(h), half(w) * half(h)],
        nv12: (w, h) => [w * h, half(w) * 2 * half(h)],
        yuv444p: (w, h) => [w * h, w * h, w * h],
        yuva420p: (w, h) => [w * h, half(w) * half(h), half(w) * half(h), w * h],
      };
      for (const [pixelFormat, sizes] of Object.entries(layouts)) {
        for await (const f of api.frames(fixture("odd-641x359.mkv"), { pixelFormat })) {
          expect([f.width, f.height, f.pixelFormat]).toEqual([641, 359, pixelFormat]);
          const planes = sizes(641, 359);
          expect(f.planes).toEqual(planes.map((_, i) => planes.slice(0, i).reduce((a, b) => a + b, 0)));
          expect(f.data.length).toBe(planes.reduce((a, b) => a + b, 0));
          break;
        }
      }
    });
    run("frames: a rate on variable-rate input, start and end", async () => {
      const times: number[] = [];
      for await (const f of api.frames(fixture("vfr.mkv"), { fps: 2, end: 4, width: 16 })) times.push(+f.time.toFixed(2));
      expect(times).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
      const cut: number[] = [];
      for await (const f of api.frames(fixture("rotated-90.mp4"), { start: 1, end: 1.25, width: 16 })) cut.push(+f.time.toFixed(2));
      expect(cut).toEqual([1, 1.1, 1.2]);
    });
    run("samples: full chunks, then the last partial one", async () => {
      const sizes: number[] = [];
      for await (const c of api.samples(fixture("stereo.wav"), { chunkSize: 1000 })) {
        expect(c.data.length).toBe(c.samples * 2);
        sizes.push(c.samples);
      }
      expect(sizes).toHaveLength(133);
      expect(new Set(sizes.slice(0, -1))).toEqual(new Set([1000]));
      expect(sizes.at(-1)).toBe(300);
    });
    run("waveform: more buckets than samples", async () => {
      const w = await api.waveform(fixture("mono-dbl-96k.wav"), { buckets: 20_000 });
      expect(w.peaks).toHaveLength(20_000);
      expect(Array.from(w.peaks).every((p) => p >= 0 && p <= 1)).toBe(true);
      expect(Math.max(...w.peaks)).toBeGreaterThan(0.1);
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

  describe("filter graphs", () => {
    const cube = (rgb: string) => new TextEncoder().encode(`LUT_3D_SIZE 2\n${`${rgb}\n`.repeat(8)}`);
    run("overlays a second input for part of the time (enable=between)", async () => {
      const r = await api.transcode({
        inputs: [fixture("h264-aac.mp4"), { input: fixture("still.png"), loop: true, duration: 5 }],
        graph: "[1:v]scale=128:72,lutrgb=r=0:g=255:b=0[logo];[0:v][logo]overlay=0:0:enable='between(t,1,3)'[v]",
        map: { video: "[v]", audio: "[0:a]" },
        video: { codec: "h264", maxSize: 640, preset: "fastest" },
      });
      expect(r.duration).toBeCloseTo(5, 1);
      expect([r.video?.width, r.video?.height]).toEqual([640, 360]);
      expect(r.audio?.codec).toBe("aac");
      expect(isGreen(await pixelAt(api, r.data!, 2, 2, 2))).toBe(true);
      expect(isGreen(await pixelAt(api, r.data!, 0.5, 2, 2))).toBe(false);
      expect(isGreen(await pixelAt(api, r.data!, 4, 2, 2))).toBe(false);
    });
    run("mixes audio and pads it with silence (amix, anullsrc)", async () => {
      // 3 s of tone mixed with 5 s of silence: 5 s of audio, silent after 3 s.
      const r = await api.transcode({
        inputs: [fixture("h264-aac.mp4"), fixture("stereo.wav")],
        graph: "anullsrc=r=48000:cl=stereo,atrim=duration=5[s];[1:a][s]amix=inputs=2:duration=longest:normalize=0[a]",
        map: { video: "[0:v]", audio: "[a]" },
        video: { codec: "h264", maxSize: 320, preset: "fastest" },
        audio: { codec: "aac" },
      });
      expect(r.duration).toBeCloseTo(5, 1);
      expect(r.audio?.channels).toBe(2);
      const w = await api.waveform(r.data!, { buckets: 10 });
      expect(w.duration).toBeCloseTo(5, 1);
      expect(w.peaks[2]!).toBeGreaterThan(0.3);
      expect(w.peaks[8]!).toBeLessThan(0.01);
    });
    run("joins three trimmed segments, each with its own filters (concat)", async () => {
      const src = fixture("h264-aac.mp4");
      const r = await api.transcode({
        inputs: [{ input: src, start: 0, end: 1 }, { input: src, start: 2, end: 3 }, { input: src, start: 4, end: 4.5 }],
        graph: "[0:v]hflip[v0];[1:v]hue=s=0[v1];[2:v]lutrgb=r=255:g=0:b=0[v2];" +
          "[v0][0:a][v1][1:a][v2][2:a]concat=n=3:v=1:a=1[v][a]",
        video: { codec: "h264", maxSize: 320, preset: "fastest" },
      });
      expect(r.duration).toBeGreaterThan(2.45);
      expect(r.duration).toBeLessThan(2.55);
      expect(r.video?.frames).toBe(75);
      const [gr, gg, gb] = await pixelAt(api, r.data!, 1.5, 20, 20);
      expect(Math.abs(gr - gg) + Math.abs(gg - gb)).toBeLessThan(12);  // the middle one is grey
      expect(isRed(await pixelAt(api, r.data!, 2.2, 20, 20))).toBe(true);
      const back = await api.probe(r.data!);
      expect(back.duration!).toBeCloseTo(2.5, 1);
    });
    run("changes speed (setpts, atempo) with progress measured on the output", async () => {
      const seen: number[] = [];
      const r = await api.transcode({
        inputs: [fixture("h264-aac.mp4")],
        graph: "[0:v]setpts=PTS/2[v];[0:a]atempo=2[a]",
        video: { codec: "h264", maxSize: 320, preset: "fastest" },
        progressInterval: 0,
        onProgress: (p) => seen.push(p.ratio),
      });
      expect(r.duration).toBeGreaterThan(2.4);
      expect(r.duration).toBeLessThan(2.6);
      const back = await api.probe(r.data!);
      expect(back.audio?.duration!).toBeCloseTo(2.5, 1);
      expect(seen.length).toBeGreaterThan(2);
      expect(seen.at(-1)).toBe(1);
      expect(seen.some((x) => x > 0.2 && x < 0.95)).toBe(true);
      for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]! - 0.05);
      // With the output's length given, it's measured against that.
      const hinted: Array<{ ratio: number; duration: number }> = [];
      await api.transcode({
        inputs: [fixture("h264-aac.mp4")],
        graph: "[0:v]setpts=PTS/2[v];[0:a]atempo=2[a]",
        duration: 2.5,
        video: { codec: "h264", maxSize: 160, preset: "fastest" },
        progressInterval: 0,
        onProgress: (p) => hinted.push({ ratio: p.ratio, duration: p.duration }),
      });
      expect(hinted.every((p) => p.duration === 2.5)).toBe(true);
      expect(hinted.at(-1)!.ratio).toBe(1);
    });
    run("reads a LUT passed as bytes (lut3d with a generated .cube)", async () => {
      const r = await api.transcode({
        inputs: [{ input: fixture("h264-aac.mp4"), end: 1 }],
        files: { "looks/red.cube": cube("1 0 0") },
        graph: "[0:v]lut3d=file={looks/red.cube}[v]",
        map: { video: "[v]", audio: false },
        video: { codec: "h264", maxSize: 160, preset: "fastest" },
      });
      expect(r.audio).toBeNull();
      expect(isRed(await pixelAt(api, r.data!, 0.5, 30, 20))).toBe(true);
      // The same graph string, a second file: each job has its own copies.
      const g = await api.transcode({
        inputs: [{ input: fixture("h264-aac.mp4"), end: 1 }],
        files: { "looks/red.cube": cube("0 1 0") },
        graph: "[0:v]lut3d=file={looks/red.cube}[v]",
        video: { codec: "h264", maxSize: 160, preset: "fastest" },
        audio: false,
      });
      expect(isGreen(await pixelAt(api, g.data!, 0.5, 30, 20))).toBe(true);
    });
    run("cross-fades two clips (xfade, acrossfade)", async () => {
      const src = fixture("h264-aac.mp4");
      const r = await api.transcode({
        inputs: [{ input: src, end: 3 }, { input: src, start: 1, end: 4 }],
        graph: "[0:v]fps=30,format=yuv420p[a];[1:v]fps=30,format=yuv420p[b];[a][b]xfade=transition=fade:duration=1:offset=2[v];" +
          "[0:a][1:a]acrossfade=d=1[x]",
        map: { video: "[v]", audio: "[x]" },
        video: { codec: "h264", maxSize: 320, preset: "fastest" },
      });
      expect(r.duration).toBeGreaterThan(4.9);
      expect(r.duration).toBeLessThan(5.1);
      expect(r.video?.frames).toBe(150);
      const back = await api.probe(r.data!);
      expect(back.audio?.duration!).toBeCloseTo(5, 1);
    });
    run("turns a looped PNG into a moving picture (zoompan)", async () => {
      const r = await api.transcode({
        inputs: [{ input: fixture("still.png"), loop: true, duration: 2, fps: 25 }],
        graph: "[0:v]zoompan=z='min(zoom+0.02,2)':d=1:s=320x240:fps=25[v]",
        video: { codec: "h264", preset: "fastest" },
      });
      expect(r.duration).toBeCloseTo(2, 1);
      expect(r.video?.frames).toBe(50);
      expect([r.video?.width, r.video?.height]).toEqual([320, 240]);
      expect(r.audio).toBeNull();
      const first = await api.thumbnail(r.data!, { at: 0, width: 32, format: "png" });
      const last = await api.thumbnail(r.data!, { at: 1.9, width: 32, format: "png" });
      expect(first.data.some((b, i) => b !== last.data[i])).toBe(true);  // it moves (the device runner has no .not)
    });
    run("a still picture without loop is one frame; the output's duration cuts", async () => {
      const r = await api.transcode({
        inputs: [fixture("still.jpg"), fixture("stereo.wav")],
        graph: "[0:v]zoompan=d=75:s=320x240:fps=25[v]",
        map: { video: "[v]", audio: "[1:a]" },
        duration: 2,
        video: { codec: "h264", preset: "fastest" },
      });
      expect(r.duration).toBeGreaterThan(1.95);
      expect(r.duration).toBeLessThan(2.1);
      expect(r.video?.frames).toBe(50);
    });
    run("rejects bad graphs, labels and files with typed errors", async () => {
      const src = fixture("h264-aac.mp4");
      await rejectsWith(expect, api.transcode({ inputs: [src], graph: "[0:v]no_such_filter[v]" }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode({ inputs: [src], graph: "[2:v]null[v]" }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode({ inputs: [fixture("stereo.wav")], graph: "[0:v]null[v]" }), NoStreamError);
      await rejectsWith(expect, api.transcode({ inputs: [src], graph: "[0:v]null[v]", map: { video: "[nope]" } }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode({ inputs: [{ input: fixture("still.png"), loop: true }] }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode({ inputs: [src], files: { "../x.cube": new Uint8Array(1) }, graph: "[0:v]null[v]" }), InvalidArgumentError);
      await rejectsWith(expect, api.transcode({ inputs: [src], graph: "[0:v]null[v]", video: "copy" }), InvalidArgumentError);
    });
    /** Renders the editor's plan with `clip` as its clips; checks the output. */
    const renderPlan = async (clip: string, decode?: { hardware: "prefer" | "off" }, loopClips = false) => {
      const files: Record<string, Uint8Array> = {};
      for (const id of editPlan.luts) files[`looks/${id}.cube`] = cube("0.9 0.5 0.2");
      const pictures = ["still.jpg", "still.png"];
      const r = await api.transcode({
        inputs: editPlan.inputs.map((i) =>
          i.kind === "clip"
            ? loopClips ? { input: fixture(clip), loop: true, duration: (i.endMs - i.startMs) / 1000 } : { input: fixture(clip), start: i.startMs / 1000, end: i.endMs / 1000 }
          : i.kind === "photo" ? { input: fixture("still.jpg"), loop: true, fps: 30, duration: (i.endMs - i.startMs) / 1000 }
          : { input: fixture(pictures[1]!) }),
        files,
        graph: editPlan.graph,
        map: { video: "[vout]", audio: "[aout]" },
        duration: editPlan.durationMs / 1000,
        video: { codec: "h264", fps: 30, preset: "fastest" },
        audio: { codec: "aac", sampleRate: 48000, channels: 2 },
        ...(decode ? { decode } : {}),
      });
      expect([r.video?.width, r.video?.height]).toEqual([1080, 1920]);
      expect(r.duration).toBeGreaterThan(8.75);
      expect(r.duration).toBeLessThan(8.9);
      expect(r.video?.frames).toBe(264);
      expect(r.audio?.channels).toBe(2);
      const back = await api.probe(r.data!);
      expect(back.duration!).toBeCloseTo(8.8, 1);
      return r;
    };
    run("renders an editor's real plan (xfade, overlays, lut3d, zoompan, rotate, grading)", async () => {
      await renderPlan("h264-aac.mp4");
    }, 300_000);
    // The same plan decoded in software and (where the platform has one) by
    // the platform's decoder: the suite's timings compare them.
    run("renders the editor's plan, decode: off", async () => {
      const r = await renderPlan("h264-aac.mp4", { hardware: "off" });
      expect(r.decoders.every((d) => !d.hardware)).toBe(true);
    }, 300_000);
    run("renders the editor's plan, decode: prefer", async () => {
      const r = await renderPlan("h264-aac.mp4", { hardware: "prefer" });
      const caps = await api.capabilities();
      const clips = r.decoders.filter((d) => d.type === "video" && d.decoder.startsWith("h264"));
      expect(clips.length).toBe(2);
      // Hardware where the platform has it; software if it gave way.
      if (caps.hardwareDecoders.includes("h264")) expect(clips.every((d) => d.hardware || d.fellBack), JSON.stringify(clips)).toBe(true);
    }, 300_000);
    // From the 4K HDR clip phones record (looped to the plan's lengths: 480
    // frames of 4K decoded and tone mapped). Minutes in software: on devices only.
    if (api.engine === "react-native") {
      run("renders the editor's plan from iPhone 4K HEVC HLG clips, decode: off", async () => {
        await renderPlan("iphone-4k-hevc-hlg.mov", { hardware: "off" }, true);
      }, 900_000);
      run("renders the editor's plan from iPhone 4K HEVC HLG clips, decode: prefer", async () => {
        await renderPlan("iphone-4k-hevc-hlg.mov", { hardware: "prefer" }, true);
      }, 900_000);
    }
    run("several thumbnails from one opening are the ones taken one by one", async () => {
      const times = [3.2, 0.4, 0.5, 0.5, 4.9, 2.0, 2.1];
      const many = await api.thumbnails(fixture("h264-aac.mp4"), { times, width: 96 });
      expect(many).toHaveLength(times.length);
      for (let i = 0; i < times.length; i++) {
        const one = await api.thumbnail(fixture("h264-aac.mp4"), { at: times[i], width: 96 });
        expect(many[i]!.time).toBeCloseTo(one.time!, 3);
        expect(many[i]!.data).toEqual(one.data);
      }
    });
  });

  describe("hardware decoding", () => {
    // An iPhone-like clip: 4K HEVC Main 10, HLG, BT.2020, 60 fps.
    const HDR = "iphone-4k-hevc-hlg.mov";
    /**
     * Whether this device decodes the clip in hardware: an HEVC platform
     * decoder being built in isn't enough (the Android emulator's can't do 4K
     * Main 10), so ask it, once.
     */
    let platformAnswer: Promise<boolean> | undefined;
    const platformDecodes = () =>
      (platformAnswer ??= (async () => {
        if (!(await api.capabilities()).hardwareDecoders.includes("hevc")) return false;
        const r = api.frames(fixture(HDR), { width: 64, decode: { hardware: "require" } });
        try {
          await r.next();
          const d = (await r.info()).decoder;
          return d?.hardware === true && !d.fellBack;
        } catch {
          return false;
        } finally {
          await r.return?.();
        }
      })());
    /** PSNR of two 10-bit little-endian frames, over every 5th sample (dB; Infinity when equal). */
    const psnr10 = (a: Uint8Array, b: Uint8Array) => {
      let se = 0, n = 0;
      for (let i = 0; i + 1 < a.length; i += 10) {
        const d = (a[i]! | (a[i + 1]! << 8)) - (b[i]! | (b[i + 1]! << 8));
        se += d * d;
        n++;
      }
      return se === 0 ? Infinity : 10 * Math.log10((1023 * 1023) / (se / n));
    };
    /** Reads both, frame by frame, and compares: same count, same times, PSNR ≥ 40 dB. */
    const compare = async (a: AsyncIterableIterator<any>, b: AsyncIterableIterator<any>) => {
      let frames = 0, worst = Infinity;
      while (true) {
        const [x, y] = await Promise.all([a.next(), b.next()]);
        expect(!!x.done, `frame ${frames}: one reader ended first`).toBe(!!y.done);
        if (x.done) break;
        expect(Math.abs(x.value.time - y.value.time), `frame ${frames}: times`).toBeLessThan(1e-6);
        worst = Math.min(worst, psnr10(x.value.data, y.value.data));
        frames++;
      }
      return { frames, worst };
    };

    run("the platform decoder gives software's frames: same count, same times, PSNR ≥ 40 dB", async () => {
      const platform = await platformDecodes();
      // Without a platform decoder both read in software: a quarter second shows it.
      const n = platform ? 60 : 15;
      const opts = { pixelFormat: "yuv420p10le", ...(platform ? {} : { duration: 0.25 }) };
      const hw = api.frames(fixture(HDR), { ...opts, decode: { hardware: "prefer" } });
      const sw = api.frames(fixture(HDR), { ...opts, decode: { hardware: "off" } });
      const info = await hw.info();
      expect([info.width, info.height]).toEqual([3840, 2160]);
      expect((await sw.info()).decoder?.hardware).toBe(false);
      if (platform) expect(info.decoder?.decoder).toMatch(/_(videotoolbox|mediacodec)$/);
      else expect(info.decoder?.hardware).toBe(false);
      const { frames, worst } = await compare(hw, sw);
      expect(frames).toBe(n);
      expect(worst).toBeGreaterThanOrEqual(40);
    }, 300_000);

    run("transcode reports its decoders; require fails where there is no platform decoder", async () => {
      const platform = await platformDecodes();
      const n = platform ? 60 : 15;
      const o = { video: { codec: "h264" as const, width: 640, preset: "fastest" as const }, audio: false as const, ...(platform ? {} : { duration: 0.25 }) };
      const hw = await api.transcode(fixture(HDR), { ...o, decode: { hardware: "prefer" } });
      const sw = await api.transcode(fixture(HDR), { ...o, decode: { hardware: "off" } });
      expect(hw.video?.frames).toBe(n);
      expect(sw.video?.frames).toBe(n);
      expect(hw.duration).toBeCloseTo(sw.duration, 3);
      expect(sw.decoders).toEqual([{ decoder: "hevc", hardware: false, fellBack: false, input: 0, type: "video" }]);
      expect(hw.decoders[0]!.hardware).toBe(platform);
      if (platform) {
        const r = await api.transcode(fixture(HDR), { ...o, decode: { hardware: "require" } });
        expect(r.decoders[0]!.hardware).toBe(true);
        expect(r.video?.frames).toBe(60);
      } else {
        await rejectsWith(expect, api.transcode(fixture(HDR), { ...o, decode: { hardware: "require" } }), UnsupportedError);
      }
      await rejectsWith(expect, api.transcode(fixture(HDR), { ...o, decode: { hardware: "maybe" as any } }), InvalidArgumentError);
    }, 300_000);

    run("a platform decoder that fails mid-stream gives way to software: same frames, same times", async () => {
      if (!(await platformDecodes())) return;  // nothing to fail
      for (const failAfter of [1, 25]) {
        const decode = { hardware: "prefer", testFailAfter: failAfter } as any;
        const opts = { pixelFormat: "yuv420p10le", width: 960 };
        const { frames, worst } = await compare(
          api.frames(fixture(HDR), { ...opts, decode }),
          api.frames(fixture(HDR), { ...opts, decode: { hardware: "off" } }));
        expect(frames).toBe(60);
        expect(worst).toBeGreaterThanOrEqual(40);
        const r = await api.transcode(fixture(HDR), { video: { codec: "h264", width: 640, preset: "fastest" }, audio: false, decode });
        expect(r.video?.frames).toBe(60);
        expect([r.decoders[0]!.hardware, r.decoders[0]!.fellBack]).toEqual([false, true]);
      }
      // "require" fails instead.
      await rejectsWith(expect, api.transcode(fixture(HDR), { video: { codec: "h264", width: 640 }, audio: false, decode: { hardware: "require", testFailAfter: 3 } as any }), UnsupportedError);
    }, 300_000);

    // The Android emulator's goldfish decoders take a few packets and then give
    // nothing: a decoder that stops is replaced the same way as one that fails.
    run("a platform decoder that stops giving frames gives way to software, mid-stream and at the end", async () => {
      if (!(await platformDecodes())) return;  // nothing to stall
      for (const stallAfter of [1, 30, 59]) {
        const decode = { hardware: "prefer", testStallAfter: stallAfter } as any;
        const opts = { pixelFormat: "yuv420p10le", width: 960 };
        const { frames, worst } = await compare(
          api.frames(fixture(HDR), { ...opts, decode }),
          api.frames(fixture(HDR), { ...opts, decode: { hardware: "off" } }));
        expect(frames).toBe(60);
        expect(worst).toBeGreaterThanOrEqual(40);
        const r = await api.transcode(fixture(HDR), { video: { codec: "h264", width: 640, preset: "fastest" }, audio: false, decode });
        expect(r.video?.frames).toBe(60);
        expect([r.decoders[0]!.hardware, r.decoders[0]!.fellBack]).toEqual([false, true]);
      }
      await rejectsWith(expect, api.transcode(fixture(HDR), { video: { codec: "h264", width: 640 }, audio: false, decode: { hardware: "require", testStallAfter: 3 } as any }), UnsupportedError);
    }, 300_000);

    run("a graph's inputs decode in hardware too, and the editor plan renders the same", async () => {
      const r = await api.transcode({
        inputs: [{ input: fixture(HDR), start: 0.2, end: 0.8 }, fixture("h264-aac.mp4")],
        graph: "[0:v]scale=640:360,setsar=1,format=yuv420p[a];[1:v]trim=duration=0.5,setpts=PTS-STARTPTS,scale=640:360,setsar=1,format=yuv420p[b];[a][b]concat=n=2:v=1:a=0[v]",
        map: { video: "[v]" },
        video: { codec: "h264", preset: "fastest" },
      });
      expect(r.video?.frames).toBe(36 + 15);
      expect(r.decoders.map((d) => d.input).sort()).toEqual([0, 1]);
      if (await platformDecodes()) expect(r.decoders.find((d) => d.input === 0)!.hardware).toBe(true);
    }, 120_000);
  });

  describe("progress", () => {
    run("stages move forward, the ratio never goes back, the ETA counts down to 0", async () => {
      const seen: { stage: string; ratio: number; etaMs: number }[] = [];
      await api.transcode(fixture("h264-aac.mp4"), {
        video: { codec: "h264", width: 320, preset: "fastest" },
        progressInterval: 1,
        onProgress: (p) => seen.push({ stage: p.stage, ratio: p.ratio, etaMs: p.etaMs }),
      });
      const order = ["decode", "graph", "encode", "mux"];
      const stages = seen.map((p) => p.stage).filter((s, i, a) => i === 0 || a[i - 1] !== s);
      expect(stages).toEqual(order);
      for (let i = 1; i < seen.length; i++) {
        expect(order.indexOf(seen[i]!.stage)).toBeGreaterThanOrEqual(order.indexOf(seen[i - 1]!.stage));
        expect(seen[i]!.ratio).toBeGreaterThanOrEqual(seen[i - 1]!.ratio);
      }
      expect(seen.at(-1)).toEqual({ stage: "mux", ratio: 1, etaMs: 0 });
      expect(seen.slice(0, -1).every((p) => p.ratio < 1)).toBe(true);
      expect(seen.some((p) => p.etaMs > 0)).toBe(true);
    });
    run("a graph's progress, measured from how far its inputs are read, still only goes forward", async () => {
      const seen: { stage: string; ratio: number }[] = [];
      await api.transcode({
        inputs: [fixture("h264-aac.mp4"), fixture("stereo.wav")],
        graph: "[0:v]scale=320:180,reverse[v];[1:a]anull[a]",
        map: { video: "[v]", audio: "[a]" },
        video: { codec: "h264", preset: "fastest" },
        progressInterval: 1,
        onProgress: (p) => seen.push({ stage: p.stage, ratio: p.ratio }),
      });
      for (let i = 1; i < seen.length; i++) expect(seen[i]!.ratio).toBeGreaterThanOrEqual(seen[i - 1]!.ratio);
      expect(seen.map((p) => p.stage)).toContain("graph");
      expect(seen.at(-1)).toEqual({ stage: "mux", ratio: 1 });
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
